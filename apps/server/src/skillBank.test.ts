import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Skill } from '@git-agent-harness/contracts';
import { fileURLToPath } from 'node:url';
import {
  addBinding,
  addCanonicalSkillBinding,
  clearSkillBindings,
  deleteSkill,
  ensureSkillAudience,
  getSkill,
  listBindings,
  listSkills,
  putSkill,
  removeBinding,
  resolveSkillBindings,
  setSkillBindings,
  seedSkillFromDocs
} from './skillBank.js';

/** Sets a per-test bank path, runs the body, then restores the environment.
 * MUST await the body: a synchronous finally would delete the env var while
 * async writes are still in flight, sending them to the real default bank
 * (~/.config/gah/skills.json) -- which is how the concurrent-writes test once
 * polluted a production node with 50 `bulk` skills. */
async function withTempBank(testFn: () => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-'));
  process.env.PARASAUR_SKILL_BANK_PATH = join(dir, 'skills.json');
  try {
    await testFn();
  } finally {
    delete process.env.PARASAUR_SKILL_BANK_PATH;
    rmSync(dir, { recursive: true, force: true });
  }
}

function skill(id: string, version: string, content = 'content'): Skill {
  return {
    id,
    version,
    displayName: id,
    description: `${id} v${version}`,
    content,
    backends: ['hermes'],
    source: 'test',
    createdAt: 1000,
    updatedAt: 1000
  };
}

test('a skill survives a write + re-read (restart) byte-identically', async () => {
  await withTempBank(() => {
    putSkill(skill('alpha', '1.0.0', 'the skill text\nwith newlines'));
    const reread = getSkill('alpha', '1.0.0');
    assert.equal(reread?.content, 'the skill text\nwith newlines');
    assert.equal(reread?.version, '1.0.0');
    assert.equal(getSkill('missing'), null);
  });
});

test('two versions coexist and unversioned reads resolve to the newest', async () => {
  await withTempBank(() => {
    putSkill(skill('alpha', '1.0.0', 'v1'));
    putSkill(skill('alpha', '2.0.0', 'v2'));
    putSkill(skill('alpha', '1.5.0', 'v1.5'));
    assert.equal(getSkill('alpha')?.version, '2.0.0');
    assert.equal(getSkill('alpha', '1.0.0')?.content, 'v1');
    assert.equal(getSkill('alpha', '1.5.0')?.content, 'v1.5');
    assert.equal(listSkills().filter((s) => s.id === 'alpha').length, 3);

    putSkill(skill('release', '1.0.0-rc.1', 'prerelease'));
    putSkill(skill('release', '1.0.0', 'release'));
    assert.equal(getSkill('release')?.content, 'release');
  });
});

test('a corrupted bank file produces a clear error naming the file, never an empty bank', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-'));
  const path = join(dir, 'skills.json');
  process.env.PARASAUR_SKILL_BANK_PATH = path;
  try {
    writeFileSync(path, '{not valid json', 'utf8');
    assert.throws(() => listSkills(), /Invalid skill bank at .*skills\.json/);
    writeFileSync(path, JSON.stringify({ skills: [{ id: 'x' }] }), 'utf8');
    assert.throws(() => listSkills(), /skills\[0\]\.version must be a string/);
  } finally {
    delete process.env.PARASAUR_SKILL_BANK_PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a persisted bank validates every skill field and the complete bindings shape', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-'));
  const path = join(dir, 'skills.json');
  process.env.PARASAUR_SKILL_BANK_PATH = path;
  const validSkill = skill('alpha', '1.0.0');
  const invalidBanks: Array<[string, unknown]> = [
    ['skills[0].id', { skills: [{ ...validSkill, id: 1 }], bindings: {} }],
    ['skills[0].version', { skills: [{ ...validSkill, version: null }], bindings: {} }],
    ['skills[0].displayName', { skills: [{ ...validSkill, displayName: false }], bindings: {} }],
    ['skills[0].description', { skills: [{ ...validSkill, description: [] }], bindings: {} }],
    ['skills[0].content', { skills: [{ ...validSkill, content: {} }], bindings: {} }],
    ['skills[0].backends', { skills: [{ ...validSkill, backends: 'hermes' }], bindings: {} }],
    ['skills[0].backends[0]', { skills: [{ ...validSkill, backends: [1] }], bindings: {} }],
    ['skills[0].source', { skills: [{ ...validSkill, source: 1 }], bindings: {} }],
    ['skills[0].createdAt', { skills: [{ ...validSkill, createdAt: 'now' }], bindings: {} }],
    ['skills[0].updatedAt', { skills: [{ ...validSkill, updatedAt: null }], bindings: {} }],
    ['bindings', { skills: [validSkill], bindings: [] }],
    ['bindings.alpha', { skills: [validSkill], bindings: { alpha: 'hermes:gah' } }],
    ['bindings.alpha[0]', { skills: [validSkill], bindings: { alpha: [1] } }],
    ['bindingOverrides', { skills: [validSkill], bindings: {}, bindingOverrides: {} }],
    ['bindingOverrides[0]', { skills: [validSkill], bindings: {}, bindingOverrides: [1] }]
  ];

  try {
    for (const [field, bank] of invalidBanks) {
      writeFileSync(path, JSON.stringify(bank), 'utf8');
      assert.throws(
        () => listSkills(),
        (error: unknown) => error instanceof Error
          && error.message.includes(`Invalid skill bank at ${path}`)
          && error.message.includes(field),
        field
      );
    }
  } finally {
    delete process.env.PARASAUR_SKILL_BANK_PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent writes never interleave into a partial file', async () => {
  await withTempBank(async () => {
    const path = process.env.PARASAUR_SKILL_BANK_PATH!;
    putSkill(skill('baseline', '1.0.0'));
    const skillBankModule = new URL('./skillBank.ts', import.meta.url).href;
    const childScript = `
      import { putSkill } from ${JSON.stringify(skillBankModule)};
      const index = process.argv[1];
      putSkill({
        id: 'bulk',
        version: index + '.0.0',
        displayName: 'bulk',
        description: 'child ' + index,
        content: 'x'.repeat(256 * 1024) + index,
        backends: ['hermes'],
        source: 'child-test',
        createdAt: 1000,
        updatedAt: 1000
      });
    `;

    let writersRunning = true;
    const writers = Promise.all(Array.from({ length: 12 }, (_, index) => new Promise<void>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', '--input-type=module', '--eval', childScript, String(index)],
        { env: { ...process.env, PARASAUR_SKILL_BANK_PATH: path }, stdio: ['ignore', 'ignore', 'pipe'] }
      );
      let stderr = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`skill writer exited ${code}: ${stderr}`));
      });
    }))).finally(() => { writersRunning = false; });
    const reader = (async () => {
      while (writersRunning) {
        listSkills();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    })();
    const results = await Promise.allSettled([writers, reader]);
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
    }

    assert.doesNotThrow(() => JSON.parse(readFileSync(path, 'utf8')));
    const skills = listSkills();
    assert.ok(skills.some((stored) => stored.id === 'baseline'));
    assert.ok(skills.some((stored) => stored.id === 'bulk'));
    assert.ok(skills.filter((stored) => stored.id === 'bulk').every((stored) => stored.content.length >= 256 * 1024));
  });
});

test('a skill bound to a backend cannot be deleted; the error names the bindings', async () => {
  await withTempBank(() => {
    putSkill(skill('alpha', '1.0.0'));
    addBinding('alpha', 'hermes:gah');
    assert.deepEqual(listBindings('alpha'), ['hermes:gah']);
    assert.throws(() => deleteSkill('alpha'), /still bound to hermes:gah/);
    assert.equal(getSkill('alpha', '1.0.0')?.content, 'content', 'bound skill still present');
    removeBinding('alpha', 'hermes:gah');
    const removed = deleteSkill('alpha');
    assert.equal(removed.length, 1);
    assert.equal(getSkill('alpha'), null);
  });
});

test('profile skill bindings replace canonical inheritance, including an empty override', async () => {
  await withTempBank(() => {
    putSkill(skill('alpha', '1.0.0'));
    putSkill(skill('alpha', '2.0.0'));
    putSkill(skill('beta', '1.0.0'));
    addCanonicalSkillBinding('alpha', 'hermes');

    assert.deepEqual(
      resolveSkillBindings('repo', 'hermes').skills.map(({ id, version }) => `${id}@${version}`),
      ['alpha@2.0.0']
    );

    setSkillBindings('repo', 'hermes', ['beta']);
    const overridden = resolveSkillBindings('repo', 'hermes');
    assert.equal(overridden.source, 'profile');
    assert.deepEqual(overridden.skills.map(({ id }) => id), ['beta']);

    setSkillBindings('repo', 'hermes', []);
    assert.deepEqual(resolveSkillBindings('repo', 'hermes').skills, []);

    clearSkillBindings('repo', 'hermes');
    assert.equal(resolveSkillBindings('repo', 'hermes').source, 'canonical');
    assert.deepEqual(resolveSkillBindings('repo', 'hermes').skills.map(({ id }) => id), ['alpha']);
  });
});

test('chat skill bindings override one session and fall back to the project selection', async () => {
  await withTempBank(() => {
    putSkill(skill('alpha', '1.0.0'));
    putSkill(skill('beta', '1.0.0'));
    addCanonicalSkillBinding('alpha', 'hermes');
    setSkillBindings('repo', 'hermes', ['beta']);
    setSkillBindings('repo', 'hermes', ['alpha'], { sessionId: 'chat-a' });

    const overridden = resolveSkillBindings('repo', 'hermes', { sessionId: 'chat-a' });
    assert.equal(overridden.source, 'session');
    assert.deepEqual(overridden.skills.map(({ id }) => id), ['alpha']);
    assert.deepEqual(resolveSkillBindings('repo', 'hermes', { sessionId: 'chat-b' }).skills.map(({ id }) => id), ['beta']);

    clearSkillBindings('repo', 'hermes', { sessionId: 'chat-a' });
    const inherited = resolveSkillBindings('repo', 'hermes', { sessionId: 'chat-a' });
    assert.equal(inherited.source, 'profile');
    assert.deepEqual(inherited.skills.map(({ id }) => id), ['beta']);
  });
});

test('profile bindings reject missing and incompatible skill ids before dispatch', async () => {
  await withTempBank(() => {
    putSkill(skill('alpha', '1.0.0'));
    assert.throws(
      () => setSkillBindings('repo', 'hermes', ['missing']),
      /Skill 'missing' does not exist/
    );
    assert.throws(
      () => setSkillBindings('repo', 'codex', ['alpha']),
      /Skill 'alpha' does not support backend 'codex'/
    );
    addBinding('missing', 'backend:hermes');
    assert.throws(
      () => resolveSkillBindings('repo', 'hermes'),
      /Bound skill 'missing' does not exist/
    );
  });
});

test('seed from docs makes the doc a first-class record, idempotently', async () => {
  await withTempBank(() => {
    const dir = mkdtempSync(join(tmpdir(), 'gah-skills-'));
    const docPath = join(dir, 'gah-manager-skill.md');
    writeFileSync(docPath, '# Role: GAH Manager\n\ncontent here\n', 'utf8');
    try {
      const seeded = seedSkillFromDocs(docPath, 'docs/gah-manager-skill.md', 'gah-manager', '1.0.0', 'GAH Manager', 'desc', ['hermes'], 'manager');
      assert.equal(seeded?.content, '# Role: GAH Manager\n\ncontent here\n');
      assert.equal(seeded?.audience, 'manager');
      // Idempotent: a second seed never overwrites.
      writeFileSync(docPath, '# changed', 'utf8');
      assert.equal(seedSkillFromDocs(docPath, 'docs/gah-manager-skill.md', 'gah-manager', '1.0.0', 'GAH Manager', 'desc', ['hermes'], 'manager'), null);
      assert.equal(getSkill('gah-manager', '1.0.0')?.content, '# Role: GAH Manager\n\ncontent here\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test('skill binding pins survive newer versions and clearing restores newest', async () => {
  await withTempBank(() => {
    putSkill(skill('alpha', '1.0.0'));
    putSkill(skill('alpha', '2.0.0'));
    setSkillBindings('repo', 'hermes', [{ id: 'alpha', version: '1.0.0' }]);
    assert.equal(resolveSkillBindings('repo', 'hermes').skills[0].version, '1.0.0');
    putSkill(skill('alpha', '3.0.0'));
    assert.equal(resolveSkillBindings('repo', 'hermes').skills[0].version, '1.0.0');
    assert.throws(() => setSkillBindings('repo', 'hermes', [{ id: 'alpha', version: 'missing' }]), /does not exist/);
    assert.equal(resolveSkillBindings('repo', 'hermes').skills[0].version, '1.0.0');
    setSkillBindings('repo', 'hermes', ['alpha']);
    assert.equal(resolveSkillBindings('repo', 'hermes').skills[0].version, '3.0.0');
  });
});


test('manager-only skills are filtered for workers at every label scope (#1730)', async () => {
  await withTempBank(() => {
    // Legacy layout: gah-manager bound at an unscoped canonical label and at
    // a profile override (the chat UI saves the inherited set plus a toggle
    // there), its record still without the audience field.
    putSkill(skill('gah-manager', '1.0.0', '# Role: Parasaur Manager\n\nYou do not write the fix yourself.'));
    putSkill(skill('team-rules', '1.0.0'));
    addCanonicalSkillBinding('gah-manager', 'hermes');
    setSkillBindings('repo', 'hermes', ['gah-manager', 'team-rules']);

    assert.deepEqual(
      resolveSkillBindings('repo', 'hermes', { role: 'worker' }).skills.map(({ id }) => id),
      ['team-rules']
    );
    assert.deepEqual(
      resolveSkillBindings('repo', 'hermes', { role: 'manager' }).skills.map(({ id }) => id),
      ['gah-manager', 'team-rules']
    );
    // Role-less resolutions (status views, bindings UI) apply no filter.
    assert.deepEqual(
      resolveSkillBindings('repo', 'hermes').skills.map(({ id }) => id),
      ['gah-manager', 'team-rules']
    );
  });
});

test('the built-in manager skill id is manager-only even without the audience field (#1730)', async () => {
  await withTempBank(() => {
    putSkill(skill('gah-manager', '1.0.0')); // no audience: as written before #1730
    addCanonicalSkillBinding('gah-manager', 'hermes');
    assert.deepEqual(
      resolveSkillBindings('repo', 'hermes', { role: 'worker' }).skills,
      []
    );
    assert.deepEqual(
      resolveSkillBindings('repo', 'hermes', { role: 'manager' }).skills.map(({ id }) => id),
      ['gah-manager']
    );
  });
});

test('ensureSkillAudience marks every version without touching content, versions or bindings', async () => {
  await withTempBank(() => {
    putSkill(skill('gah-manager', '0.9.0', 'old text'));
    putSkill(skill('gah-manager', '1.0.0', 'new text'));
    putSkill(skill('other', '1.0.0'));
    // A version-pinned canonical binding must keep its pin.
    addBinding('gah-manager', 'backend:hermes');
    const file = JSON.parse(readFileSync(join(process.env.PARASAUR_SKILL_BANK_PATH!), 'utf8'));
    file.bindings['gah-manager'] = [{ label: 'backend:hermes', version: '0.9.0' }];
    writeFileSync(process.env.PARASAUR_SKILL_BANK_PATH!, JSON.stringify(file));

    ensureSkillAudience('gah-manager', 'manager');
    ensureSkillAudience('gah-manager', 'manager'); // idempotent

    assert.equal(getSkill('gah-manager', '0.9.0')?.audience, 'manager');
    assert.equal(getSkill('gah-manager', '0.9.0')?.content, 'old text');
    assert.equal(getSkill('gah-manager', '1.0.0')?.audience, 'manager');
    assert.equal(getSkill('other', '1.0.0')?.audience, undefined);
    assert.deepEqual(listBindings('gah-manager'), ['backend:hermes']);

    // The pin still resolves for the manager; the worker gets nothing.
    const manager = resolveSkillBindings('repo', 'hermes', { role: 'manager' });
    assert.deepEqual(manager.skills.map(({ id, version }) => `${id}@${version}`), ['gah-manager@0.9.0']);
    assert.deepEqual(resolveSkillBindings('repo', 'hermes', { role: 'worker' }).skills, []);
  });
});

test('shared fixture pins this resolver and the Rust resolver together (#1730)', async () => {
  const fixturePath = fileURLToPath(new URL('../../../tests/fixtures/skill_bank_audience.json', import.meta.url));
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
    bank: unknown;
    cases: { profile: string; backend: string; instance: string | null; role: 'manager' | 'worker' | null; expected: string[] }[];
  };
  await withTempBank(() => {
    writeFileSync(process.env.PARASAUR_SKILL_BANK_PATH!, JSON.stringify(fixture.bank));
    for (const testCase of fixture.cases) {
      const resolved = resolveSkillBindings(testCase.profile, testCase.backend, {
        instance: testCase.instance ?? undefined,
        role: testCase.role ?? undefined
      });
      assert.deepEqual(
        resolved.skills.map(({ id, version }) => `${id}@${version}`),
        testCase.expected,
        `case profile=${testCase.profile} backend=${testCase.backend} instance=${testCase.instance} role=${testCase.role}`
      );
    }
  });
});
