/**
 * Managed MCP secret values this process must keep out of chat output and
 * logs: values the owner marked secret, and URL query values.
 *
 * Central rebuilds its set from the store after every change. A rotated-out
 * value still has to be caught while something that knew it can print it, so
 * every turn and every agent process holds a lease: a snapshot of the values
 * live when it started, plus the values it was handed. A value stays
 * registered until no lease holds it. Values shorter than eight characters
 * are never registered, so ordinary words are never redacted.
 */
export const MIN_MANAGED_SECRET_LENGTH = 8;
const MASK = '[REDACTED:MCP_SECRET]';
let current: string[] = [];
const leases = new Set<readonly string[]>();
let active: string[] = [];

const usable = (values: Iterable<string>) => [...new Set(values)].filter(value => value.length >= MIN_MANAGED_SECRET_LENGTH);
function recompute(): void {
  // Longest first, so a secret that contains another is replaced whole.
  active = usable([...current, ...[...leases].flat()]).sort((a, b) => b.length - a.length);
}

/** Replace central's set from its store. */
export function setManagedSecrets(values: Iterable<string>): void {
  current = usable(values);
  recompute();
}

export interface SecretLease { release(): void }
/** Keep everything live now, plus `extra`, registered until `release`. */
export function leaseManagedSecrets(extra: Iterable<string> = []): SecretLease {
  const snapshot = Object.freeze(usable([...active, ...extra]));
  leases.add(snapshot);
  recompute();
  let released = false;
  return { release() { if (released) return; released = true; leases.delete(snapshot); recompute(); } };
}

/** Replace every occurrence, even inside a longer word: a value of eight or
 * more characters that the owner marked secret is never ordinary prose. */
export function redactManagedSecrets(value: string): string {
  for (const secret of active) value = value.split(secret).join(MASK);
  return value;
}

/**
 * Streaming text. A tail that could be the start of a secret is held back. At
 * an event boundary, a deadline or the end it is masked rather than released,
 * and the rest of that secret is dropped if the next text continues it. So a
 * value split across chunks never leaves whole, held text never stalls for
 * long, and output order is kept.
 */
export function createSecretStreamRedactor(emit: (text: string) => void, deadlineMs = 250) {
  let pending = '';
  let remainders: string[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const heldFrom = (text: string): number => {
    let cut = text.length;
    for (const secret of active) {
      for (let length = Math.min(secret.length - 1, text.length); length > 0; length--) {
        if (text.endsWith(secret.slice(0, length))) { cut = Math.min(cut, text.length - length); break; }
      }
    }
    return cut;
  };
  const boundary = () => {
    if (timer) { clearTimeout(timer); timer = undefined; }
    if (!pending) return;
    remainders = active.filter(secret => secret.startsWith(pending)).map(secret => secret.slice(pending.length));
    pending = '';
    emit(MASK);
  };
  return {
    push(chunk: string): void {
      if (timer) { clearTimeout(timer); timer = undefined; }
      let text = pending + chunk;
      pending = '';
      if (remainders.length) {
        const finished = remainders.find(rest => text.startsWith(rest));
        if (finished !== undefined) { text = text.slice(finished.length); remainders = []; }
        else if (remainders.some(rest => rest.startsWith(text))) {
          remainders = remainders.filter(rest => rest.startsWith(text)).map(rest => rest.slice(text.length));
          return;
        } else remainders = [];
      }
      const redacted = redactManagedSecrets(text);
      const cut = heldFrom(redacted);
      if (cut > 0) emit(redacted.slice(0, cut));
      pending = redacted.slice(cut);
      if (pending) { timer = setTimeout(boundary, deadlineMs); timer.unref?.(); }
    },
    /** Call before emitting any other event, and when the stream ends or fails. */
    boundary
  };
}

interface ToolCallText { name: string | null; title: string; kind: string | null; summary: string | null; locations: string[] }
interface PermissionText { title: string; locations: string[]; options: { name: string }[] }

/** Wrap one turn's output so managed secrets are replaced before anything is
 * emitted, journaled or stored, keeping event order. Protocol ids (tool-call
 * and option ids) are left alone; every display field is scrubbed. The turn
 * holds a lease until `finish` or `fail`. */
export function redactTurnStreams<Tool extends ToolCallText>(streams: {
  onChunk: (text: string) => void;
  onToolResult: (name: string, text: string) => void;
  onToolCall?: (tool: Tool) => void;
}, extra: Iterable<string> = []) {
  const lease = leaseManagedSecrets(extra);
  const chunks = createSecretStreamRedactor(streams.onChunk);
  const onToolCall = streams.onToolCall;
  const r = redactManagedSecrets;
  const end = () => { chunks.boundary(); lease.release(); };
  return {
    streams: {
      onChunk: (text: string) => chunks.push(text),
      onToolResult: (name: string, text: string) => { chunks.boundary(); streams.onToolResult(r(name), r(text)); },
      ...(onToolCall ? { onToolCall: (tool: Tool) => {
        chunks.boundary();
        onToolCall({ ...tool, name: tool.name === null ? null : r(tool.name), title: r(tool.title), kind: tool.kind === null ? null : r(tool.kind),
          summary: tool.summary === null ? null : r(tool.summary), locations: tool.locations.map(r) });
      } } : {})
    },
    permission<Request extends PermissionText>(request: Request): Request {
      chunks.boundary();
      return { ...request, title: r(request.title), locations: request.locations.map(r), options: request.options.map(option => ({ ...option, name: r(option.name) })) };
    },
    finish<Result extends { reply: string }>(result: Result): Result {
      const reply = r(result.reply);
      end();
      return { ...result, reply };
    },
    fail(error: unknown): never {
      if (error instanceof Error) error.message = r(error.message);
      end();
      throw error;
    }
  };
}

/** Scrub common credential shapes before text crosses a model or messaging boundary. */
export function redactTextSecrets(value: string): string {
  return redactManagedSecrets(value)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED:GITHUB_TOKEN]')
    .replace(/\bglpat-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED:GITLAB_TOKEN]')
    .replace(/\bsk-[A-Za-z0-9_-]{20,}\b/g, '[REDACTED:API_KEY]')
    .replace(/(authorization\s*:\s*bearer\s+)[^\s"']+/gi, '$1[REDACTED:TOKEN]')
    .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1[REDACTED:URL_CREDENTIAL]@')
    .replace(/([?&](?:access_token|api[_-]?key|token|password)=)[^&#\s]+/gi, '$1[REDACTED:URL_CREDENTIAL]')
    // Generic keyword assignments. Never re-redact a placeholder emitted by
    // an earlier rule, and never run the value past a `&` so neighboring
    // query parameters survive.
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)(?!\[REDACTED:)[^\s&]+/gi, '$1[REDACTED:SECRET]');
}
