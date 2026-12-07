/** Secret values this process holds for managed MCP servers: only values the
 * owner marked secret, and URL query values. Central rebuilds the set from
 * its store after every change; a worker adds the values sent with a turn.
 * Shorter values are never registered, so ordinary words are never redacted. */
export const MIN_MANAGED_SECRET_LENGTH = 8;
let managedSecrets: string[] = [];
let centralSecrets: string[] = [];
const workerSecrets = new Set<string>();

const usable = (values: Iterable<string>) => [...new Set(values)].filter(value => value.length >= MIN_MANAGED_SECRET_LENGTH);
const order = () => {
  // Longest first, so a secret that contains another is replaced whole.
  managedSecrets = usable([...centralSecrets, ...workerSecrets]).sort((a, b) => b.length - a.length);
};

/** Replace central's set from its store. */
export function setManagedSecrets(values: Iterable<string>): void {
  centralSecrets = usable(values);
  order();
}

/** A worker keeps the values central sent with a turn for its process lifetime. */
export function addManagedSecrets(values: Iterable<string>): void {
  for (const value of usable(values)) {
    if (workerSecrets.size >= 4096) break;
    workerSecrets.add(value);
  }
  order();
}

/** Replace every occurrence, even inside a longer word: a value of eight or
 * more characters that the owner marked secret is never ordinary prose. */
export function redactManagedSecrets(value: string): string {
  for (const secret of managedSecrets) value = value.split(secret).join('[REDACTED:MCP_SECRET]');
  return value;
}

/** Streaming text: hold back any tail that could be the start of a secret,
 * so a value split across chunks is still replaced. `flush` releases the
 * rest when the stream ends. */
export function createSecretStreamRedactor() {
  let pending = '';
  const heldFrom = (text: string): number => {
    let cut = text.length;
    for (const secret of managedSecrets) {
      for (let length = Math.min(secret.length - 1, text.length); length > 0; length--) {
        if (text.endsWith(secret.slice(0, length))) { cut = Math.min(cut, text.length - length); break; }
      }
    }
    return cut;
  };
  return {
    push(chunk: string): string {
      const text = redactManagedSecrets(pending + chunk);
      const cut = heldFrom(text);
      pending = text.slice(cut);
      return text.slice(0, cut);
    },
    flush(): string {
      const rest = redactManagedSecrets(pending);
      pending = '';
      return rest;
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

interface ToolCallText { title: string; summary: string | null; locations: string[] }

/** Wrap one agent turn's output callbacks so managed secrets are replaced
 * before anything is emitted, journaled or stored. `finish` releases the
 * held stream tail and scrubs the final reply. */
export function redactTurnStreams<Tool extends ToolCallText>(streams: {
  onChunk: (text: string) => void;
  onToolResult: (name: string, text: string) => void;
  onToolCall?: (tool: Tool) => void;
}) {
  const chunks = createSecretStreamRedactor();
  const onToolCall = streams.onToolCall;
  return {
    streams: {
      onChunk: (text: string) => { const safe = chunks.push(text); if (safe) streams.onChunk(safe); },
      onToolResult: (name: string, text: string) => streams.onToolResult(redactManagedSecrets(name), redactManagedSecrets(text)),
      ...(onToolCall ? { onToolCall: (tool: Tool) => onToolCall({
        ...tool, title: redactManagedSecrets(tool.title), summary: tool.summary === null ? null : redactManagedSecrets(tool.summary),
        locations: tool.locations.map(redactManagedSecrets)
      }) } : {})
    },
    finish<Result extends { reply: string }>(result: Result): Result {
      const tail = chunks.flush();
      if (tail) streams.onChunk(tail);
      return { ...result, reply: redactManagedSecrets(result.reply) };
    }
  };
}

export function redactPermission<Request extends { title: string; locations: string[] }>(request: Request): Request {
  return { ...request, title: redactManagedSecrets(request.title), locations: request.locations.map(redactManagedSecrets) };
}
