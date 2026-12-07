/** Values this process holds that must never reach a model, message or log
 * line, mirroring the Rust runner's `register_secret`. Registration is never
 * undone: a rotated-out value is still a secret. */
const knownSecrets = new Set<string>();

/** Matches the Rust minimum: shorter values would redact ordinary words. */
export function registerSecretValue(value: string): void {
  if (value.length >= 4) knownSecrets.add(value);
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Scrub common credential shapes before text crosses a model or messaging boundary. */
export function redactTextSecrets(value: string): string {
  // Longest first, so a prefix secret cannot leave the rest of a longer one.
  // Word edges only where the secret starts or ends with a word character,
  // as in src/redact.rs, so a short value never corrupts a longer word.
  for (const secret of [...knownSecrets].sort((a, b) => b.length - a.length)) {
    const start = /^\w/.test(secret) ? '\\b' : '';
    const end = /\w$/.test(secret) ? '\\b' : '';
    value = value.replace(new RegExp(`${start}${escape(secret)}${end}`, 'g'), '[REDACTED:MCP_SECRET]');
  }
  return value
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
