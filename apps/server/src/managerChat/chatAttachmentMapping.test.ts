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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
