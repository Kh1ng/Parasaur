/**
 * Event-sourced chat session log (issue #955).
 *
 * A project chat is an append-only log of typed session events; the transcript
 * the UI renders is DERIVED from the log (a fold), never stored separately.
 * The store appends events to a JSONL file per project and session, reloads it on request,
 * and repairs an interrupted turn (turn/start with no matching turn/end) with
 * a synthetic turn/end { kind: 'interrupted' } rather than truncating.
 *
 * This replaces the in-memory `historyByProfile` array in ManagerChatManager:
 * the log survives server restart, resume derives from the same stream, and
 * per-message backend/model/usage attribution is carried on each event.
 */

import {
  mkdirSync,
  readFileSync,
  appendFileSync,
  existsSync,
  createWriteStream
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PERMISSION_MODE_LABELS } from '@git-agent-harness/contracts';
import type {
  ChatAttachment,
  ChatSessionEvent,
  ChatSessionView,
  ChatTranscriptTurn,
  ChatTurnEnd,
  ChatUserMessage
} from '@git-agent-harness/contracts';

/**
 * The model-facing note naming a prompt's attachments: names only, never a
 * path. `usable` decides whether the sender may still use one; the rest are
 * named as unavailable, so an attachment-only turn never replays empty and
 * the model is never told about bytes it will not receive.
 */
export function attachmentPromptNote(attachments: ChatAttachment[], usable: (id: string) => boolean, unavailable = 'no longer available'): string {
  const lines = attachments.map((attachment) =>
    `- ${attachment.name}${attachment.kind === 'image' ? ' (image)' : ''}${usable(attachment.id) ? '' : `: ${unavailable}`}`);
  return `Attached files:\n${lines.join('\n')}`;
}

export interface SessionLogOptions {
  /** Override the state directory (tests). Default: $XDG_STATE_HOME/gah/chat, else ~/.local/state/gah/chat. */
  stateDir?: string;
  /** Stable session identity within the project. */
  sessionId?: string;
}

/** Where one project session log lives. The profile is the current project key. */
export function chatLogPath(profile: string, opts: SessionLogOptions = {}): string {
  const base =
    opts.stateDir ??
    process.env.PARASAUR_CHAT_STATE_DIR ??
    (process.env.XDG_STATE_HOME
      ? resolve(process.env.XDG_STATE_HOME, 'gah', 'chat')
      : (process.env.HOME
          ? resolve(process.env.HOME, '.local', 'state', 'gah', 'chat')
          : resolve(process.cwd(), 'config', 'chat')));
  return resolve(
    base,
    `project-${encodeURIComponent(profile)}`,
    `session-${encodeURIComponent(opts.sessionId ?? 'default')}`,
    'session.jsonl'
  );
}

function parseEventLine(line: string): ChatSessionEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as ChatSessionEvent;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Parse one JSONL log line, skipping malformed ones. Exported so async
 * scanners can parse in bounded chunks and yield inside a large log. */
export const parseLogLine = parseEventLine;

/** Read the full log, skipping malformed lines. Returns events in order. */
export function readLog(profile: string, opts: SessionLogOptions = {}): ChatSessionEvent[] {
  const path = chatLogPath(profile, opts);
  if (!existsSync(path)) return [];
  return parseLogText(readFileSync(path, 'utf8'));
}

/** Parse JSONL log text, skipping malformed lines. Shared by the sync reader
 * and the chunked async scanners so both accept exactly the same lines. */
export function parseLogText(text: string): ChatSessionEvent[] {
  const events: ChatSessionEvent[] = [];
  for (const line of text.split('\n')) {
    const event = parseEventLine(line);
    if (event) events.push(event);
  }
  return events;
}

/** Append a batch of events to the log. */
export function appendEvents(profile: string, events: ChatSessionEvent[], opts: SessionLogOptions = {}): void {
  if (events.length === 0) return;
  const path = chatLogPath(profile, opts);
  mkdirSync(dirname(path), { recursive: true });
  const payload = events.map((e) => `${JSON.stringify(e)}\n`).join('');
  appendFileSync(path, payload, 'utf8');
}

/** The events a transcript and model history are built from: a rewind
 * hides earlier events of its turn and later, and a rewind-undone event
 * cancels the latest rewind still in force. The raw log keeps everything. */
export function visibleEvents(events: ChatSessionEvent[]): ChatSessionEvent[] {
  const cancelled = new Set<number>();
  const open: number[] = [];
  events.forEach((event, index) => {
    if (event.type === 'session/rewind') open.push(index);
    else if (event.type === 'session/rewind-undone') {
      const rewind = open.pop();
      if (rewind !== undefined) cancelled.add(rewind);
    }
  });
  let visible: ChatSessionEvent[] = [];
  events.forEach((event, index) => {
    if (event.type === 'session/rewind') {
      if (!cancelled.has(index)) visible = visible.filter((kept) => kept.turn === 0 || kept.turn < event.fromTurn);
    } else if (event.type !== 'session/rewind-undone') {
      visible.push(event);
    }
  });
  return visible;
}

/** The rewind an undo would reverse: the latest one still in force, as
 * long as no turn has started since. */
export function undoableRewind(events: ChatSessionEvent[]): Extract<ChatSessionEvent, { type: 'session/rewind' }> | null {
  const inForce: Extract<ChatSessionEvent, { type: 'session/rewind' }>[] = [];
  let sealed = 0;
  for (const event of events) {
    if (event.type === 'turn/start') sealed = inForce.length;
    else if (event.type === 'session/rewind') inForce.push(event);
    else if (event.type === 'session/rewind-undone') {
      inForce.pop();
      sealed = Math.min(sealed, inForce.length);
    }
  }
  return inForce.length > sealed ? inForce[inForce.length - 1] : null;
}

/** Opens a new session's log with `text` as its first, already-answered user
 * turn: rendered in the transcript and replayed into every backend's context.
 * PR, issue, and planning chats start this way. */
export function seedOpeningMessage(profile: string, text: string, opts: SessionLogOptions): void {
  const now = Date.now();
  appendEvents(profile, [
    { type: 'turn/start', seq: 1, turn: 1, timestamp: now },
    { type: 'user/message', seq: 2, turn: 1, text, source: 'prompt', seed: true, timestamp: now },
    { type: 'turn/end', seq: 3, turn: 1, reason: { kind: 'complete' }, timestamp: now }
  ], opts);
}

/** The log's allocation rule: sequence numbers continue after the highest
 * recorded seq, and the current turn is the highest recorded turn. */
export function nextSeqAndTurn(events: ChatSessionEvent[]): { seq: number; turn: number } {
  return {
    seq: events.reduce((highest, event) => Math.max(highest, event.seq), 0) + 1,
    turn: events.reduce((highest, event) => Math.max(highest, event.turn), 0)
  };
}

/** Stream high-frequency events without blocking Node's event loop per chunk. */
export function createEventWriter(profile: string, opts: SessionLogOptions = {}) {
  const path = chatLogPath(profile, opts);
  mkdirSync(dirname(path), { recursive: true });
  const stream = createWriteStream(path, { flags: 'a', encoding: 'utf8' });
  let failure: Error | undefined;
  let closePromise: Promise<void> | undefined;
  stream.on('error', (error) => { failure = error; });

  return {
    append(event: ChatSessionEvent): void {
      if (failure) throw failure;
      stream.write(`${JSON.stringify(event)}\n`);
    },
    /** Make all preceding events readable before publishing actionable state. */
    flush(): Promise<void> {
      if (failure) return Promise.reject(failure);
      return new Promise<void>((resolve, reject) => {
        stream.write('', (error) => error ? reject(error) : resolve());
      });
    },
    close(): Promise<void> {
      if (failure) return Promise.reject(failure);
      closePromise ??= new Promise<void>((resolve, reject) => {
        stream.once('error', reject);
        stream.end(() => failure ? reject(failure) : resolve());
      });
      return closePromise;
    }
  };
}

/**
 * Load + repair: read the log, and for any turn left open by a crash append a
 * synthetic turn/end { kind: 'interrupted' }. Returns the durable event list.
 */
export function loadLog(
  profile: string,
  opts: SessionLogOptions = {},
  repairInterrupted = true
): ChatSessionEvent[] {
  const events = readLog(profile, opts);

  if (!repairInterrupted) return events;

  // Find open turns: a turn/start whose matching turn/end never arrived.
  const openTurns = new Set<number>();
  for (const e of events) {
    if (e.type === 'turn/start') openTurns.add(e.turn);
    else if (e.type === 'turn/end') openTurns.delete(e.turn);
  }

  if (openTurns.size === 0) return events;

  // Close each open turn by appending synthetic interrupted ends.
  const repaired: ChatSessionEvent[] = [...events];
  let seq = repaired.length ? Math.max(...repaired.map((e) => e.seq)) : 0;
  for (const turn of [...openTurns].sort((a, b) => a - b)) {
    seq += 1;
    const end: ChatTurnEnd = {
      type: 'turn/end',
      seq,
      turn,
      reason: { kind: 'interrupted' },
      timestamp: Date.now()
    };
    repaired.push(end);
  }
  const path = chatLogPath(profile, opts);
  if (!readFileSync(path, 'utf8').endsWith('\n')) appendFileSync(path, '\n', 'utf8');
  appendEvents(profile, repaired.slice(events.length), opts);
  return repaired;
}

/** Derive the exact user and assistant messages used to resume a model.
 * `usableAttachment` makes prompt attachments replayable: each prompt gets
 * the attachment note, and the turn carries the descriptors the sender may
 * still use (a cold ACP replay re-sends their bytes). Absent, attachment
 * turns replay text-only. */
export function deriveModelHistory(
  events: ChatSessionEvent[],
  usableAttachment?: (id: string) => boolean,
  unavailable?: string
): ChatTranscriptTurn[] {
  events = visibleEvents(events);
  events = events.slice(completedCompactionBoundary(events));
  const prompts = new Map<number, ChatUserMessage>();
  const attachmentsByTurn = new Map<number, NonNullable<ChatUserMessage['attachments']>>();
  for (const event of events) {
    if (event.type === 'user/message') {
      if (event.source === 'inject' || !prompts.has(event.turn)) prompts.set(event.turn, event);
      if (event.source === 'prompt' && event.attachments && event.attachments.length > 0) {
        attachmentsByTurn.set(event.turn, event.attachments);
      }
    }
  }
  const promptTurn = (turn: number, text: string, timestamp: number): ChatTranscriptTurn => {
    const attachments = attachmentsByTurn.get(turn);
    if (!attachments || !usableAttachment) return { role: 'user', text, timestamp };
    const note = attachmentPromptNote(attachments, usableAttachment, unavailable);
    const usable = attachments.filter((attachment) => usableAttachment(attachment.id));
    return {
      role: 'user',
      text: text.length > 0 ? `${text}\n\n${note}` : note,
      timestamp,
      ...(usable.length > 0 ? { attachments: usable } : {})
    };
  };

  const history: ChatTranscriptTurn[] = [];
  let partialText = '';
  let openTurn: number | null = null;
  for (const [index, event] of events.entries()) {
    if (event.type === 'turn/start') {
      openTurn = event.turn;
      partialText = '';
    } else if (event.type === 'turn/end') {
      // A cancelled or crash-interrupted turn still produced partial output
      // the model may have actually said -- carry it into the resumed
      // history so a follow-up doesn't re-trigger the cancelled turn's
      // context (it becomes the model's own prior words, not a prompt).
      if (openTurn === event.turn &&
        (event.reason.kind === 'cancelled' || event.reason.kind === 'interrupted') && partialText) {
        history.push({ role: 'assistant', text: partialText, timestamp: event.timestamp });
      }
      openTurn = null;
      partialText = '';
    } else if (event.type === 'user/message' && event.source === 'prompt') {
      const prompt = prompts.get(event.turn) ?? event;
      history.push(promptTurn(event.turn, prompt.text, prompt.timestamp));
    } else if (event.type === 'user/message' && event.source === 'steer') {
      history.push({ role: 'user', text: event.text, timestamp: event.timestamp });
    } else if (event.type === 'assistant/chunk') {
      partialText += event.text;
    } else if (event.type === 'assistant/message') {
      history.push({
        role: 'assistant',
        text: event.text,
        timestamp: event.timestamp,
        backend: event.backend,
        backendInstance: event.backendInstance ?? null,
        model: event.model,
        usage: event.usage, nodeId: event.nodeId, nodeName: event.nodeName
      });
    } else if (event.type === 'tool/call') {
      // Slice 3: the latest event per toolCallId wins -- pending first,
      // then the completed/failed update replaces it in place.
      const existing = history.findIndex(
        (turn) => turn.tool?.toolCallId === event.toolCallId
      );
      const turn: ChatTranscriptTurn = {
        role: 'tool',
        text: event.summary ?? event.title,
        timestamp: event.timestamp,
        tool: {
          toolCallId: event.toolCallId,
          name: event.name,
          title: event.title,
          kind: event.kind,
          status: event.status,
          locations: event.locations,
          summary: event.summary
        }
      };
      if (existing >= 0) history[existing] = turn;
      else history.push(turn);
    } else if (event.type === 'permission/request' || event.type === 'permission/decision') {
      history.push({
        role: 'system',
        text: event.type === 'permission/request'
          ? `[permission requested] ${event.title}`
          : permissionDecisionText(event),
        timestamp: event.timestamp
      });
    } else if (event.type === 'tool/result' && !isLegacyHarnessError(events, index)) {
      history.push({ role: 'system', text: `[${event.name}] ${event.text}`, timestamp: event.timestamp });
    } else if (event.type === 'compaction/summary') {
      history.push({ role: 'system', text: event.summary, timestamp: event.timestamp });
    } else if (event.type === 'handoff') {
      history.push({
        role: 'system',
        text: `[handoff: ${event.from} → ${event.to}] ${event.reason}`,
        timestamp: event.timestamp
      });
    }
  }
  return history;
}

function isLegacyHarnessError(events: ChatSessionEvent[], index: number): boolean {
  const event = events[index];
  const end = events[index + 1];
  return event.type === 'tool/result' && event.name === 'error' &&
    end?.type === 'turn/end' && end.turn === event.turn &&
    end.reason.kind === 'error' && end.reason.message === event.text;
}

function completedCompactionBoundary(events: ChatSessionEvent[]): number {
  let end = -1;
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index].type === 'compaction/end') {
      end = index;
      break;
    }
  }
  if (end < 0) return 0;
  const turn = events[end].turn;
  for (let index = end; index >= 0; index--) {
    const event = events[index];
    if (event.type === 'compaction/summary' && event.turn === turn) return index;
  }
  // Old logs predate required summaries. Preserve their former boundary.
  for (let index = end; index >= 0; index--) {
    const event = events[index];
    if (event.type === 'compaction/start' && event.turn === turn) return index;
  }
  return 0;
}

/**
 * Fold the log into the derived transcript the UI renders.
 * `cursor` is the highest seq; pass `sinceSeq` to resume streaming from a
 * position (the fold still computes the full transcript; the caller can slice).
 */
export function foldSession(
  profile: string,
  opts: SessionLogOptions = {},
  repairInterrupted = true
): ChatSessionView {
  const events = loadLog(profile, opts, repairInterrupted);
  const folded = foldEvents(events);
  return { profile, ...folded };
}

/** Fold visible events into the transcript while keeping the raw log cursor.
 * This never repairs the log, so read-only consumers like chat search can
 * fold safely and get the same rewind visibility as history. */
export function foldEvents(raw: ChatSessionEvent[]): Omit<ChatSessionView, 'profile'> {
  const events = visibleEvents(raw);
  const turns: ChatTranscriptTurn[] = [];
  // Tool-call position by call id: the pending event is replaced in place by
  // its completed/failed update. A Map keeps the fold linear -- a findIndex
  // scan per tool/call event made folding large logs quadratic.
  const toolTurnByCallId = new Map<string, number>();
  let streaming: ChatSessionView['streaming'] = null;
  let cursor = raw.reduce((highest, event) => Math.max(highest, event.seq), 0);
  let partialText = '';
  let openTurn: number | null = null;
  let permission: ChatSessionView['permission'] = null;
  let tasks: ChatSessionView['tasks'];

  for (const e of events.slice(completedCompactionBoundary(events))) {
    switch (e.type) {
      case 'turn/start':
        openTurn = e.turn;
        partialText = '';
        permission = null;
        break;
      case 'turn/end':
        if (openTurn === e.turn) {
          if ((e.reason.kind === 'interrupted' || e.reason.kind === 'cancelled') && partialText) {
            turns.push({ role: 'assistant', text: partialText, timestamp: e.timestamp, seq: e.seq, rowId: `seq:${e.seq}` });
            // A deliberate cancel is distinguishable from a crash repair:
            // mark it explicitly in the rendered transcript.
            if (e.reason.kind === 'cancelled') {
              turns.push({ role: 'system', text: '[cancelled]', timestamp: e.timestamp, seq: e.seq, rowId: `seq:${e.seq}#cancelled` });
            }
          }
          openTurn = null;
          partialText = '';
          permission = null;
        }
        break;
      case 'user/message':
        if (e.source === 'prompt' || e.source === 'steer') {
          turns.push({
            role: 'user',
            text: e.text,
            timestamp: e.timestamp,
            seq: e.seq,
            rowId: `seq:${e.seq}`,
            ...(e.source === 'prompt' && !e.seed ? { turn: e.turn } : {}),
            ...(e.attachments && e.attachments.length > 0 ? { attachments: e.attachments } : {}),
            ...(e.interactionMode ? { interactionMode: e.interactionMode } : {})
          });
        }
        break;
      case 'assistant/chunk':
        partialText += e.text;
        break;
      case 'assistant/message':
        turns.push({
          role: 'assistant',
          text: e.text,
          timestamp: e.timestamp,
          seq: e.seq,
          rowId: `seq:${e.seq}`,
          backend: e.backend,
          model: e.model,
          usage: e.usage, nodeId: e.nodeId, nodeName: e.nodeName,
          ...(e.interactionMode ? { interactionMode: e.interactionMode } : {})
        });
        partialText = '';
        break;
      case 'tool/call': {
        // Slice 3: latest event per toolCallId wins -- the pending event is
        // replaced in place by its completed/failed update.
        const turn: ChatTranscriptTurn = {
          role: 'tool',
          text: e.summary ?? e.title,
          timestamp: e.timestamp,
          seq: e.seq,
          rowId: `tool:${e.toolCallId}`,
          tool: {
            toolCallId: e.toolCallId,
            name: e.name,
            title: e.title,
            kind: e.kind,
            status: e.status,
            locations: e.locations,
            summary: e.summary
          }
        };
        const existing = toolTurnByCallId.get(e.toolCallId);
        if (existing !== undefined) turns[existing] = turn;
        else {
          toolTurnByCallId.set(e.toolCallId, turns.length);
          turns.push(turn);
        }
        break;
      }
      case 'task/list':
        tasks = e.tasks;
        break;
      case 'permission/request':
        turns.push({ role: 'system', text: `[permission requested] ${e.title}`, timestamp: e.timestamp, seq: e.seq, rowId: `seq:${e.seq}` });
        permission = {
          turn: e.turn,
          permissionId: e.permissionId,
          title: e.title,
          options: e.options,
          locations: e.locations
        };
        break;
      case 'permission/decision':
        turns.push({
          role: 'system',
          text: permissionDecisionText(e),
          timestamp: e.timestamp,
          seq: e.seq,
          rowId: `seq:${e.seq}`
        });
        if (permission?.permissionId === e.permissionId) permission = null;
        break;
      case 'tool/result':
        turns.push({ role: 'system', text: `[${e.name}] ${e.text}`, timestamp: e.timestamp, seq: e.seq, rowId: `seq:${e.seq}` });
        break;
      case 'harness/error':
        turns.push({ role: 'system', text: `[error] ${e.text}`, timestamp: e.timestamp, seq: e.seq, rowId: `seq:${e.seq}` });
        break;
      case 'human/command':
        if (turns.at(-1)?.role !== 'assistant' || turns.at(-1)?.text !== e.result) {
          turns.push({ role: 'system', text: `/${e.command} ${e.result}`.trim(), timestamp: e.timestamp, seq: e.seq, rowId: `seq:${e.seq}` });
        }
        break;
      case 'handoff':
        turns.push({
          role: 'system',
          text: `[handoff: ${e.from} → ${e.to}] ${e.reason}`,
          timestamp: e.timestamp,
          seq: e.seq,
          rowId: `seq:${e.seq}`
        });
        break;
      case 'skills/applied':
        turns.push({
          role: 'system',
          text: `[skills · ${e.backend} · ${e.source}] ${e.skills.length > 0 ? e.skills.map((skill) => `${skill.id}@${skill.version}`).join(', ') : 'none'}`,
          timestamp: e.timestamp,
          seq: e.seq,
          rowId: `seq:${e.seq}`
        });
        break;
      case 'permission/mode':
        turns.push({
          role: 'system',
          text: `[permission mode] ${PERMISSION_MODE_LABELS[e.effective]}${e.mode === null ? ' (inherited)' : ''}, ${e.source === 'settings' ? 'after a settings change by' : 'set by'} ${e.actor === 'owner' ? 'the owner' : `device ${e.deviceId ?? 'unknown'}`}${e.nativeUntilNextTurn ? `. ${e.nativeUntilNextTurn} keeps the permissions it started this turn with until the turn ends; the new mode applies from the next turn` : ''}`,
          timestamp: e.timestamp
        });
        break;
      case 'compaction/start':
      case 'compaction/end':
        break;
      case 'compaction/summary':
        turns.push({ role: 'system', text: `Compacted: ${e.summary}`, timestamp: e.timestamp, seq: e.seq, rowId: `seq:${e.seq}` });
        break;
    }
  }

  if (openTurn !== null) {
    streaming = { turn: openTurn, partialText };
  }

  return {
    cursor,
    turns,
    streaming,
    permission,
    rewind: { undo: undoableRewind(raw) !== null },
    ...(tasks && tasks.length > 0 ? { tasks } : {})
  };
}

function permissionDecisionText(event: Extract<ChatSessionEvent, { type: 'permission/decision' }>): string {
  if (event.optionId === 'cancelled') return '[permission cancelled]';
  return event.autoApproved ? `[permission auto-approved: ${event.optionId}]` : `[permission granted: ${event.optionId}]`;
}
