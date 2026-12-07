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
 * Hold a possible secret until more text arrives. At a pause or event boundary,
 * publish short tails literally and mask longer ones. Keep matching across
 * that boundary so the rest of a split secret stays private.
 */
export function createSecretStreamRedactor(emit: (text: string) => void, deadlineMs = 250) {
  let pending = '';
  let published = 0;
  let masked = false;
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
  const clearDeadline = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const boundary = () => {
    clearDeadline();
    if (masked || published === pending.length) return;
    masked = pending.length > 2;
    const tail = masked ? MASK : pending.slice(published);
    published = pending.length;
    emit(tail);
  };
  return {
    push(chunk: string): void {
      clearDeadline();
      let text = pending + chunk;
      let marker = '';
      // A full secret can begin in a tail we already published. Suppress its
      // continuation, adding a marker only if the boundary emitted literal text.
      for (let offset = 0; offset < published; offset++) {
        const secret = active.find(value => text.startsWith(value, offset));
        if (!secret) continue;
        marker = masked ? '' : MASK;
        text = text.slice(offset + secret.length);
        published = 0;
        break;
      }
      const redacted = text.slice(0, published) + redactManagedSecrets(text.slice(published));
      const cut = heldFrom(redacted);
      const output = marker + redacted.slice(published, cut);
      pending = redacted.slice(cut);
      published = Math.max(0, published - cut);
      if (!published) masked = false;
      if (!masked && pending.length > published) {
        timer = setTimeout(boundary, deadlineMs);
        timer.unref?.();
      }
      if (output) emit(output);
    },
    /** Call before emitting another event in the same stream. */
    boundary,
    /** At end of stream the remaining tail cannot complete a secret. */
    finish(): void {
      clearDeadline();
      const tail = pending.slice(published);
      pending = '';
      published = 0;
      masked = false;
      if (tail) emit(tail);
    }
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
  const end = () => { try { chunks.finish(); } finally { lease.release(); } };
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
