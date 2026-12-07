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
import type {
  ChatSessionEvent,
  ChatSessionView,
  ChatTranscriptTurn,
  ChatTurnEnd,
  ChatUserMessage
} from '@git-agent-harness/contracts';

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

/** Read the full log, skipping malformed lines. Returns events in order. */
export function readLog(profile: string, opts: SessionLogOptions = {}): ChatSessionEvent[] {
  const path = chatLogPath(profile, opts);
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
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

type Rewind = Extract<ChatSessionEvent, { type: 'session/rewind' }>;
type RewindUndone = Extract<ChatSessionEvent, { type: 'session/rewind-undone' }>;

/** Where a session's rewinds stand. `inForce` are the rewinds not undone;
 * `undo` is the latest of them if no turn started since; `redo` is the last
 * undo if nothing came after it, with the rewind it cancelled. */
export function rewindState(events: ChatSessionEvent[]): {
  inForce: Rewind[];
  undo: Rewind | null;
  redo: { undone: RewindUndone; rewind: Rewind } | null;
} {
  const inForce: Rewind[] = [];
  let sealed = 0;
  let last: { undone: RewindUndone; rewind: Rewind } | Rewind | null = null;
  for (const event of events) {
    if (event.type === 'turn/start') {
      sealed = inForce.length;
      last = null;
    } else if (event.type === 'session/rewind') {
      inForce.push(event);
      last = event;
    } else if (event.type === 'session/rewind-undone') {
      const rewind = inForce.pop();
      sealed = Math.min(sealed, inForce.length);
      last = rewind ? { undone: event, rewind } : null;
    }
  }
  const redo = last && 'undone' in last && (last.rewind.filesRef === null || !!last.undone.filesRef) ? last : null;
  return { inForce, undo: inForce.length > sealed ? inForce[inForce.length - 1] : null, redo };
}

/** Safety checkpoints that an undo or redo may still need. */
export function checkpointsInUse(events: ChatSessionEvent[]): string[] {
  const state = rewindState(events);
  return [
    ...state.inForce.map((rewind) => rewind.filesRef),
    state.redo?.undone.filesRef ?? null
  ].filter((ref): ref is string => !!ref);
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

/** Derive the exact user and assistant messages used to resume a model. */
export function deriveModelHistory(events: ChatSessionEvent[]): ChatTranscriptTurn[] {
  events = visibleEvents(events);
  events = events.slice(completedCompactionBoundary(events));
  const prompts = new Map<number, ChatUserMessage>();
  for (const event of events) {
    if (event.type === 'user/message' && (event.source === 'inject' || !prompts.has(event.turn))) {
      prompts.set(event.turn, event);
    }
  }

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
      history.push({ role: 'user', text: prompt.text, timestamp: prompt.timestamp });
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
  const raw = loadLog(profile, opts, repairInterrupted);
  const events = visibleEvents(raw);
  const turns: ChatTranscriptTurn[] = [];
  let streaming: ChatSessionView['streaming'] = null;
  let cursor = raw.reduce((highest, event) => Math.max(highest, event.seq), 0);
  let partialText = '';
  let openTurn: number | null = null;
  let permission: ChatSessionView['permission'] = null;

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
            turns.push({ role: 'assistant', text: partialText, timestamp: e.timestamp });
            // A deliberate cancel is distinguishable from a crash repair:
            // mark it explicitly in the rendered transcript.
            if (e.reason.kind === 'cancelled') {
              turns.push({ role: 'system', text: '[cancelled]', timestamp: e.timestamp });
            }
          }
          openTurn = null;
          partialText = '';
          permission = null;
        }
        break;
      case 'user/message':
        if (e.source === 'prompt' || e.source === 'steer') {
          turns.push({ role: 'user', text: e.text, timestamp: e.timestamp, ...(e.source === 'prompt' && !e.seed ? { turn: e.turn } : {}) });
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
          backend: e.backend,
          model: e.model,
          usage: e.usage, nodeId: e.nodeId, nodeName: e.nodeName
        });
        partialText = '';
        break;
      case 'tool/call': {
        // Slice 3: latest event per toolCallId wins -- the pending event is
        // replaced in place by its completed/failed update.
        const existing = turns.findIndex((t) => t.tool?.toolCallId === e.toolCallId);
        const turn: ChatTranscriptTurn = {
          role: 'tool',
          text: e.summary ?? e.title,
          timestamp: e.timestamp,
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
        if (existing >= 0) turns[existing] = turn;
        else turns.push(turn);
        break;
      }
      case 'permission/request':
        turns.push({ role: 'system', text: `[permission requested] ${e.title}`, timestamp: e.timestamp });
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
          timestamp: e.timestamp
        });
        if (permission?.permissionId === e.permissionId) permission = null;
        break;
      case 'tool/result':
        turns.push({ role: 'system', text: `[${e.name}] ${e.text}`, timestamp: e.timestamp });
        break;
      case 'harness/error':
        turns.push({ role: 'system', text: `[error] ${e.text}`, timestamp: e.timestamp });
        break;
      case 'human/command':
        if (turns.at(-1)?.role !== 'assistant' || turns.at(-1)?.text !== e.result) {
          turns.push({ role: 'system', text: `/${e.command} ${e.result}`.trim(), timestamp: e.timestamp });
        }
        break;
      case 'handoff':
        turns.push({
          role: 'system',
          text: `[handoff: ${e.from} → ${e.to}] ${e.reason}`,
          timestamp: e.timestamp
        });
        break;
      case 'skills/applied':
        turns.push({
          role: 'system',
          text: `[skills · ${e.backend} · ${e.source}] ${e.skills.length > 0 ? e.skills.map((skill) => `${skill.id}@${skill.version}`).join(', ') : 'none'}`,
          timestamp: e.timestamp
        });
        break;
      case 'compaction/start':
      case 'compaction/end':
        break;
      case 'compaction/summary':
        turns.push({ role: 'system', text: `Compacted: ${e.summary}`, timestamp: e.timestamp });
        break;
    }
  }

  if (openTurn !== null) {
    streaming = { turn: openTurn, partialText };
  }

  const rewind = rewindState(raw);
  return { profile, cursor, turns, streaming, permission, rewind: { undo: rewind.undo !== null, redo: rewind.redo !== null } };
}

function permissionDecisionText(event: Extract<ChatSessionEvent, { type: 'permission/decision' }>): string {
  if (event.optionId === 'cancelled') return '[permission cancelled]';
  return event.autoApproved ? `[permission auto-approved: ${event.optionId}]` : `[permission granted: ${event.optionId}]`;
}
