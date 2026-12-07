/**
 * Per-backend attachment mapping (manager chat): how each of the four
 * supported backends receives a turn's attachments.
 *
 * - Claude and Codex are ACP backends (acpAdapter): images become image
 *   content blocks (base64), other files become resource_link blocks
 *   naming the stored file -- both built by acpAttachmentBlocks, the same
 *   function their runTurn path calls.
 * - Vibe and AGY are headless backends (headlessAdapter): every
 *   headless turn's prompt is annotated with the stored paths by
 *   headlessAttachmentNote; Vibe's encoder passes the prompt through
 *   verbatim, AGY's wraps it in its stream-json line.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acpAttachmentBlocks } from './acpAdapter.js';
import { agyBackendSpec, createHeadlessBackend, headlessAttachmentNote } from './headlessAdapter.js';
import type { ManagerAttachment } from './registry.js';

function attachment(partial: Partial<ManagerAttachment> & Pick<ManagerAttachment, 'path'>): ManagerAttachment {
  return {
    id: partial.id ?? 'att-1',
    name: partial.name ?? 'file.bin',
    mimeType: partial.mimeType ?? null,
    size: partial.size ?? 4,
    kind: partial.kind ?? 'file',
    path: partial.path
  };
}

test('ACP mapping: an image becomes a base64 image content block', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-acp-attachments-'));
  try {
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const imagePath = join(dir, 'att-1-shot.png');
    writeFileSync(imagePath, bytes);
    const blocks = acpAttachmentBlocks('Claude', 'describe this', [
      attachment({ id: 'att-1', name: 'shot.png', mimeType: 'image/png', size: bytes.byteLength, kind: 'image', path: imagePath })
    ]);
    assert.equal(blocks.length, 2);
    assert.equal(blocks[0].type, 'text');
    assert.equal(blocks[1].type, 'image');
    const image = blocks[1] as Extract<(typeof blocks)[number], { type: 'image' }>;
    assert.equal(image.mimeType, 'image/png');
    assert.equal(image.data, Buffer.from(bytes).toString('base64'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP mapping: a non-image file becomes a resource_link to its stored path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-acp-attachments-'));
  try {
    const filePath = join(dir, 'att-2-data.csv');
    writeFileSync(filePath, 'a,b\n1,2\n');
    const blocks = acpAttachmentBlocks('Codex', 'analyze this', [
      attachment({ id: 'att-2', name: 'data.csv', mimeType: 'text/csv', size: 8, kind: 'file', path: filePath })
    ]);
    assert.equal(blocks.length, 2);
    const link = blocks[1] as Extract<(typeof blocks)[number], { type: 'resource_link' }>;
    assert.equal(link.type, 'resource_link');
    assert.equal(link.name, 'data.csv');
    assert.equal(link.uri, pathToFileURL(filePath).href);
    assert.equal(link.mimeType, 'text/csv');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP mapping: an attachment of unknown kind fails loudly instead of dropping', () => {
  const bogus = attachment({ kind: 'video' as ManagerAttachment['kind'], path: '/tmp/x' });
  assert.throws(() => acpAttachmentBlocks('Claude', 'p', [bogus]), /cannot deliver.*unknown attachment kind/);
});

test('headless mapping: the prompt carries each stored path, images labeled', () => {
  const note = headlessAttachmentNote('Vibe', 'look at these', [
    attachment({ id: 'a', name: 'shot.png', kind: 'image', mimeType: 'image/png', path: '/state/attachments/a-shot.png' }),
    attachment({ id: 'b', name: 'data.csv', kind: 'file', mimeType: 'text/csv', path: '/state/attachments/b-data.csv' })
  ]);
  assert.ok(note.startsWith('look at these'));
  assert.ok(note.includes('/state/attachments/a-shot.png'));
  assert.ok(note.includes('/state/attachments/b-data.csv'));
  assert.ok(note.includes('shot.png (image file)'));
  assert.throws(
    () => headlessAttachmentNote('Vibe', 'p', [attachment({ kind: 'video' as ManagerAttachment['kind'], path: '/tmp/x' })]),
    /cannot deliver.*unknown attachment kind/
  );
  // An attachment-only message still produces a usable prompt.
  assert.ok(headlessAttachmentNote('Vibe', '', [attachment({ path: '/state/attachments/a-shot.png' })]).includes('/state/attachments/a-shot.png'));
});

test('headless mapping: a full Vibe-style turn delivers the paths over stdin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-headless-attachments-'));
  try {
    // Same encoder Vibe's spec uses: the prompt passes through verbatim.
    const cli = join(dir, 'fake-backend');
    // eslint-disable-next-line no-template-curly-in-string
    writeFileSync(cli, '#!/bin/sh\necho "prompt: $(cat)"\n', { mode: 0o755 });
    const backend = createHeadlessBackend({
      id: 'fake', displayName: 'Fake',
      turnArgs: () => [cli],
      encodeStdin: (prompt) => prompt
    });
    const result = await backend.runTurn({ key: 'p#s1', profile: 'p' }, {
      prompt: 'what do you see',
      history: [],
      attachments: [
        attachment({ id: 'a', name: 'shot.png', kind: 'image', path: '/state/attachments/a-shot.png' }),
        attachment({ id: 'b', name: 'data.csv', kind: 'file', path: '/state/attachments/b-data.csv' })
      ],
      onChunk: () => {}, onToolResult: () => {}
    });
    assert.match(result.reply, /prompt: what do you see/);
    assert.match(result.reply, /\/state\/attachments\/a-shot\.png/);
    assert.match(result.reply, /\/state\/attachments\/b-data\.csv/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('headless mapping: AGY\'s stream-json line carries the annotated prompt', () => {
  const spec = agyBackendSpec({ executable: '/bin/true', state_root: null });
  const line = JSON.parse(spec.encodeStdin(headlessAttachmentNote('Agy', 'review this', [
    attachment({ id: 'a', name: 'patch.diff', kind: 'file', path: '/state/attachments/a-patch.diff' })
  ]))) as { event: string; message: { content: { type: string; text: string }[] } };
  assert.equal(line.event, 'user');
  const text = line.message.content.find((block) => block.type === 'text')?.text ?? '';
  assert.match(text, /review this/);
  assert.match(text, /\/state\/attachments\/a-patch\.diff/);
});
