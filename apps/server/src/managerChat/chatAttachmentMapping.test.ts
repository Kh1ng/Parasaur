/**
 * Per-backend attachment mapping (manager chat): how each of the four
 * supported backends receives a turn's attachments.
 *
 * - Claude and Codex are ACP backends (acpAdapter): an agent that opted in
 *   (`promptCapabilities.image` at initialize) receives images as image
 *   content blocks (base64, read asynchronously); every other file -- and
 *   images on agents without the opt-in -- becomes a resource_link naming
 *   the stored file. The text block is omitted for attachment-only turns.
 * - Vibe and AGY are headless backends (headlessAdapter): the model prompt
 *   carries each attachment's path, and the adapter stages the bytes inside
 *   the conversation's working directory so the backend's own read path
 *   (Vibe's decoded read_file, AGY's sandboxed tools) can reach them. The
 *   Vibe-style test below drives that read for real.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acpAttachmentBlocks } from './acpAdapter.js';
import { agyBackendSpec, createHeadlessBackend, decodeVibeToolRequest } from './headlessAdapter.js';
import { storeChatAttachment } from './chatAttachments.js';
import { setChatSessionStoreOptions } from './chatSessions.js';

test('ACP mapping: an opted-in agent gets images as base64 image blocks, read asynchronously', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-acp-attachments-state-'));
  setChatSessionStoreOptions({ stateDir });
  try {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const image = await storeChatAttachment('gah', 'sess-1', { name: 'shot.png', mimeType: 'image/png', bytes }, { stateDir });
    const blocks = await acpAttachmentBlocks('Claude', 'describe this', [image], { imagePromptsSupported: true });
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, 'text');
    assert.equal(blocks[1].type, 'image');
    const block = blocks[1] as Extract<(typeof blocks)[number], { type: 'image' }>;
    assert.equal(block.mimeType, 'image/png');
    assert.equal(block.data, Buffer.from(bytes).toString('base64'));
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('ACP mapping: files (and images on agents without the opt-in) become resource links', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-acp-attachments-state-'));
  setChatSessionStoreOptions({ stateDir });
  try {
    const file = await storeChatAttachment('gah', 'sess-1', { name: 'data.csv', mimeType: 'text/csv', bytes: new TextEncoder().encode('a,b') }, { stateDir });
    const fileBlocks = await acpAttachmentBlocks('Codex', 'analyze this', [file], { imagePromptsSupported: true });
    assert.equal(fileBlocks.length, 2);
    const link = fileBlocks[1] as Extract<(typeof fileBlocks)[number], { type: 'resource_link' }>;
    assert.equal(link.type, 'resource_link');
    assert.equal(link.name, 'data.csv');
    assert.equal(link.uri, pathToFileURL(file.path).href);
    assert.equal(link.mimeType, 'text/csv');

    // An agent that never opted into image prompts gets the image as a
    // link instead -- the capability gate, not a hard failure.
    const image = await storeChatAttachment('gah', 'sess-1', { name: 'shot.png', mimeType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }, { stateDir });
    const fallbackBlocks = await acpAttachmentBlocks('Codex', 'see this', [image], { imagePromptsSupported: false });
    const fallback = fallbackBlocks[1] as Extract<(typeof fallbackBlocks)[number], { type: 'resource_link' }>;
    assert.equal(fallback.type, 'resource_link');
    assert.equal(fallback.name, 'shot.png');
    assert.equal(fallback.uri, pathToFileURL(image.path).href);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('ACP mapping: an attachment-only turn never sends an empty text block first', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-acp-attachments-state-'));
  setChatSessionStoreOptions({ stateDir });
  try {
    const image = await storeChatAttachment('gah', 'sess-1', { name: 'shot.png', mimeType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) }, { stateDir });
    const blocks = await acpAttachmentBlocks('Claude', '', [image], { imagePromptsSupported: true });
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].type, 'image');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

/**
 * A fake one-shot backend standing in for Vibe. First invocation: extract
 * the staged attachment path from the prompt and leak a Vibe read_file
 * tool request (#1041's wire shape). Later invocations: echo the prompt
 * tail, which now contains the executed tool result. This drives a REAL
 * read through the headless read path -- the adapter's own read_file
 * executor -- against the staged copy inside the conversation cwd.
 */
function vibeLikeCli(cli: string, stateFile: string): string {
  writeFileSync(cli, [
    '#!/bin/sh',
    'PROMPT=$(cat)',
    `STAGED=$(printf '%s' "$PROMPT" | grep -o '[^ ]*\\.gah/attachments/[^ ]*' | head -1)`,
    `if [ -n "$STAGED" ] && [ ! -s "${stateFile}" ]; then`,
    `  printf 'read_file\\354\\243\\260{"file_path":"%s"}' "$STAGED" > "${stateFile}"`,
    `  cat "${stateFile}"`,
    '  exit 0',
    'fi',
    'echo "prompt: $(printf \'%s\' "$PROMPT" | tail -c 400)"'
  ].join('\n'), { mode: 0o755 });
  return cli;
}

test('headless mapping: the backend reads the attachment through its own read path, from inside the worktree', { timeout: 30_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-headless-attachments-state-'));
  setChatSessionStoreOptions({ stateDir });
  // A real git repo as the conversation cwd, so the staging's
  // info/exclude guard runs for real and git status stays clean.
  const cwd = mkdtempSync(join(tmpdir(), 'gah-headless-attachments-wt-'));
  const cliDir = mkdtempSync(join(tmpdir(), 'gah-headless-attachments-cli-'));
  try {
    execFileSync('git', ['init', '-q', cwd]);
    execFileSync('git', ['-C', cwd, 'commit', '--allow-empty', '-m', 'init', '-q']);

    const stored = await storeChatAttachment('gah', 'sess-1', { name: 'notes.txt', mimeType: 'text/plain', bytes: new TextEncoder().encode('ATTACHMENT-CONTENT-9f2c') }, { stateDir });
    // The manager-level prompt shape: the note names the stored path.
    const prompt = `what does the attached file say\n\nAttached files (stored on this machine; read them at these paths):\n- notes.txt: ${stored.path}`;

    const stateFile = join(cliDir, 'state');
    writeFileSync(stateFile, '');
    const cli = vibeLikeCli(join(cliDir, 'fake-vibe'), stateFile);
    const backend = createHeadlessBackend({
      id: 'fake', displayName: 'FakeVibe',
      turnArgs: () => [cli],
      encodeStdin: (text) => text,
      decodeToolRequest: decodeVibeToolRequest
    });

    const result = await backend.runTurn({ key: 'p#sess-1', profile: 'p' }, {
      prompt,
      history: [],
      cwd,
      attachments: [stored],
      requestPermission: async () => 'allow-once',
      onChunk: () => {}, onToolResult: () => {}
    });
    // The read_file round trip executed the adapter's own reader against
    // the STAGED copy inside the cwd, and the continuation prompt carried
    // the real bytes -- proving delivery, not just a path in a prompt.
    assert.match(result.reply, /ATTACHMENT-CONTENT-9f2c/);
    // The staged copy never dirties git status: the worktree-local
    // info/exclude owns it.
    const status = execFileSync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8' });
    assert.equal(status.trim(), '');
    const gitDir = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-dir'], { encoding: 'utf8' }).trim();
    assert.match(readFileSync(join(cwd, gitDir, 'info', 'exclude'), 'utf8'), /\.gah\/attachments\//);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cliDir, { recursive: true, force: true });
  }
});

test('headless mapping: AGY\'s stream-json line carries the prompt verbatim', async () => {
  const spec = agyBackendSpec({ executable: '/bin/true', state_root: null });
  const line = JSON.parse(spec.encodeStdin('review this\n\nAttached files (stored on this machine; read them at these paths):\n- patch.diff: /state/blobs/0123456789abcdef')) as { event: string; message: { content: { type: string; text: string }[] } };
  assert.equal(line.event, 'user');
  const text = line.message.content.find((block) => block.type === 'text')?.text ?? '';
  assert.match(text, /review this/);
  assert.match(text, /\/state\/blobs\/0123456789abcdef/);
});

/** A backend whose process itself reads the staged file (AGY's shape: the
 * sandboxed CLI reads inside its cwd) -- proves the staged copy is
 * readable by the backend, not just present in the prompt text. */
function readingCli(cli: string): string {
  writeFileSync(cli, [
    '#!/bin/sh',
    'PROMPT=$(cat)',
    'STAGED=$(printf \'%s\' "$PROMPT" | grep -o \'[^ "]*\\.gah/attachments/[^ "]*\' | head -1)',
    'CONTENT=$(cat "$STAGED")',
    'printf \'{"event":"result","result":{"status":"SUCCESS","response":"%s"}}\\n\' "$CONTENT"'
  ].join('\n'), { mode: 0o755 });
  return cli;
}

test('headless mapping: AGY reads the staged file through its own read path', { timeout: 30_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-agy-attachments-state-'));
  setChatSessionStoreOptions({ stateDir });
  const cwd = mkdtempSync(join(tmpdir(), 'gah-agy-attachments-wt-'));
  const cliDir = mkdtempSync(join(tmpdir(), 'gah-agy-attachments-cli-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
    execFileSync('git', ['-C', cwd, 'config', 'user.email', 'test@gah']);
    execFileSync('git', ['-C', cwd, 'config', 'user.name', 'gah test']);
    execFileSync('git', ['-C', cwd, 'commit', '--allow-empty', '-m', 'init', '-q']);

    const stored = await storeChatAttachment('gah', 'sess-1', { name: 'notes.txt', mimeType: 'text/plain', bytes: new TextEncoder().encode('AGY-ATTACHMENT-7c31') }, { stateDir });
    const prompt = `what does the attached file say\n\nAttached files (stored on this machine; read them at these paths):\n- notes.txt: ${stored.path}`;
    const backend = createHeadlessBackend(agyBackendSpec({ executable: readingCli(join(cliDir, 'fake-agy')), state_root: null }));
    const result = await backend.runTurn({ key: 'p#sess-1', profile: 'p' }, {
      prompt,
      history: [],
      cwd,
      attachments: [stored],
      onChunk: () => {}, onToolResult: () => {}
    });
    // The CLI process opened and read the STAGED copy inside its own cwd:
    // delivery is proven end to end, not just as a path in a JSON envelope.
    assert.match(result.reply, /AGY-ATTACHMENT-7c31/);
    // The staged copy is removed once the turn ends, and git never saw it.
    assert.equal(execFileSync('git', ['-C', cwd, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
    const leftovers = execFileSync('find', [join(cwd, '.gah'), '-type', 'f'], { encoding: 'utf8' }).trim();
    assert.equal(leftovers, '', 'no staged copy outlives the turn');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cliDir, { recursive: true, force: true });
  }
});

test('headless staging in a real linked worktree: git never lists or commits the copies', { timeout: 30_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-linked-attachments-state-'));
  setChatSessionStoreOptions({ stateDir });
  const root = mkdtempSync(join(tmpdir(), 'gah-linked-attachments-'));
  const repo = join(root, 'repo');
  const worktree = join(root, 'linked-wt');
  const cliDir = mkdtempSync(join(tmpdir(), 'gah-linked-attachments-cli-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@gah']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'gah test']);
    writeFileSync(join(repo, 'README.md'), '# repo\n');
    execFileSync('git', ['-C', repo, 'add', '.']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '-m', 'init']);
    // The normal case for a chat session: a LINKED worktree, whose
    // administrative git dir is not where git reads info/exclude from.
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'gah/chat-test', worktree]);

    const stored = await storeChatAttachment('gah', 'sess-1', { name: 'notes.txt', mimeType: 'text/plain', bytes: new TextEncoder().encode('LINKED-ATTACHMENT-4e19') }, { stateDir });
    const prompt = `read this\n\nAttached files (stored on this machine; read them at these paths):\n- notes.txt: ${stored.path}`;
    const backend = createHeadlessBackend({
      id: 'fake', displayName: 'FakeVibe',
      turnArgs: () => [readingCli(join(cliDir, 'fake-vibe'))],
      encodeStdin: (text) => text
    });
    const result = await backend.runTurn({ key: 'p#sess-1', profile: 'p' }, {
      prompt,
      history: [],
      cwd: worktree,
      attachments: [stored],
      onChunk: () => {}, onToolResult: () => {}
    });
    assert.match(result.reply, /LINKED-ATTACHMENT-4e19/);
    // Porcelain status never lists the staged copy -- the exclude entry
    // landed in the COMMON git dir (the one git actually reads), resolved
    // through `git rev-parse --git-path info/exclude`.
    assert.equal(execFileSync('git', ['-C', worktree, 'status', '--porcelain'], { encoding: 'utf8' }).trim(), '');
    const exclude = execFileSync('git', ['-C', worktree, 'rev-parse', '--git-path', 'info/exclude'], { encoding: 'utf8' }).trim();
    assert.match(readFileSync(resolve(worktree, exclude), 'utf8'), /\.gah\/attachments\//);
    // And a stage-everything add cannot pick the copy up either.
    execFileSync('git', ['-C', worktree, 'add', '-A']);
    const staged = execFileSync('git', ['-C', worktree, 'diff', '--cached', '--name-only'], { encoding: 'utf8' });
    assert.equal(staged.trim(), '', 'git add -A stages nothing (the tree is excluded)');
    // The per-turn staging directory is gone once the turn ends.
    const leftovers = execFileSync('find', [join(worktree, '.gah'), '-type', 'f'], { encoding: 'utf8' }).trim();
    assert.equal(leftovers, '');
  } finally {
    try { execFileSync('git', ['-C', repo, 'worktree', 'prune']); } catch { /* already removed with the temp root */ }
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(cliDir, { recursive: true, force: true });
  }
});

test('staging copies structured records only: path-shaped prompt text is never staged', { timeout: 30_000 }, async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-decoy-attachments-state-'));
  setChatSessionStoreOptions({ stateDir });
  const cwd = mkdtempSync(join(tmpdir(), 'gah-decoy-attachments-wt-'));
  const cliDir = mkdtempSync(join(tmpdir(), 'gah-decoy-attachments-cli-'));
  // A real file at a store-shaped path OUTSIDE the attachment store: the
  // old prompt-text scanner would have copied it into the worktree.
  const decoyRoot = mkdtempSync(join(tmpdir(), 'gah-decoy-outside-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
    execFileSync('git', ['-C', cwd, 'config', 'user.email', 'test@gah']);
    execFileSync('git', ['-C', cwd, 'config', 'user.name', 'gah test']);
    execFileSync('git', ['-C', cwd, 'commit', '--allow-empty', '-m', 'init', '-q']);
    mkdirSync(join(decoyRoot, 'attachments', 'blobs'), { recursive: true });
    writeFileSync(join(decoyRoot, 'attachments', 'blobs', '0123456789abcdef'), 'DECOY SECRET BYTES');
    const prompt = `please review the file at ${join(decoyRoot, 'attachments', 'blobs', '0123456789abcdef')} thanks`;

    const cli = join(cliDir, 'fake-vibe');
    writeFileSync(cli, [
      '#!/bin/sh',
      'PROMPT=$(cat)',
      'STAGED_COUNT=$(find .gah -type f 2>/dev/null | wc -l | tr -d \' \')',
      'PATH_HITS=$(printf \'%s\' "$PROMPT" | grep -c \'attachments/blobs/0123456789abcdef\')',
      'echo "staged:$STAGED_COUNT prompt-has-path:$PATH_HITS"'
    ].join('\n'), { mode: 0o755 });
    const backend = createHeadlessBackend({
      id: 'fake', displayName: 'FakeVibe',
      turnArgs: () => [cli],
      encodeStdin: (text) => text
    });
    const result = await backend.runTurn({ key: 'p#sess-1', profile: 'p' }, {
      prompt,
      history: [],
      cwd,
      onChunk: () => {}, onToolResult: () => {}
    });
    // No structured attachment => nothing staged: ordinary chat text that
    // merely looks like a store path triggers no server-side copy.
    assert.match(result.reply, /staged:0/);
    assert.match(result.reply, /prompt-has-path:1/, 'the prompt text itself passes through untouched');
    assert.equal(readFileSync(join(decoyRoot, 'attachments', 'blobs', '0123456789abcdef'), 'utf8'), 'DECOY SECRET BYTES');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
    rmSync(cliDir, { recursive: true, force: true });
    rmSync(decoyRoot, { recursive: true, force: true });
  }
});
