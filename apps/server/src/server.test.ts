import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer, initializeSkillBank } from './server.js';
import { chooseDefaultProfile } from './defaultProfile.js';
import { getCoordinatorIdentity, resetCachedCoordinatorIdentity } from './coordinatorIdentity.js';
import { configureChatRouting } from './chatRouting.js';
import { RegistryService } from './registryService.js';
import { addRemoteProject } from './projectCatalog.js';
import type { ConfigProfileSummary, DoctorSnapshot, ProfileSummary, SettingsConfigProfileSummary } from '@git-agent-harness/contracts';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { archiveSession, createSession, getSession, setChatSessionStoreOptions, storeSession, updateSession } from './managerChat/chatSessions.js';
import { withFixtureServer } from './fixtureGahHarness.js';
import { setSessionLogOptions } from './managerChat/ManagerChatManager.js';
import { readLog } from './managerChat/sessionLog.js';

const gitFixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../tests/fixtures');

test('HTTP dispatch rejects malformed execution controls before starting work', async () => {
  await withFixtureServer(async base => {
    for (const options of [{ dryRun: 'true' }, { retries: -1 }, { manualWorker: 'false' }]) {
      const response = await fetch(`${base}/api/dispatch`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: 'gah', providerKind: 'codex', instanceId: 'codex-0', repo: 'owner/repo', mode: 'review', ...options }) });
      assert.equal(response.status, 400);
      assert.match((await response.json() as { error: string }).error, /Execution options/);
    }
  });
});

test('all API routes require remote authentication while health and trusted local access remain usable', async () => {
  const saved = { COORDINATOR_TOKEN: process.env.COORDINATOR_TOKEN, PARASAUR_ALLOW_INSECURE_HTTP: process.env.PARASAUR_ALLOW_INSECURE_HTTP };
  process.env.COORDINATOR_TOKEN = 'test-api-token';
  process.env.PARASAUR_ALLOW_INSECURE_HTTP = '1';
  const remote = { 'X-Forwarded-For': '198.51.100.1' };
  try {
    await withFixtureServer(async base => {
      // Start with a harmless fixture read so the pre-fix negative control has no side effects.
      for (const path of ['/api/profiles', '/api/config', '/api/manager-chat/sessions', '/api/usage/report', '/api/dispatch', '/api/loop/start', '/api/ledger/clear-attempts', '/api/hold/set', '/api/availability/clear', '/api/git/pr', '/api/git/pull-request/update', '/api/not-yet-implemented']) {
        const response = await fetch(base + path, { headers: remote });
        assert.equal(response.status, 401, path);
      }
      for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
        assert.equal((await fetch(`${base}/api/not-yet-implemented`, { method, headers: remote })).status, 401, method);
      }
      assert.equal((await fetch(`${base}/api/dispatch`, { method: 'POST', headers: { ...remote, 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
      assert.equal((await fetch(`${base}/api/profiles`, { headers: { ...remote, Authorization: 'Bearer incorrect' } })).status, 401);
      const authenticated = { ...remote, Authorization: 'Bearer test-api-token' };
      assert.equal((await fetch(`${base}/api/profiles`, { headers: authenticated })).status, 200);
      assert.equal((await fetch(`${base}/api/dispatch`, { method: 'POST', headers: { ...authenticated, 'Content-Type': 'application/json' }, body: '{}' })).status, 400, 'Valid authentication reaches dispatch validation');
      assert.equal((await fetch(`${base}/api/not-yet-implemented`, { headers: authenticated })).status, 404);
      assert.equal((await fetch(`${base}/api/profiles`)).status, 200);
      assert.equal((await fetch(`${base}/health`, { headers: remote })).status, 200);
      delete process.env.PARASAUR_ALLOW_INSECURE_HTTP;
      assert.equal((await fetch(`${base}/api/profiles`, { headers: authenticated })).status, 403);
      assert.equal((await fetch(`${base}/api/profiles`, { headers: { ...authenticated, 'X-Forwarded-Proto': 'https' } })).status, 200);
    });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

// #1549: routes that start processes share one per-client limiter; the
// unknown profile makes each counted request fail before any worktree work.
test('process-starting routes are rate-limited while sibling reads are not', async () => {
  await withFixtureServer(async base => {
    const create = () => fetch(`${base}/api/manager-chat/sessions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'missing-profile' })
    });
    for (let request = 0; request < 30; request++) assert.notEqual((await create()).status, 429, `request ${request + 1}`);
    const limited = await create();
    assert.equal(limited.status, 429);
    assert.equal((await limited.json() as { error: string }).error, 'rate_limited');
    assert.equal((await fetch(`${base}/api/dispatch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 429, 'the bucket is shared across process routes');
    assert.equal((await fetch(`${base}/api/git/diff?mode=worktree`)).status, 429, 'the git diff read shares the bucket');
    assert.notEqual((await fetch(`${base}/api/manager-chat/sessions?profile=missing-profile`)).status, 429, 'GET on the same path is not limited');
    assert.notEqual((await fetch(`${base}/api/manager-chat/sessions/all`)).status, 429, 'GET on a sibling path is not limited');
  });
});

// Session metadata updates share the settings-write bucket; once it is
// exhausted the handler, and so the session index write, is never reached.
test('session updates share the settings-write limiter and a rejected update leaves the session index unchanged', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-session-update-limit-'));
  const profile = 'session-update-limit';
  setChatSessionStoreOptions({ stateDir });
  try {
    const session = await createSession(
      { profile, profileInfo: { repo_id: 'repo', local_path: stateDir, worktree_base: join(stateDir, 'worktrees') }, backend: 'codex', worktree: false }
    );
    const indexPath = join(stateDir, `project-${profile}`, 'sessions.json');
    await withFixtureServer(async base => {
      const update = (title: string) => fetch(`${base}/api/manager-chat/sessions/update`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile, sessionId: session.id, title })
      });
      for (let request = 1; request <= 120; request++) assert.equal((await update(`title ${request}`)).status, 200, `request ${request}`);
      const before = readFileSync(indexPath, 'utf8');
      assert.equal((JSON.parse(before) as { sessions: { title: string }[] }).sessions[0].title, 'title 120');
      const limited = await update('rejected');
      assert.equal(limited.status, 429);
      assert.equal((await limited.json() as { error: string }).error, 'rate_limited');
      assert.equal(readFileSync(indexPath, 'utf8'), before, 'a rejected update does not reach the session store');
      assert.equal((await fetch(`${base}/api/manager-chat/preview/set`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 429, 'the bucket is shared with other settings writes');
      assert.notEqual((await fetch(`${base}/api/manager-chat/sessions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile: 'missing-profile' }) })).status, 429, 'process routes keep their own bucket');
    });
  } finally {
    setChatSessionStoreOptions({ stateDir: undefined });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

// A chat's mode is set by a person through this route, recorded in the chat,
// and never past the project ceiling, even by the owner.
test('a chat permission mode change is recorded in the chat and capped by the project ceiling', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-chat-mode-'));
  const previousSettings = process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(stateDir, 'settings.json');
  writeFileSync(process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH, JSON.stringify({ permissionMode: 'ask', projectPermissions: { 'chat-mode': { ceiling: 'auto' } } }));
  const profile = 'chat-mode';
  setChatSessionStoreOptions({ stateDir });
  setSessionLogOptions({ stateDir });
  try {
    const session = await createSession(
      { profile, profileInfo: { repo_id: 'repo', local_path: stateDir, worktree_base: join(stateDir, 'worktrees') }, backend: 'codex', worktree: false }
    );
    await withFixtureServer(async base => {
      const update = (permissionMode: unknown) => fetch(`${base}/api/manager-chat/sessions/update`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profile, sessionId: session.id, permissionMode })
      });
      const above = await update('full-access');
      assert.equal(above.status, 403);
      assert.equal((await above.json() as { error: string }).error, 'above_ceiling');
      assert.equal((await update('yolo')).status, 400);
      const raised = await update('auto');
      assert.equal(raised.status, 200);
      assert.equal((await raised.json() as { permissionMode: string }).permissionMode, 'auto');
      const events = readLog(profile, { stateDir, sessionId: session.id }).filter(event => event.type === 'permission/mode');
      assert.deepEqual(events.map(event => event.type === 'permission/mode' && [event.mode, event.effective, event.actor]), [['auto', 'auto', 'owner']]);
    });
  } finally {
    if (previousSettings === undefined) delete process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
    else process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = previousSettings;
    setChatSessionStoreOptions({ stateDir: undefined });
    setSessionLogOptions({ stateDir: undefined });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

function profilePayload(profile: string): ConfigProfileSummary {
  return {
    profile,
    delivery_mode: 'pr',
    merge_policy: 'auto',
    max_fix_attempts_per_mr: 2,
    max_implementation_failures_per_ticket: 8,
    max_review_cycles_per_ticket: 3,
    max_paid_reviews_per_ticket: 3,
    backend_instances: [],
    pm_candidates: [],
    improve_candidates: [],
    review_candidates: [],
    task_routing_rules: [],
    routine_reviewer: null,
    escalatory_reviewers: [],
    context: {
      global: {
        enabled: true,
        soft_limit_tokens: 80_000,
        hard_limit_tokens: 150_000,
        compact_after_tool_calls: 20,
        fresh_context_on_review: true,
        fresh_context_on_fix: true,
        include_full_git_history: false,
        include_full_worker_transcript_in_review: false,
        recent_history_tokens: 20_000
      },
      profile_override: null,
      effective_by_backend: []
    },
    notifications: {
      configured: false,
      transport: null,
      manager_wake_autonomy: 'off',
      env_file: null,
      env_file_prod: null
    },
    prompt_policies: {
      schema_version: 1,
      profile,
      revision: 0,
      policies: [],
      rollback_revisions: []
    },
  };
}

async function withTestServer(
  runProfile: (profile: string) => Promise<ConfigProfileSummary>,
  testFn: (url: string) => Promise<void>,
  runDoctor?: (profile: string) => Promise<DoctorSnapshot>,
  coordinatorPort?: number,
  runProfileList?: () => Promise<ProfileSummary[]>
) {
  resetCachedCoordinatorIdentity();
  const tmpIdentityDir = mkdtempSync(join(tmpdir(), 'gah-test-identity-'));
  const savedIdentityPath = process.env.PARASAUR_COORDINATOR_IDENTITY_PATH;
  process.env.PARASAUR_COORDINATOR_IDENTITY_PATH = join(tmpIdentityDir, 'coordinator-identity.json');
  resetCachedCoordinatorIdentity();
  const app = createServer({
    runConfigShowProfile: runProfile,
    ...(runDoctor ? { runDoctor } : {}),
    ...(coordinatorPort !== undefined ? { coordinatorPort } : {}),
    ...(runProfileList ? { runProfileList } : {})
  });
  const server = http.createServer(app);

  await new Promise<void>((resolve) => {
    server.listen(0, resolve);
  });

  const { port } = server.address() as AddressInfo;

  try {
    await testFn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    if (savedIdentityPath !== undefined) {
      process.env.PARASAUR_COORDINATOR_IDENTITY_PATH = savedIdentityPath;
    } else {
      delete process.env.PARASAUR_COORDINATOR_IDENTITY_PATH;
    }
    resetCachedCoordinatorIdentity();
  }
}

test('GET /api/config/effective returns profile JSON on success', async () => {
  let calledProfile = '';

  await withTestServer(async (profile) => {
    calledProfile = profile;
    return profilePayload(profile);
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/config/effective?profile=repo`);
    const body = (await response.json()) as SettingsConfigProfileSummary;

    assert.equal(response.status, 200);
    assert.equal(body.profile, 'repo');
    assert.equal(calledProfile, 'repo');
  });
});

// Review of #1383: node-capacity values go straight into argv; type mistakes
// must fail as a 400 at the API boundary instead of a 502 from the CLI.
test('POST /api/config rejects non-integer node capacity values with 400', async () => {
  await withTestServer(async (profile) => profilePayload(profile), async (baseUrl) => {
    for (const [field, value] of [
      ['worker_memory_mib', null],
      ['worker_memory_mib', '4096'],
      ['memory_floor_mib', 512.5],
    ] as const) {
      const response = await fetch(`${baseUrl}/api/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ [field]: value }),
      });
      assert.equal(response.status, 400, `${field}: ${String(value)}`);
      const body = (await response.json()) as { message: string };
      assert.match(body.message, new RegExp(`${field} must be an integer`));
    }
  });
});

test('GET /api/config/effective omits environment values while preserving configured status', async () => {
  const canary = 'TDAI_GATEWAY_API_KEY=PARASAUR_TEST_CANARY_1014_DO_NOT_SERIALIZE';

  await withTestServer(async (profile) => {
    const payload = profilePayload(profile);
    payload.notifications.env_file = canary;
    payload.notifications.env_file_prod = `${canary}_PROD`;
    return payload;
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/config/effective?profile=repo`);
    const serialized = await response.text();
    const body = JSON.parse(serialized) as SettingsConfigProfileSummary;

    assert.equal(response.status, 200);
    assert.equal(serialized.includes(canary), false);
    assert.deepEqual(body.notifications, {
      configured: false,
      transport: null,
      manager_wake_autonomy: 'off',
      env_file_configured: true,
      env_file_prod_configured: true
    });
  });
});

test('GET /api/doctor returns structured failed checks as data', async () => {
  let calledProfile = '';
  const snapshot: DoctorSnapshot = {
    schema_version: 1,
    generated_at: '2026-07-21T00:00:00Z',
    overall_status: 'fail',
    checks: [{ profile: 'repo', name: 'backend executable', status: 'fail', detail: 'codex missing' }]
  };

  await withTestServer(
    async (profile) => profilePayload(profile),
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/doctor?profile=repo`);
      const body = (await response.json()) as DoctorSnapshot;
      assert.equal(response.status, 200);
      assert.equal(body.overall_status, 'fail');
      assert.equal(body.checks[0]?.detail, 'codex missing');
      assert.equal(calledProfile, 'repo');
    },
    async (profile) => {
      calledProfile = profile;
      return snapshot;
    }
  );
});

test('GET /api/config/effective falls back to default profile when profile query is missing', async () => {
  let calledProfile = '';
  // Earlier tests list fixture profiles, and the default follows the list.
  chooseDefaultProfile(['gah']);

  await withTestServer(
    async (profile) => {
      calledProfile = profile;
      return profilePayload(profile);
    },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/config/effective`);
      const body = (await response.json()) as SettingsConfigProfileSummary;

      assert.equal(response.status, 200);
      assert.equal(body.profile, 'gah');
      assert.equal(calledProfile, 'gah');
    }
  );
});

test('GET /api/config/effective returns 502 on lookup failures', async () => {
  await withTestServer(
    async () => {
      throw new Error('unknown profile');
    },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/config/effective?profile=missing`);
      const body = (await response.json()) as {
        error?: string;
        message?: string;
      };

      assert.equal(response.status, 502);
      assert.equal(body.error, 'Failed to load effective config');
      assert.equal(body.message, 'unknown profile');
    }
  );
});

test('GET /api/info advertises the configured coordinator port', async () => {
  await withTestServer(
    async (profile) => profilePayload(profile),
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/info`);
      const body = (await response.json()) as {
        identity?: {
          advertised_url?: string;
        };
      };

      assert.equal(response.status, 200);
      assert.equal(body.identity?.advertised_url, 'http://localhost:9123');
    },
    undefined,
    9123
  );
});

test('an explicit web root serves the shared control surface and keeps unknown API routes as JSON 404s', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gah-web-root-'));
  const saved = process.env.PARASAUR_WEB_ROOT;
  writeFileSync(join(root, 'index.html'), '<!doctype html><title>GAH desktop central</title>', 'utf8');
  writeFileSync(join(root, 'app.js'), 'window.GAH = true;', 'utf8');
  process.env.PARASAUR_WEB_ROOT = root;
  try {
    await withTestServer(async profile => profilePayload(profile), async base => {
      assert.match(await (await fetch(base)).text(), /GAH desktop central/);
      assert.equal(await (await fetch(`${base}/app.js`)).text(), 'window.GAH = true;');
      assert.match(await (await fetch(`${base}/chat`, { headers: { Accept: 'text/html' } })).text(), /GAH desktop central/);
      const missing = await fetch(`${base}/api/not-real`);
      assert.equal(missing.status, 404);
      assert.equal((await missing.json() as { error: string }).error, 'Not Found');
    });
  } finally {
    if (saved === undefined) delete process.env.PARASAUR_WEB_ROOT; else process.env.PARASAUR_WEB_ROOT = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test('project routes expose only curated profiles', async () => {
  const savedCatalogPath = process.env.PARASAUR_PROJECT_CATALOG_PATH;
  process.env.PARASAUR_PROJECT_CATALOG_PATH = join(mkdtempSync(join(tmpdir(), 'gah-project-routes-')), 'projects.json');
  const profiles: ProfileSummary[] = [{
    name: 'repo',
    display_name: 'Repo',
    provider: 'github',
    repo: 'owner/repo',
    repo_id: 'repo',
    local_path: '/repos/repo',
    worktree_base: '/worktrees',
    web_url: 'https://github.com/owner/repo',
    max_parallel_workers: null,
    max_open_managed_mrs: 1,
    manager_wake_autonomy: null,
    validation_timeout_seconds: 300
  }];

  try {
    await withTestServer(
      async (profile) => profilePayload(profile),
      async (baseUrl) => {
        assert.deepEqual(await (await fetch(`${baseUrl}/api/projects`)).json(), []);

        const addResponse = await fetch(`${baseUrl}/api/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: 'repo' })
        });
        assert.equal(addResponse.status, 201);
        assert.equal(((await addResponse.json()) as ProfileSummary).name, 'repo');
        assert.deepEqual(
          ((await (await fetch(`${baseUrl}/api/projects`)).json()) as ProfileSummary[]).map((profile) => profile.name),
          ['repo']
        );

        const invalidImport = await fetch(`${baseUrl}/api/projects/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gitUrl: 'file:///tmp/repo' })
        });
        assert.equal(invalidImport.status, 400);
      },
      undefined,
      undefined,
      async () => profiles
    );
  } finally {
    if (savedCatalogPath === undefined) delete process.env.PARASAUR_PROJECT_CATALOG_PATH;
    else process.env.PARASAUR_PROJECT_CATALOG_PATH = savedCatalogPath;
  }
});


test('skill bank API stores versions, resolves newest, and refuses deletion of a bound skill', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-api-'));
  const savedBank = process.env.PARASAUR_SKILL_BANK_PATH;
  process.env.PARASAUR_SKILL_BANK_PATH = join(dir, 'skills.json');
  try {
    initializeSkillBank();
    await withTestServer(async () => profilePayload('alpha'), async (baseUrl) => {
      const initial = (await (await fetch(`${baseUrl}/api/skills`)).json()) as { skills: Array<{ id: string }> };
      assert.deepEqual(initial.skills.map((skill) => skill.id), ['gah-manager']);

      const create = await fetch(`${baseUrl}/api/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'alpha', version: '1.0.0', displayName: 'Alpha', description: 'd', content: 'v1', backends: ['hermes'] })
      });
      assert.equal(create.status, 201);
      const created = (await create.json()) as { createdAt: number };
      const update = await fetch(`${baseUrl}/api/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'alpha', version: '1.0.0', displayName: 'Alpha edited', description: 'edited', content: 'v1-edited', backends: ['hermes'] })
      });
      assert.equal(update.status, 200);
      assert.equal(((await update.json()) as { createdAt: number }).createdAt, created.createdAt);
      await fetch(`${baseUrl}/api/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'alpha', version: '2.0.0', displayName: 'Alpha', description: 'd', content: 'v2', backends: ['hermes'] })
      });

      // Unversioned GET resolves to the newest; versioned to the named one.
      const newest = (await (await fetch(`${baseUrl}/api/skills/alpha`)).json()) as { version: string };
      assert.equal(newest.version, '2.0.0');
      const v1 = (await (await fetch(`${baseUrl}/api/skills/alpha?version=1.0.0`)).json()) as { content: string };
      assert.equal(v1.content, 'v1-edited');
      assert.equal((await fetch(`${baseUrl}/api/skills/nope`)).status, 404);

      const inherited = (await (await fetch(`${baseUrl}/api/skills/bindings?profile=alpha&backend=hermes`)).json()) as {
        source: string;
        selectedIds: string[];
      };
      assert.equal(inherited.source, 'canonical');
      assert.deepEqual(inherited.selectedIds, ['gah-manager']);

      // #1730: the dispatch-facing resolve endpoint defaults to the worker
      // role, so the seeded manager skill is not delivered to a worker job,
      // while an explicit manager role still resolves it.
      const workerResolve = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes`)).json()) as {
        skills: Array<{ id: string }>;
      };
      assert.deepEqual(workerResolve.skills, []);
      const managerResolve = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes&role=manager`)).json()) as {
        skills: Array<{ id: string }>;
      };
      assert.deepEqual(managerResolve.skills.map(({ id }) => id), ['gah-manager']);
      assert.equal((await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes&role=bogus`)).status, 400);

      // #1730: a profile override that still lists the manager skill (the
      // chat UI saves the inherited set plus a toggle there) must not reach a
      // worker resolution either.
      const withManager = await fetch(`${baseUrl}/api/skills/bindings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: 'alpha', backend: 'hermes', skillIds: ['gah-manager', 'alpha'] })
      });
      assert.equal(withManager.status, 200);
      const workerWithManager = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes`)).json()) as {
        skills: Array<{ id: string }>;
      };
      assert.deepEqual(workerWithManager.skills.map(({ id }) => id), ['alpha']);
      const managerWithManager = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes&role=manager`)).json()) as {
        skills: Array<{ id: string }>;
      };
      assert.deepEqual(managerWithManager.skills.map(({ id }) => id), ['alpha', 'gah-manager']);

      const override = await fetch(`${baseUrl}/api/skills/bindings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: 'alpha', backend: 'hermes', skillIds: ['alpha'] })
      });
      assert.equal(override.status, 200);
      const resolved = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes`)).json()) as {
        source: string;
        skills: Array<{ id: string; version: string; content: string }>;
      };
      assert.equal(resolved.source, 'profile');
      assert.deepEqual(resolved.skills.map(({ id, version }) => `${id}@${version}`), ['alpha@2.0.0']);
      assert.equal(resolved.skills[0]?.content, 'v2');
      const pinned = await fetch(`${baseUrl}/api/skills/bindings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: 'alpha', backend: 'hermes', bindings: [{ id: 'alpha', version: '1.0.0' }] })
      });
      assert.equal(pinned.status, 200);
      const exact = await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes`)).json() as { skills: Array<{ version: string; content: string }> };
      assert.equal(exact.skills[0].version, '1.0.0');
      assert.equal(exact.skills[0].content, 'v1-edited');
      const invalidPin = await fetch(`${baseUrl}/api/skills/bindings`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: 'alpha', backend: 'hermes', bindings: [{ id: 'alpha', version: 3 }] })
      });
      assert.equal(invalidPin.status, 400);


      const chatOverride = await fetch(`${baseUrl}/api/skills/bindings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: 'alpha', backend: 'hermes', sessionId: 'chat-a', skillIds: [] })
      });
      assert.equal(chatOverride.status, 200);
      assert.equal(((await chatOverride.json()) as { source: string }).source, 'session');
      const sibling = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes&sessionId=chat-b`)).json()) as {
        source: string;
        skills: Array<{ id: string }>;
      };
      assert.equal(sibling.source, 'profile');
      assert.deepEqual(sibling.skills.map(({ id }) => id), ['alpha']);

      const useProject = await fetch(`${baseUrl}/api/skills/bindings?profile=alpha&backend=hermes&sessionId=chat-a`, { method: 'DELETE' });
      assert.equal(useProject.status, 200);
      assert.equal(((await useProject.json()) as { source: string }).source, 'profile');

      const inherit = await fetch(`${baseUrl}/api/skills/bindings?profile=alpha&backend=hermes`, { method: 'DELETE' });
      assert.equal(inherit.status, 200);
      assert.deepEqual(((await inherit.json()) as { selectedIds: string[] }).selectedIds, ['gah-manager']);

      // AC7: deleting a skill that is bound is refused, naming the bindings.
      const { addBinding } = await import('./skillBank.js');
      addBinding('alpha', 'hermes:gah');
      const refused = await fetch(`${baseUrl}/api/skills/alpha`, { method: 'DELETE' });
      assert.equal(refused.status, 409);
      const refusedBody = (await refused.json()) as { message: string };
      assert.match(refusedBody.message, /still bound to hermes:gah/);
    });
  } finally {
    if (savedBank === undefined) delete process.env.PARASAUR_SKILL_BANK_PATH;
    else process.env.PARASAUR_SKILL_BANK_PATH = savedBank;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill bank initialization fails on a malformed bank but allows missing bank and seed files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-startup-'));
  const bankPath = join(dir, 'skills.json');
  const savedBank = process.env.PARASAUR_SKILL_BANK_PATH;
  const savedDocs = process.env.PARASAUR_SKILL_DOCS_PATH;
  process.env.PARASAUR_SKILL_BANK_PATH = bankPath;
  process.env.PARASAUR_SKILL_DOCS_PATH = join(dir, 'missing-gah-manager-skill.md');
  writeFileSync(bankPath, JSON.stringify({ skills: [{ id: 'alpha' }], bindings: {} }), 'utf8');

  try {
    assert.throws(
      () => initializeSkillBank(),
      (error: unknown) => error instanceof Error
        && error.message.includes(`Invalid skill bank at ${bankPath}`)
        && error.message.includes('skills[0].version')
    );

    process.env.PARASAUR_SKILL_BANK_PATH = join(dir, 'missing-skills.json');
    assert.doesNotThrow(() => initializeSkillBank());
  } finally {
    if (savedBank === undefined) delete process.env.PARASAUR_SKILL_BANK_PATH;
    else process.env.PARASAUR_SKILL_BANK_PATH = savedBank;
    if (savedDocs === undefined) delete process.env.PARASAUR_SKILL_DOCS_PATH;
    else process.env.PARASAUR_SKILL_DOCS_PATH = savedDocs;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill bank initialization logs an unreadable seed document without aborting startup', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-seed-'));
  const savedBank = process.env.PARASAUR_SKILL_BANK_PATH;
  const savedDocs = process.env.PARASAUR_SKILL_DOCS_PATH;
  const savedConsoleError = console.error;
  const errors: unknown[][] = [];
  process.env.PARASAUR_SKILL_BANK_PATH = join(dir, 'missing-skills.json');
  process.env.PARASAUR_SKILL_DOCS_PATH = dir;
  console.error = (...args: unknown[]) => errors.push(args);

  try {
    assert.doesNotThrow(() => initializeSkillBank());
    assert.equal(errors[0]?.[0], 'Failed to seed skill bank from docs:');
    assert.match(String(errors[0]?.[1]), /EISDIR|directory/i);
  } finally {
    console.error = savedConsoleError;
    if (savedBank === undefined) delete process.env.PARASAUR_SKILL_BANK_PATH;
    else process.env.PARASAUR_SKILL_BANK_PATH = savedBank;
    if (savedDocs === undefined) delete process.env.PARASAUR_SKILL_DOCS_PATH;
    else process.env.PARASAUR_SKILL_DOCS_PATH = savedDocs;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('server startup from apps/server seeds the repo manager skill content intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-default-seed-'));
  const bankPath = join(dir, 'skills.json');
  const savedBank = process.env.PARASAUR_SKILL_BANK_PATH;
  const savedDocs = process.env.PARASAUR_SKILL_DOCS_PATH;
  const savedCwd = process.cwd();
  process.env.PARASAUR_SKILL_BANK_PATH = bankPath;
  delete process.env.PARASAUR_SKILL_DOCS_PATH;

  try {
    process.chdir(fileURLToPath(new URL('..', import.meta.url)));
    initializeSkillBank();
    const bank = JSON.parse(readFileSync(bankPath, 'utf8')) as { skills: Array<{ id: string; content: string }> };
    const expected = readFileSync(
      fileURLToPath(new URL('../../../docs/gah-manager-skill.md', import.meta.url)),
      'utf8'
    );
    assert.equal(bank.skills.find((skill) => skill.id === 'gah-manager')?.content, expected);
  } finally {
    process.chdir(savedCwd);
    if (savedBank === undefined) delete process.env.PARASAUR_SKILL_BANK_PATH;
    else process.env.PARASAUR_SKILL_BANK_PATH = savedBank;
    if (savedDocs === undefined) delete process.env.PARASAUR_SKILL_DOCS_PATH;
    else process.env.PARASAUR_SKILL_DOCS_PATH = savedDocs;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('skill bank and git-commit mutation routes reject unauthenticated non-loopback requests like /api/projects', async () => {
  const { isLocalAddress } = await import('./authMiddleware.js');
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-api-'));
  const savedBank = process.env.PARASAUR_SKILL_BANK_PATH;
  process.env.PARASAUR_SKILL_BANK_PATH = join(dir, 'skills.json');
  const os = await import('node:os');
  const app = createServer({});
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '0.0.0.0', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const nonLoopbackIp = Object.values(os.networkInterfaces())
    .flatMap((list) => list ?? [])
    .find((addr) => addr?.family === 'IPv4' && !isLocalAddress(addr.address))
    ?.address;
  try {
    if (!nonLoopbackIp) return;
    const baseUrl = `http://${nonLoopbackIp}:${port}`;
    // No TLS, no token -> 403 Forbidden, exactly like /api/projects.
    for (const path of ['/api/skills', '/api/projects', '/api/admin/update', '/api/git/commit']) {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'x', version: '1.0.0', content: 'c' })
      });
      assert.equal(res.status, 403, `${path} must be gated by authMiddleware`);
    }
  } finally {
    if (savedBank === undefined) delete process.env.PARASAUR_SKILL_BANK_PATH;
    else process.env.PARASAUR_SKILL_BANK_PATH = savedBank;
    rmSync(dir, { recursive: true, force: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function withAdminUpdateEnv(value: string | undefined, fn: () => Promise<void>): Promise<void> {
  const saved = process.env.PARASAUR_ENABLE_ADMIN_UPDATE;
  if (value === undefined) delete process.env.PARASAUR_ENABLE_ADMIN_UPDATE;
  else process.env.PARASAUR_ENABLE_ADMIN_UPDATE = value;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env.PARASAUR_ENABLE_ADMIN_UPDATE;
    else process.env.PARASAUR_ENABLE_ADMIN_UPDATE = saved;
  }
}

test('/api/admin/update is 404 (not just unimplemented) without PARASAUR_ENABLE_ADMIN_UPDATE=1', async () => {
  await withAdminUpdateEnv(undefined, async () => {
    await withTestServer(
      async (profile) => profilePayload(profile),
      async (baseUrl) => {
        const getRes = await fetch(`${baseUrl}/api/admin/update`);
        assert.equal(getRes.status, 404);
        const postRes = await fetch(`${baseUrl}/api/admin/update`, { method: 'POST' });
        assert.equal(postRes.status, 404);
        const statusRes = await fetch(`${baseUrl}/api/admin/update/status`);
        assert.equal(statusRes.status, 404);
      }
    );
  });
});

test('a dashboard release request freezes the selected manifest and refuses a moved feed before launch', async () => {
  await withAdminUpdateEnv('1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gah-release-feed-'));
    const previous = process.env.PARASAUR_RELEASE_MANIFEST;
    const path = join(dir, 'manifest.json');
    process.env.PARASAUR_RELEASE_MANIFEST = path;
    const expected = 'a'.repeat(40);
    const platform = process.platform === 'darwin' ? 'macos' : process.arch === 'arm64' ? 'linux-aarch64' : 'linux-x86_64';
    const assets = [
      { name: 'bundle.tgz', kind: 'server-bundle' },
      { name: 'gah-' + platform, kind: 'cli' },
      { name: 'gah-mcp-server-' + platform, kind: 'mcp-server' }
    ].map(asset => ({ ...asset, sha256: 'b'.repeat(64) }));
    const publish = (commit: string) => writeFileSync(path, JSON.stringify({ schema: 1, channel: 'edge', version: '0.3.0', commit, assets }));
    const snapshots: string[] = [];
    const app = createServer({ startAdminUpdate: options => {
      snapshots.push(options?.selectedManifest ?? '');
      return {started:true,state:{status:'running',mode:'release',startedAt:null,finishedAt:null,exitCode:null,pid:1,output:''}};
    }});
    const server = http.createServer(app);
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const {port} = server.address() as AddressInfo;
    const start = () => fetch(`http://127.0.0.1:${port}/api/admin/update`, {method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify({mode:'release',expected_commit:expected})});
    try {
      publish(expected);
      assert.equal((await start()).status, 202);
      assert.equal(JSON.parse(snapshots[0]).assets[0].url, join(dir, 'bundle.tgz'));
      publish('c'.repeat(40));
      assert.equal((await start()).status, 412);
      assert.equal(snapshots.length, 1);
      assert.equal(JSON.parse(snapshots[0]).commit, expected);
    } finally {
      await new Promise<void>(done => server.close(() => done()));
      if (previous === undefined) delete process.env.PARASAUR_RELEASE_MANIFEST;
      else process.env.PARASAUR_RELEASE_MANIFEST = previous;
      rmSync(dir, {recursive:true,force:true});
    }
  });
});

test('GET /api/admin/update returns the injected pending-commits check when enabled', async () => {
  await withAdminUpdateEnv('1', async () => {
    const pending = {
      current: { hash: 'aaa', short: 'aaa', subject: 'current' },
      latest: { hash: 'bbb', short: 'bbb', subject: 'latest' },
      commitsBehind: 2,
      upToDate: false
    };
    const app = createServer({ getPendingCommits: () => pending });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/admin/update`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), pending);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('POST /api/admin/update launches the update via the injected helper and returns 202', async () => {
  await withAdminUpdateEnv('1', async () => {
    const runningState = {
      status: 'running' as const,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: null,
      exitCode: null,
      pid: 1234,
      output: ''
    };
    let startCalled = false;
    const app = createServer({
      startAdminUpdate: () => {
        startCalled = true;
        return { started: true, state: runningState };
      }
    });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/admin/update`, { method: 'POST' });
      assert.equal(res.status, 202);
      assert.equal(startCalled, true);
      assert.deepEqual(await res.json(), runningState);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('POST /api/admin/update returns 409 when an update is already running', async () => {
  await withAdminUpdateEnv('1', async () => {
    const runningState = {
      status: 'running' as const,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: null,
      exitCode: null,
      pid: 1234,
      output: ''
    };
    const app = createServer({ startAdminUpdate: () => ({ started: false, state: runningState }) });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/admin/update`, { method: 'POST' });
      assert.equal(res.status, 409);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test('GET /api/admin/update/status returns reconnect-safe state via the injected reader', async () => {
  await withAdminUpdateEnv('1', async () => {
    const inferredState = {
      status: 'inferred_restart' as const,
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:05:00.000Z',
      exitCode: null,
      pid: 1234,
      output: 'build output...'
    };
    const app = createServer({ readAdminUpdateState: () => inferredState });
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/admin/update/status`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), inferredState);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/** Session-scoped git requests never inherit the shared profile checkout. */
test('git routes reject stale sessions and expose worktree-less sessions as read-only', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'gah-git-commit-route-'));
  const checkout = join(root, 'checkout');
  execFileSync('mkdir', ['-p', checkout]);
  execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: checkout });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: checkout });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: checkout });
  writeFileSync(join(checkout, 'README.md'), '# repo\n');
  execFileSync('git', ['add', '.'], { cwd: checkout });
  execFileSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: checkout });

  const profile = 'git-commit-route';
  const profileListPath = join(root, 'profile-list.json');
  const worktreeBase = join(root, 'worktrees');
  writeFileSync(profileListPath, JSON.stringify([{
    name: profile,
    display_name: 'Git Commit Route',
    provider: 'github',
    repo: 'owner/repo',
    repo_id: 'repo',
    local_path: checkout,
    worktree_base: worktreeBase,
    web_url: 'https://github.com/owner/repo',
    max_parallel_workers: null,
    max_open_managed_mrs: 1,
    manager_wake_autonomy: null,
    validation_timeout_seconds: 300
  }]));

  const savedEnv = { ...process.env };
  process.env.PARASAUR_BINARY = join(gitFixtures, 'gah', 'gah');
  process.env.PARASAUR_FIXTURE_PROFILE_LIST = profileListPath;
  process.env.PARASAUR_CHAT_STATE_DIR = join(root, 'chat');
  process.env.PARASAUR_GATEWAY_SETTINGS_PATH = join(root, 'gateway.json');
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(root, 'manager-chat.json');
  process.env.PARASAUR_COORDINATOR_IDENTITY_PATH = join(root, 'coordinator-identity.json');
  resetCachedCoordinatorIdentity();

  const profileInfo = {
    repo_id: 'repo',
    local_path: checkout,
    worktree_base: worktreeBase
  };

  const app = createServer({});
  const identity = JSON.parse(readFileSync(process.env.PARASAUR_COORDINATOR_IDENTITY_PATH, 'utf8')) as { node_id: string; display_name: string };
  const server = http.createServer(app);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    writeFileSync(join(checkout, 'suggestion.txt'), 'selected change\n');
    const suggestionResponse = await fetch(`${baseUrl}/api/git/suggest?profile=${profile}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'commit_message', files: ['suggestion.txt'] })
    });
    assert.equal(suggestionResponse.status, 200);
    assert.deepEqual(await suggestionResponse.json(), {
      kind: 'commit_message', text: '', generated: false, backend: 'hermes', backendInstance: null,
      requestedModel: null, effectiveModel: null, actualModel: null, fallbackReason: 'missing_model'
    });

    const commit = (sessionId: string) => fetch(`${baseUrl}/api/git/commit?profile=${profile}&sessionId=${sessionId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `git-commit-test-${sessionId}` },
      body: JSON.stringify({ message: 'should not land' })
    });
    const status = (sessionId: string) => fetch(`${baseUrl}/api/git/status?profile=${profile}&sessionId=${sessionId}`);
    const updatePullRequest = (sessionId: string) => fetch(`${baseUrl}/api/git/pull-request/update?profile=${profile}&sessionId=${sessionId}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': `git-update-test-${sessionId}` },
      body: JSON.stringify({ number: 7, title: 'Should not land', body: '' })
    });

    const unknownResponse = await commit('does-not-exist');
    assert.equal(unknownResponse.status, 404, 'unknown session id must be rejected, not routed to local_path');
    assert.equal((await status('does-not-exist')).status, 404);

    const archived = await createSession(
      { profile, profileInfo, backend: 'codex', worktree: false },
      { stateDir: join(root, 'chat') }
    );
    await archiveSession(profile, archived.id, profileInfo, { stateDir: join(root, 'chat') });
    const archivedResponse = await commit(archived.id);
    assert.equal(archivedResponse.status, 404, 'archived session must be rejected, not routed to local_path');
    assert.equal((await status(archived.id)).status, 404);

    const prSession = await createSession(
      { profile, profileInfo, backend: 'codex', prNumber: 7, worktree: false },
      { stateDir: join(root, 'chat') }
    );
    assert.equal(prSession.worktreePath, null, 'PR chat is worktree-less by design');
    const prResponse = await commit(prSession.id);
    assert.equal(prResponse.status, 403, 'worktree-less read-only PR session must be rejected, not routed to local_path');
    const prUpdateResponse = await updatePullRequest(prSession.id);
    assert.equal(prUpdateResponse.status, 403, 'worktree-less read-only PR session must not mutate its provider request');
    const prStatusResponse = await status(prSession.id);
    assert.equal(prStatusResponse.status, 200);
    assert.deepEqual(await prStatusResponse.json(), {
      branch: prSession.branch,
      changes: [],
      cwd: null,
      readOnly: true,
      ownerNodeId: identity.node_id,
      ownerNodeName: identity.display_name
    });

    // Confirm none of the rejected attempts ever touched local_path.
    const log = execFileSync('git', ['log', '--oneline'], { cwd: checkout }).toString();
    assert.equal(log.trim().split('\n').length, 1, 'only the initial commit exists in the shared checkout');
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    process.env = savedEnv;
    resetCachedCoordinatorIdentity();
    rmSync(root, { recursive: true, force: true });
  }
});
// PR #1759 re-check: after the policy was lost, a single-field save must not
// lift the hold; only an explicit review does, and it resets stored chat
// modes above supervised so they cannot escape a ceiling that was lost.
test('only an explicit review lifts an unavailable policy, and it resets elevated chat modes', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'gah-policy-review-'));
  const previousSettings = process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(stateDir, 'settings.json');
  writeFileSync(process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH, '{"permissionMode":"full-access","projectPermissions":{"p":');
  setChatSessionStoreOptions({ stateDir });
  const errors = console.error;
  console.error = () => {};
  try {
    const session = await createSession({ profile: 'p', profileInfo: { repo_id: 'repo', local_path: stateDir, worktree_base: join(stateDir, 'worktrees') }, backend: 'codex', worktree: false });
    updateSession('p', session.id, { permissionMode: 'full-access' });
      await withFixtureServer(async base => {
        const settings = async () => (await fetch(`${base}/api/manager-chat/settings`)).json() as Promise<{ policyUnavailable?: boolean; policyRevision: number }>;
        const post = (body: unknown) => fetch(`${base}/api/manager-chat/settings`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        assert.equal((await settings()).policyUnavailable, true);
        assert.equal((await post({ permissionMode: 'supervised', policyRevision: (await settings()).policyRevision })).status, 200);
        assert.equal((await settings()).policyUnavailable, true, 'one field saved is not a review');
        assert.equal((await post({ confirmPolicyReviewed: true, policyRevision: (await settings()).policyRevision })).status, 200);
        assert.equal((await settings()).policyUnavailable, undefined);
        assert.equal(getSession('p', session.id)?.permissionMode, undefined, 'a stored full access chat now inherits');
      });
  } finally {
    console.error = errors;
    if (previousSettings === undefined) delete process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH;
    else process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = previousSettings;
    setChatSessionStoreOptions({ stateDir: undefined });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

/** GET /api/git/diff: mode/scope validation, read-only sessions, no
 * rematerialized worktrees, and 4xx (not 502) for client errors. */
test('GET /api/git/diff validates mode and scope and serves both diff modes', { timeout: 30_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'gah-git-diff-route-'));
  const checkout = join(root, 'checkout');
  execFileSync('mkdir', ['-p', checkout]);
  execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: checkout });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: checkout });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: checkout });
  writeFileSync(join(checkout, 'README.md'), '# repo\n');
  execFileSync('git', ['add', '.'], { cwd: checkout });
  execFileSync('git', ['commit', '--quiet', '-m', 'init'], { cwd: checkout });
  const origin = join(root, 'origin.git');
  execFileSync('git', ['init', '--quiet', '--bare', '--initial-branch=main', origin]);
  execFileSync('git', ['-C', checkout, 'remote', 'add', 'origin', origin]);
  execFileSync('git', ['-C', checkout, 'push', '-q', '-u', 'origin', 'main']);
  execFileSync('git', ['-C', checkout, 'switch', '-q', '-c', 'feat/diff']);
  writeFileSync(join(checkout, 'committed.txt'), 'in branch\n');
  execFileSync('git', ['-C', checkout, 'add', 'committed.txt']);
  execFileSync('git', ['-C', checkout, 'commit', '--quiet', '-m', 'branch change']);
  writeFileSync(join(checkout, 'dirty.txt'), 'uncommitted\n');

  const profile = 'git-diff-route';
  const profileListPath = join(root, 'profile-list.json');
  const worktreeBase = join(root, 'worktrees');
  writeFileSync(profileListPath, JSON.stringify([{
    name: profile,
    display_name: 'Git Diff Route',
    provider: 'github',
    repo: 'owner/repo',
    repo_id: 'repo',
    local_path: checkout,
    worktree_base: worktreeBase,
    web_url: 'https://github.com/owner/repo',
    max_parallel_workers: null,
    max_open_managed_mrs: 1,
    manager_wake_autonomy: null,
    validation_timeout_seconds: 300
  }]));

  const savedEnv = { ...process.env };
  process.env.PARASAUR_BINARY = join(gitFixtures, 'gah', 'gah');
  process.env.PARASAUR_FIXTURE_PROFILE_LIST = profileListPath;
  process.env.PARASAUR_CHAT_STATE_DIR = join(root, 'chat');
  process.env.PARASAUR_GATEWAY_SETTINGS_PATH = join(root, 'gateway.json');
  process.env.PARASAUR_MANAGER_CHAT_SETTINGS_PATH = join(root, 'manager-chat.json');
  process.env.PARASAUR_COORDINATOR_IDENTITY_PATH = join(root, 'coordinator-identity.json');
  resetCachedCoordinatorIdentity();

  const profileInfo = { repo_id: 'repo', local_path: checkout, worktree_base: worktreeBase };
  const app = createServer({});
  const server = http.createServer(app);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const diff = (query: string) => fetch(`${baseUrl}/api/git/diff?profile=${profile}${query}`);

    // Unknown mode is a 400.
    assert.equal((await diff('&mode=all')).status, 400);
    assert.equal((await diff('')).status, 400, 'missing mode is a 400');

    // Empty or repeated session ids must not fall through to the profile checkout.
    assert.equal((await diff('&mode=worktree&sessionId=')).status, 400);
    const repeated = await fetch(`${baseUrl}/api/git/diff?profile=${profile}&mode=worktree&sessionId=a&sessionId=b`);
    assert.equal(repeated.status, 400, 'repeated session id is rejected, not routed to local_path');

    // Unknown session: 404, and the shared checkout is untouched.
    assert.equal((await diff('&mode=worktree&sessionId=nope')).status, 404);
    const log = execFileSync('git', ['log', '--oneline'], { cwd: checkout }).toString();
    assert.equal(log.trim().split('\n').length, 2, 'no commit was created in the shared checkout');
    assert.equal(execFileSync('git', ['-C', checkout, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }).split('\n').filter((line) => line.startsWith('worktree ')).length, 1, 'no worktree was materialized');

    // Worktree mode: uncommitted changes of the profile checkout.
    const worktree = await diff('&mode=worktree');
    assert.equal(worktree.status, 200);
    const worktreeBody = await worktree.json() as { mode: string; branch: string; patch: string; truncated: boolean; hiddenFiles?: string[] };
    assert.equal(worktreeBody.mode, 'worktree');
    assert.equal(worktreeBody.branch, 'feat/diff');
    assert.match(worktreeBody.patch, /dirty\.txt/);
    assert.equal(worktreeBody.truncated, false);

    // Base mode: committed branch changes against main.
    const base = await diff('&mode=base');
    assert.equal(base.status, 200);
    const baseBody = await base.json() as { mode: string; base: string; patch: string };
    assert.equal(baseBody.mode, 'base');
    assert.equal(baseBody.base, 'main');
    assert.match(baseBody.patch, /committed\.txt/);
    assert.doesNotMatch(baseBody.patch, /dirty\.txt/);

    // w=1 asks git for -w.
    const ws = await diff('&mode=worktree&w=1');
    assert.equal((await ws.json() as { whitespace?: boolean }).whitespace, true);

    // Invalid base is a 400 client error, not a 502.
    assert.equal((await diff('&mode=base&base=--upload-pack%3Dx')).status, 400);
    // Unavailable base is a 400 too -- including names with apostrophes.
    assert.equal((await diff('&mode=base&base=no-such-branch')).status, 400);
    assert.equal((await diff("&mode=base&base=don%27t")).status, 400);

    // A detached HEAD still serves worktree mode, with branch: null.
    execFileSync('git', ['-C', checkout, 'checkout', '--quiet', '--detach', 'HEAD']);
    const detached = await diff('&mode=worktree');
    assert.equal(detached.status, 200);
    assert.equal((await detached.json() as { branch: string | null }).branch, null);
    execFileSync('git', ['-C', checkout, 'switch', '-q', 'feat/diff']);

    // A worktree-less session reports read-only instead of reading the profile checkout.
    const session = await createSession({ profile, profileInfo, backend: 'codex', worktree: false }, { stateDir: join(root, 'chat') });
    const readOnly = await diff(`&mode=worktree&sessionId=${session.id}`);
    assert.equal(readOnly.status, 200);
    assert.deepEqual(await readOnly.json(), {
      mode: 'worktree',
      branch: session.branch,
      base: null,
      patch: '',
      readOnly: true,
      ownerNodeId: JSON.parse(readFileSync(process.env.PARASAUR_COORDINATOR_IDENTITY_PATH, 'utf8')).node_id,
      ownerNodeName: JSON.parse(readFileSync(process.env.PARASAUR_COORDINATOR_IDENTITY_PATH, 'utf8')).display_name
    });
    // The read-only session must not have read the profile checkout's dirty state.
    const prPatch = (await (await diff(`&mode=worktree&sessionId=${session.id}`)).json() as { patch: string }).patch;
    assert.equal(prPatch, '');

    // A session whose worktree was pruned reads as read-only; the read never
    // recreates the worktree.
    const pruned = await createSession({ profile, profileInfo, backend: 'codex' }, { stateDir: join(root, 'chat') });
    assert.ok(pruned.worktreePath);
    execFileSync('git', ['-C', checkout, 'worktree', 'remove', '--force', pruned.worktreePath]);
    const prunedRead = await diff(`&mode=worktree&sessionId=${pruned.id}`);
    assert.equal(prunedRead.status, 200);
    assert.equal((await prunedRead.json() as { readOnly?: boolean }).readOnly, true);
    assert.equal(existsSync(pruned.worktreePath), false, 'the diff read did not recreate the worktree');

    // A chat on another node gets a stable 409; the worker is never asked
    // (its advertised URL is unreachable, so any request would be a 502).
    process.env.PARASAUR_PROJECT_CATALOG_PATH = join(root, 'projects.json');
    const registry = new RegistryService(join(root, 'registry.json'));
    configureChatRouting(registry);
    const central = getCoordinatorIdentity();
    registry.registerNode({ node_id: 'far', display_name: 'far', advertised_url: 'http://127.0.0.1:9', version: central.version, schema_digest: central.schema_digest, transport_mode: 'loopback', secret_ref: 'env:COORDINATOR_TOKEN', profiles: [profile], last_observed_at: new Date().toISOString(), last_observed_state: 'healthy' });
    const project = addRemoteProject('far', JSON.parse(readFileSync(profileListPath, 'utf8'))[0]);
    const remote = await fetch(`${baseUrl}/api/git/diff?profile=${encodeURIComponent(project.chat_profile)}&nodeId=far&mode=worktree`);
    assert.equal(remote.status, 409);
    assert.deepEqual(await remote.json(), { error: 'git_diff_remote_unavailable', message: 'Diff is not available for chats on another node yet.' });
    // The session's own record decides: a local profile whose session moved
    // to the worker is refused even when the request names no node, or
    // names this one.
    const moved = await createSession({ profile, profileInfo, backend: 'codex', worktree: false }, { stateDir: join(root, 'chat') });
    storeSession({ ...moved, nodeId: 'far', worktreePath: checkout }, { stateDir: join(root, 'chat') });
    for (const query of [`&mode=worktree&sessionId=${moved.id}`, `&mode=worktree&sessionId=${moved.id}&nodeId=${encodeURIComponent(central.node_id)}`]) {
      const refused = await diff(query);
      assert.equal(refused.status, 409, query);
      assert.equal((await refused.json() as { error: string }).error, 'git_diff_remote_unavailable');
    }
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
    process.env = savedEnv;
    resetCachedCoordinatorIdentity();
    rmSync(root, { recursive: true, force: true });
  }
});

test('a title-only skill edit preserves the stored audience and the built-in id stays manager-only (#1730)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-skills-audience-'));
  const savedBank = process.env.PARASAUR_SKILL_BANK_PATH;
  process.env.PARASAUR_SKILL_BANK_PATH = join(dir, 'skills.json');
  try {
    initializeSkillBank();
    await withTestServer(async () => profilePayload('alpha'), async (baseUrl) => {
      // A manager-only copy of the manager skill, bound to a profile instance.
      const create = await fetch(`${baseUrl}/api/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'manager-copy', version: '1.0.0', displayName: 'Manager copy',
          content: '# Role: manager only\n\nNever send this to a worker.', audience: 'manager', backends: ['hermes']
        })
      });
      assert.equal(create.status, 201);
      const bind = await fetch(`${baseUrl}/api/skills/bindings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: 'alpha', backend: 'hermes', instance: 'main', skillIds: ['manager-copy'] })
      });
      assert.equal(bind.status, 200);

      const workerBefore = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes&instance=main`)).json()) as {
        skills: Array<{ id: string }>;
      };
      assert.deepEqual(workerBefore.skills, []);

      // The web editor's save payload: a title-only edit with no audience field.
      const edit = await fetch(`${baseUrl}/api/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'manager-copy', version: '1.0.0', displayName: 'Renamed copy',
          content: '# Role: manager only\n\nNever send this to a worker.'
        })
      });
      assert.equal(edit.status, 200);
      const stored = (await (await fetch(`${baseUrl}/api/skills/manager-copy`)).json()) as { audience?: string; displayName: string };
      assert.equal(stored.displayName, 'Renamed copy');
      assert.equal(stored.audience, 'manager', 'an omitted audience on update must keep the stored value');

      // The unchanged binding still excludes the copy for workers…
      const workerAfter = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes&instance=main`)).json()) as {
        skills: Array<{ id: string }>;
      };
      assert.deepEqual(workerAfter.skills, []);
      // …while the manager role still resolves it.
      const manager = (await (await fetch(`${baseUrl}/api/skills/resolve?profile=alpha&backend=hermes&instance=main&role=manager`)).json()) as {
        skills: Array<{ id: string }>;
      };
      assert.deepEqual(manager.skills.map(({ id }) => id), ['manager-copy']);

      // Invalid audiences are rejected; the built-in id is manager-only regardless.
      const invalid = await fetch(`${baseUrl}/api/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'x', version: '1.0.0', content: 'c', audience: 'everyone' })
      });
      assert.equal(invalid.status, 400);
      const builtin = await fetch(`${baseUrl}/api/skills`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'gah-manager', version: '9.9.9', content: 'edited', audience: 'worker' })
      });
      assert.equal(builtin.status, 201); // a new version is a create
      const builtinStored = (await (await fetch(`${baseUrl}/api/skills/gah-manager?version=9.9.9`)).json()) as { audience?: string };
      assert.equal(builtinStored.audience, 'manager', 'the built-in manager skill id stays manager-only');
    });
  } finally {
    if (savedBank === undefined) delete process.env.PARASAUR_SKILL_BANK_PATH;
    else process.env.PARASAUR_SKILL_BANK_PATH = savedBank;
    rmSync(dir, { recursive: true, force: true });
  }
});
