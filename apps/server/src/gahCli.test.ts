import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_DIAGNOSTIC_CHARS, DIAGNOSTIC_TRUNCATION } from './diagnosticTail.js';
import {
  buildConfigSetArgs,
  buildProfileAddArgs,
  buildProfileSetArgs,
  findGahBinary,
  loopSystemctlArgs,
  runDispatchCancellable,
  runDispatchUsageReport,
  runCheckNativePolicy,
  runConfigSet,
  runConfigShow,
  runDoctor,
  runPromptPolicyMutation,
  runQuota,
  startLoop,
  stopLoop,
  runLedgerWork, runLedgerClearAttempts, runHoldSet, runHoldClear,
} from './gahCli.js';

test('native work checks require the explicit CLI flag and affirmative work evidence', async () => {
  const binding = {run_id:'11111111-1111-4111-8111-111111111111',node_id:'worker',context_sha256:'a'.repeat(64),profile:'fixture',repo_id:'fixture',repo:'fixture/repo',work_id:'#1',mode:'fix',backend:'codex',backend_instance:null,model:'fixture-model',branch:null,review_generation:null,dispatch_reason:'initial'};
  const options = { contextDirectory:'/private/context', contextSha256:binding.context_sha256, nodeId:binding.node_id, centralUrl:'https://central.invalid', checkWork:true };
  for (const current of [true,null]) {
    const response = JSON.stringify({binding,policy_current:true,execution_authorized:false,work_current:current});
    const restore = pinFakeGah(`case " $* " in *" --check-work "*) ;; *) exit 91 ;; esac\nprintf '%s\\n' '${response}'`);
    try {
      if (current) assert.deepEqual(await runCheckNativePolicy(options),binding);
      else await assert.rejects(runCheckNativePolicy(options),/mismatched binding/);
    } finally { restore(); }
  }
});

/** Writes a fake `gah` shell script, pins PARASAUR_BINARY to it, and returns a
 * cleanup that restores the previous override. */
function pinFakeGah(body: string): () => void {
  const dir = mkdtempSync(join(tmpdir(), 'gah-fake-bin-'));
  const bin = join(dir, 'gah');
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  const original = process.env.PARASAUR_BINARY;
  process.env.PARASAUR_BINARY = bin;
  return () => {
    if (original === undefined) delete process.env.PARASAUR_BINARY;
    else process.env.PARASAUR_BINARY = original;
    rmSync(dir, { recursive: true, force: true });
  };
}

test('canonical dispatch usage preserves scope arguments and rejects older report schemas', async () => {
  let restore = pinFakeGah(`[ "$1" = report ] && [ "$2" = --usage ] && [ "$3" = --json ] && [ "$5" = 24h ] && [ "$7" = 'fixture profile' ] || exit 9
printf '%s\\n' '{"schema_version":1,"profile":"fixture profile","since":"2026-11-05T12:00:00Z","generated_at":"2026-11-06T12:00:00Z","entries":0,"excluded_preflight_entries":2,"rows":[]}'`);
  try {
    const report = await runDispatchUsageReport({ since: '24h', profile: 'fixture profile' });
    assert.equal(report.profile, 'fixture profile');
    assert.equal(report.excluded_preflight_entries, 2);
    assert.deepEqual(report.rows, []);
  } finally { restore(); }
  restore = pinFakeGah(`printf '%s\\n' '{"rows":[]}'`);
  try { await assert.rejects(runDispatchUsageReport(), /Unsupported dispatch usage report/); }
  finally { restore(); }
});

test('noisy dispatch stderr keeps a diagnostic tail without stopping stdout or changing failure status', async () => {
  const restore = pinFakeGah(`exec "${process.execPath}" -e 'process.stdout.write("still-streaming\\n"); process.stderr.write("old-prefix\\n" + "x".repeat(${MAX_DIAGNOSTIC_CHARS * 10}) + "\\nfinal-cause"); process.exitCode=7;'`);
  try {
    const lines: string[] = [];
    const result = await runDispatchCancellable({ profile: 'fixture', mode: 'fix' }, line => lines.push(line)).promise;
    assert.equal(result.exitCode, 7);
    assert.deepEqual(lines, ['still-streaming']);
    assert.ok(result.stderr.startsWith(DIAGNOSTIC_TRUNCATION));
    assert.ok(result.stderr.endsWith('final-cause'));
    assert.ok(result.stderr.length <= MAX_DIAGNOSTIC_CHARS + DIAGNOSTIC_TRUNCATION.length);
  } finally { restore(); }
});

test('execution controls and per-launch reasoning reach the actual dispatch CLI argv', async () => {
  const restore = pinFakeGah('printf "%s\\n" "$@"');
  const lines: string[] = [];
  try {
    const result = await runDispatchCancellable({ profile: 'repo', mode: 'improve', backend: 'codex', backendInstance: 'work', model: 'gpt-6.1-sol', target: 'ticket.md', manualWorker: true, reasoningEffort: 'high', dryRun: true, retries: 0, allowDraftFail: true, prod: true, allowUnknownRedBaseline: true, escalate: true }, (line) => lines.push(line)).promise;
    assert.equal(result.exitCode, 0);
    assert.ok(lines.includes('--manual-worker'));
    for (const flag of ['--dry-run', '--allow-draft-fail', '--prod', '--allow-unknown-red-baseline', '--escalate']) assert.ok(lines.includes(flag), flag);
    assert.equal(lines[lines.indexOf('--retries') + 1], '0');
    assert.equal(lines[lines.indexOf('--backend-instance') + 1], 'work');
    const effortFlag = lines.indexOf('--reasoning-effort');
    assert.equal(lines[effortFlag + 1], 'high');
  } finally { restore(); }
});

test('read commands reject with the exit code and stderr when gah fails', async () => {
  const restore = pinFakeGah('echo "quota exploded" >&2\nexit 3');
  try {
    await assert.rejects(
      runQuota({ profile: 'fixture' }),
      (error: unknown) => error instanceof Error
        && /exit code 3/.test(error.message)
        && /quota exploded/.test(error.message)
    );
  } finally {
    restore();
  }
});

test('read commands reject with the offending output when gah prints malformed JSON', async () => {
  const restore = pinFakeGah("printf 'not json\\n'");
  try {
    await assert.rejects(
      runDoctor('fixture'),
      (error: unknown) => error instanceof Error
        && /Failed to parse gah doctor output/.test(error.message)
        && /not json/.test(error.message)
    );
  } finally {
    restore();
  }
});

test('doctor treats a valid JSON failure snapshot as a successful transport response', async () => {
  // runDoctor passes acceptStructuredFailure: the CLI exits non-zero when
  // checks fail, but the JSON snapshot must still reach the operator UI.
  const restore = pinFakeGah("printf '{\"overall_status\":\"failed\"}\\n'\nexit 1");
  try {
    const snapshot = await runDoctor('fixture');
    assert.equal((snapshot as { overall_status: string }).overall_status, 'failed');
  } finally {
    restore();
  }
});

test('read commands reject output above 2 MB without parsing it', async () => {
  const restore = pinFakeGah("head -c 2097153 /dev/zero | tr '\\0' x");
  try {
    await assert.rejects(
      runQuota({ profile: 'fixture' }),
      (error: unknown) => error instanceof Error
        && /gah quota output exceeded 2097152 bytes \(observed \d+\)/.test(error.message)
    );
  } finally {
    restore();
  }
});

test('read commands reject with a spawn failure when the pinned binary cannot execute', async () => {
  // A directory passes findGahBinary's X_OK probe but cannot be spawned,
  // exercising the transport-level failure path without any real gah build.
  const dir = mkdtempSync(join(tmpdir(), 'gah-unspawnable-'));
  const original = process.env.PARASAUR_BINARY;
  process.env.PARASAUR_BINARY = dir;
  try {
    await assert.rejects(
      runQuota({ profile: 'fixture' }),
      (error: unknown) => error instanceof Error && /Failed to spawn gah/.test(error.message)
    );
  } finally {
    if (original === undefined) delete process.env.PARASAUR_BINARY;
    else process.env.PARASAUR_BINARY = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('config set args deduplicate clear values and use the CLI config flag', () => {
  assert.deepEqual(
    buildConfigSetArgs({
      current_manager: null,
      clear: ['current_manager', 'current_manager', 'other', 'other'],
      config: '/tmp/gah-config.toml',
    }),
    [
      'config',
      'set',
      '--clear',
      'current_manager',
      '--clear',
      'other',
      '--config-path',
      '/tmp/gah-config.toml',
    ],
  );
});

test('the notification credential reaches gah config set on stdin, never argv (#1454)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-config-set-stdin-'));
  const restore = pinFakeGah(`printf '%s\\n' "$@" > ${dir}/argv; cat > ${dir}/stdin`);
  try {
    await runConfigSet({ notifications_enabled: true, notification_channel: 'telegram', notification_credential: '123:secret' });
    const argv = readFileSync(join(dir, 'argv'), 'utf8');
    assert.deepEqual(argv.trim().split('\n'), ['config', 'set', '--notifications-enabled', 'true', '--notification-channel', 'telegram', '--notification-credential-stdin']);
    assert.equal(readFileSync(join(dir, 'stdin'), 'utf8'), '123:secret');
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('node capacity fields travel through config set arguments', () => {
  assert.deepEqual(buildConfigSetArgs({ worker_cpu_cores: 1, cpu_ceiling_percent: 150 }), [
    'config', 'set', '--worker-cpu-cores', '1', '--cpu-ceiling-percent', '150',
  ]);
  assert.deepEqual(buildConfigSetArgs({ worker_memory_mib: 1536, memory_floor_mib: 768 }), [
    'config', 'set', '--worker-memory-mib', '1536', '--memory-floor-mib', '768',
  ]);
});

test('node capacity fields survive the config API read projection', async () => {
  const restore = pinFakeGah(`printf '%s\\n' '{"current_manager":null,"node_capacity":{"worker_memory_mib":1536,"memory_floor_mib":768}}'`);
  try {
    const config = await runConfigShow();
    assert.deepEqual(config.node_capacity, { worker_memory_mib: 1536, memory_floor_mib: 768 });
  } finally {
    restore();
  }
});

test('environment source changes preserve the explicit replacement and removal', () => {
  assert.deepEqual(buildProfileSetArgs({ name: 'workspace', env_file: '/srv/workspace/dev.env', clear: ['env_file_prod'] }),
    ['profile', 'set', 'workspace', '--env-file', '/srv/workspace/dev.env', '--clear', 'env_file_prod']);
});

test('profile add args map required and optional fields without spawning gah', () => {
  assert.deepEqual(
    buildProfileAddArgs({
      name: 'api-worker',
      display_name: 'API Worker',
      repo_id: 'api-worker',
      provider: 'gitlab',
      repo: 'team/api-worker',
      local_path: '/srv/api-worker',
      artifact_root: '/srv/artifacts/api-worker',
      default_target_branch: 'trunk',
      validation_required: true,
      validation_commands: ['cargo test', 'npm test'],
      max_parallel_workers: 2,
      validation_timeout_seconds: 900,
      manager_wake_autonomy: 'review_only',
      config: '/tmp/gah-config.toml',
    }),
    [
      'profile',
      'add',
      'api-worker',
      '--display-name',
      'API Worker',
      '--repo-id',
      'api-worker',
      '--provider',
      'gitlab',
      '--repo',
      'team/api-worker',
      '--local-path',
      '/srv/api-worker',
      '--artifact-root',
      '/srv/artifacts/api-worker',
      '--default-target-branch',
      'trunk',
      '--validation-required',
      'true',
      '--validation-command',
      'cargo test',
      '--validation-command',
      'npm test',
      '--max-parallel-workers',
      '2',
      '--validation-timeout-seconds',
      '900',
      '--manager-wake-autonomy',
      'review_only',
      '--config',
      '/tmp/gah-config.toml',
    ],
  );
});

test('profile set args map fields and emit each clear key once', () => {
  assert.deepEqual(
    buildProfileSetArgs({
      name: 'api-worker',
      provider: 'github',
      max_parallel_workers: null,
      validation_timeout_seconds: 900,
      clear: [
        'max_parallel_workers',
        'max_parallel_workers',
        'manager_wake_autonomy',
        'other',
        'other',
      ],
      config: '/tmp/gah-config.toml',
    }),
    [
      'profile',
      'set',
      'api-worker',
      '--provider',
      'github',
      '--clear',
      'max_parallel_workers',
      '--validation-timeout-seconds',
      '900',
      '--clear',
      'manager_wake_autonomy',
      '--clear',
      'other',
      '--config',
      '/tmp/gah-config.toml',
    ],
  );
});

test('profile checks preserve complete commands and empty arrays clear each list once', () => {
  assert.deepEqual(buildProfileSetArgs({ name: 'workspace', validation_required: false }),
    ['profile', 'set', 'workspace', '--validation-required', 'false']);
  const commands = ['node -e "console.log([1,2], \'a,b\')"', "printf 'a,b\\n'\nprintf done"];
  assert.deepEqual(buildProfileSetArgs({ name: 'workspace', validation_commands: commands, auto_fix_commands: [], clear: ['auto_fix_commands'] }),
    ['profile', 'set', 'workspace', '--validation-command', commands[0], '--validation-command', commands[1], '--clear', 'auto_fix_commands']);
  assert.deepEqual(buildProfileSetArgs({ name: 'workspace', validation_commands: [], auto_fix_commands: [] }),
    ['profile', 'set', 'workspace', '--clear', 'validation_commands', '--clear', 'auto_fix_commands']);
});

test('profile set args carry worker scaling, a boost, and their clear keys', () => {
  assert.deepEqual(
    buildProfileSetArgs({
      name: 'api-worker',
      worker_scaling: 'on',
      worker_scaling_max_workers: 6,
      worker_scaling_extra_per_model: 0,
      worker_scaling_min_remaining_percent: 40,
      boost_workers: 2,
      boost_model: 'codex/gpt-5',
      boost_hours: 1.5,
      agent_model: ['claude/sonnet=opus'],
      max_concurrent: ['codex/gpt-5=3', 'agy/Gemini 3.1 Pro (High)=1'],
      clear: ['worker_boost', 'worker_scaling_max_workers'],
    }),
    [
      'profile',
      'set',
      'api-worker',
      '--agent-model',
      'claude/sonnet=opus',
      '--max-concurrent',
      'codex/gpt-5=3',
      '--max-concurrent',
      'agy/Gemini 3.1 Pro (High)=1',
      '--worker-scaling',
      'on',
      '--worker-scaling-max-workers',
      '6',
      '--worker-scaling-extra-per-model',
      '0',
      '--worker-scaling-min-remaining-percent',
      '40',
      '--boost-workers',
      '2',
      '--boost-model',
      'codex/gpt-5',
      '--boost-hours',
      '1.5',
      '--clear',
      'worker_boost',
      '--clear',
      'worker_scaling_max_workers',
    ],
  );
});

test('profile set forwards native worker reasoning independently of model switches', () => {
  assert.deepEqual(buildProfileSetArgs({ name: 'repo', agent_effort: ['codex=high', 'claude=default'] }),
    ['profile', 'set', 'repo', '--agent-effort', 'codex=high', '--agent-effort', 'claude=default']);
});

test('profile set emits validation timeout clear exactly once', () => {
  assert.deepEqual(
    buildProfileSetArgs({
      name: 'api-worker',
      validation_timeout_seconds: null,
      clear: ['validation_timeout_seconds', 'validation_timeout_seconds'],
    }),
    [
      'profile',
      'set',
      'api-worker',
      '--clear',
      'validation_timeout_seconds',
    ],
  );
});

test('profile set passes the contract-change hold setting, including off', () => {
  assert.deepEqual(
    buildProfileSetArgs({ name: 'api-worker', hold_contract_changes: false }),
    ['profile', 'set', 'api-worker', '--hold-contract-changes', 'false'],
  );
});

test('loop lifecycle uses systemd enablement as the durable boot policy', () => {
  assert.deepEqual(loopSystemctlArgs(true, 'sportsball'), [
    '--user', 'enable', '--now', 'gah-loop@sportsball.service', '--no-pager'
  ]);
  assert.deepEqual(loopSystemctlArgs(false, 'sportsball'), [
    '--user', 'disable', '--now', 'gah-loop@sportsball.service', '--no-pager'
  ]);
});

test('stop disables an enabled unit even when it is already inactive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-stop-loop-'));
  const log = join(dir, 'systemctl.log');
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath ?? ''}`;
  process.env.SYSTEMCTL_LOG = log;
  writeFileSync(join(dir, 'systemctl'), `#!/bin/sh
if [ "$2" = "show" ]; then
  printf 'LoadState=loaded\nActiveState=failed\nMainPID=0\n'
  exit 0
fi
printf '%s\n' "$*" >> "$SYSTEMCTL_LOG"
`);
  writeFileSync(join(dir, 'pgrep'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'systemctl'), 0o755);
  chmodSync(join(dir, 'pgrep'), 0o755);
  try {
    assert.deepEqual(await stopLoop('sportsball'), { stopped: true });
    assert.match(readFileSync(log, 'utf8'), /disable --now gah-loop@sportsball\.service/);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    delete process.env.SYSTEMCTL_LOG;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stopping a loop leaves the server free to answer other requests', { skip: process.platform === 'win32' }, async () => {
  // `disable --now` waits for the unit to stop, which can take its whole stop
  // timeout. The same process answers the workers, so that wait must not hold
  // the event loop. Here the fake systemctl finishes only once a timer in this
  // process has run: a stop that blocks the process can never complete.
  const dir = mkdtempSync(join(tmpdir(), 'gah-stop-loop-slow-'));
  const released = join(dir, 'released');
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath ?? ''}`;
  writeFileSync(join(dir, 'systemctl'), `#!/bin/sh
if [ "$2" = "show" ]; then
  printf 'LoadState=loaded\nActiveState=active\nMainPID=4242\n'
  exit 0
fi
tries=0
while [ ! -e '${released}' ]; do
  tries=$((tries + 1))
  [ "$tries" -lt 600 ] || exit 1
  sleep 0.1
done
`);
  writeFileSync(join(dir, 'pgrep'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'systemctl'), 0o755);
  chmodSync(join(dir, 'pgrep'), 0o755);
  try {
    const release = setTimeout(() => writeFileSync(released, ''), 50);
    const stopped = await stopLoop('sportsball');
    clearTimeout(release);
    assert.deepEqual(stopped, { stopped: true });
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A fake systemctl for two overlapping starts. `enable` fails the first time
 * it is called and succeeds afterwards; the unit reads as active once an
 * enable has succeeded and until a disable. Every lifecycle call is logged.
 * The failing enable holds on for two seconds or until a second enable has
 * begun, whichever comes first: if starts can overlap, the second one is
 * given every chance to succeed before the first reports its failure. */
function overlappingStartFixture(isEnabledBody: string) {
  const restoreGah = pinFakeGah(`echo '{"factory_enabled":true}'`);
  const dir = mkdtempSync(join(tmpdir(), 'gah-start-loop-overlap-'));
  const log = join(dir, 'systemctl.log');
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath ?? ''}`;
  writeFileSync(join(dir, 'systemctl'), `#!/bin/sh
case "$2" in
  show)
    if [ -e '${dir}/active' ]; then printf 'LoadState=loaded\nActiveState=active\nMainPID=4242\nActiveEnterTimestamp=now\n'
    else printf 'LoadState=loaded\nActiveState=inactive\nMainPID=0\n'; fi
    exit 0
    ;;
  is-enabled)
    ${isEnabledBody}
    ;;
  enable)
    echo enable >> '${log}'
    if [ ! -e '${dir}/first-enable-done' ]; then
      : > '${dir}/first-enable-done'
      tries=0
      while [ ! -e '${dir}/second-enable-begun' ] && [ "$tries" -lt 20 ]; do
        tries=$((tries + 1))
        sleep 0.1
      done
      echo "Failed to activate" >&2
      exit 1
    fi
    : > '${dir}/second-enable-begun'
    : > '${dir}/active'
    exit 0
    ;;
  disable)
    echo disable >> '${log}'
    rm -f '${dir}/active'
    exit 0
    ;;
esac
`);
  writeFileSync(join(dir, 'pgrep'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'systemctl'), 0o755);
  chmodSync(join(dir, 'pgrep'), 0o755);
  return {
    calls: () => readFileSync(log, 'utf8').trim().split('\n'),
    active: () => existsSync(join(dir, 'active')),
    restore() {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      restoreGah();
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test('a start that fails cannot undo a later start that succeeded', { skip: process.platform === 'win32' }, async () => {
  const fixture = overlappingStartFixture('echo disabled; exit 1');
  try {
    // Either request may reach systemctl first; one fails there, one succeeds.
    const results = await Promise.all([startLoop('sportsball'), startLoop('sportsball')]);
    assert.deepEqual(results.map(result => result.started).sort(), [false, true]);
    // The failed start rolls back before the other begins, never after it.
    assert.deepEqual(fixture.calls(), ['enable', 'disable', 'enable']);
    assert.equal(fixture.active(), true);
  } finally {
    fixture.restore();
  }
});

test('a failed start leaves the unit alone when its enablement could not be read', { skip: process.platform === 'win32' }, async () => {
  // The lookup outlasts its two second deadline, so nothing is known about
  // whether the unit was enabled for boot. Rolling back could remove that.
  const fixture = overlappingStartFixture("exec sleep 5");
  try {
    const result = await startLoop('sportsball');
    assert.equal(result.started, false);
    assert.deepEqual(fixture.calls(), ['enable']);
  } finally {
    fixture.restore();
  }
});

test('a start still reading its configuration does not hold up a stop', { skip: process.platform === 'win32' }, async () => {
  // The configuration read has no deadline. It stays outside the per-profile
  // queue, so a stop requested meanwhile runs at once. Here the read finishes
  // only when the test lets it, after the stop has returned.
  const dir = mkdtempSync(join(tmpdir(), 'gah-start-loop-config-'));
  const released = join(dir, 'released');
  const restoreGah = pinFakeGah(`tries=0
while [ ! -e '${released}' ] && [ "$tries" -lt 100 ]; do
  tries=$((tries + 1))
  sleep 0.1
done
echo '{"factory_enabled":false}'`);
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath ?? ''}`;
  writeFileSync(join(dir, 'systemctl'), `#!/bin/sh
if [ "$2" = "show" ]; then
  printf 'LoadState=loaded\nActiveState=active\nMainPID=4242\n'
fi
exit 0
`);
  writeFileSync(join(dir, 'pgrep'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'systemctl'), 0o755);
  chmodSync(join(dir, 'pgrep'), 0o755);
  try {
    let startSettled = false;
    const start = startLoop('sportsball').finally(() => { startSettled = true; });
    const stopped = await stopLoop('sportsball');
    assert.deepEqual(stopped, { stopped: true });
    assert.equal(startSettled, false, 'the stop returned while the start was still reading its configuration');
    writeFileSync(released, '');
    assert.equal((await start).started, false);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    restoreGah();
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A failed `enable --now` must not un-enable a unit that was already
 * enabled (boot-persisted) -- that would break its next-boot start, the exact
 * regression this branch exists to fix. The fake systemctl reports prior
 * enablement via FAKE_IS_ENABLED and always fails the enable --now activation. */
async function assertStartRollbackBehavior(wasEnabled: string, expectDisableInLog: boolean) {
  const restoreGah = pinFakeGah(`echo '{"factory_enabled":true}'`);
  const dir = mkdtempSync(join(tmpdir(), 'gah-start-loop-'));
  const log = join(dir, 'systemctl.log');
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath ?? ''}`;
  process.env.SYSTEMCTL_LOG = log;
  process.env.FAKE_IS_ENABLED = wasEnabled;
  writeFileSync(join(dir, 'systemctl'), `#!/bin/sh
case "$2" in
  show)
    printf 'LoadState=loaded\nActiveState=failed\nMainPID=0\n'
    exit 0
    ;;
  is-enabled)
    if [ "$FAKE_IS_ENABLED" = "enabled" ]; then echo enabled; exit 0; fi
    echo disabled; exit 1
    ;;
  enable)
    printf '%s\n' "$*" >> "$SYSTEMCTL_LOG"
    echo "Failed to activate" >&2
    exit 1
    ;;
  *)
    printf '%s\n' "$*" >> "$SYSTEMCTL_LOG"
    exit 0
    ;;
esac
`);
  writeFileSync(join(dir, 'pgrep'), '#!/bin/sh\nexit 1\n');
  chmodSync(join(dir, 'systemctl'), 0o755);
  chmodSync(join(dir, 'pgrep'), 0o755);
  try {
    const result = await startLoop('sportsball');
    assert.equal(result.started, false);
    assert.match(result.error ?? '', /Failed to activate/);
    const logText = readFileSync(log, 'utf8');
    if (expectDisableInLog) {
      assert.match(logText, /disable --now gah-loop@sportsball\.service/, 'rollback should disable a unit startLoop itself enabled');
    } else {
      assert.doesNotMatch(logText, /disable --now/, 'a previously-enabled unit must NOT be disabled by a failed start');
    }
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    delete process.env.SYSTEMCTL_LOG;
    delete process.env.FAKE_IS_ENABLED;
    restoreGah();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a failed start disables only a unit startLoop itself enabled', async () => {
  await assertStartRollbackBehavior('disabled', true);
});

test('a failed start does not disable a previously-enabled unit (boot-persisted loop survives)', async () => {
  await assertStartRollbackBehavior('enabled', false);
});

test('gah binary resolution probes candidates in order and falls back to PATH', () => {
  const visited: string[] = [];
  const selected = findGahBinary((candidate) => {
    visited.push(candidate);
    return candidate.endsWith('/target/debug/gah');
  });

  assert.match(selected, /\/target\/debug\/gah$/);
  assert.equal(visited.length, 2);

  const unavailable: string[] = [];
  assert.equal(
    findGahBinary((candidate) => {
      unavailable.push(candidate);
      return false;
    }),
    'gah',
  );
  assert.equal(unavailable.at(-1), 'gah');
});

// Issue #635: PARASAUR_BINARY lets tests/deployments pin a specific binary
// (a fixture, or a specific installed build) deterministically.
test('PARASAUR_BINARY override is tried first, ahead of every build-path/PATH candidate', () => {
  const original = process.env.PARASAUR_BINARY;
  process.env.PARASAUR_BINARY = '/fixtures/gah';
  try {
    const visited: string[] = [];
    const selected = findGahBinary((candidate) => {
      visited.push(candidate);
      return candidate === '/fixtures/gah';
    });

    assert.equal(selected, '/fixtures/gah');
    assert.deepEqual(visited, ['/fixtures/gah']);
  } finally {
    if (original === undefined) delete process.env.PARASAUR_BINARY;
    else process.env.PARASAUR_BINARY = original;
  }
});

test('a missing or non-executable PARASAUR_BINARY override falls through to normal resolution, not an error', () => {
  const original = process.env.PARASAUR_BINARY;
  process.env.PARASAUR_BINARY = '/fixtures/does-not-exist';
  try {
    const visited: string[] = [];
    const selected = findGahBinary((candidate) => {
      visited.push(candidate);
      return candidate.endsWith('/target/debug/gah');
    });

    assert.equal(visited[0], '/fixtures/does-not-exist');
    assert.match(selected, /\/target\/debug\/gah$/);
  } finally {
    if (original === undefined) delete process.env.PARASAUR_BINARY;
    else process.env.PARASAUR_BINARY = original;
  }
});

test('with no PARASAUR_BINARY set, resolution is unaffected by the override candidate', () => {
  const original = process.env.PARASAUR_BINARY;
  delete process.env.PARASAUR_BINARY;
  try {
    const visited: string[] = [];
    const selected = findGahBinary((candidate) => {
      visited.push(candidate);
      return false;
    });

    assert.equal(selected, 'gah');
    assert.match(visited[0], /\/target\/release\/gah$/);
  } finally {
    if (original === undefined) delete process.env.PARASAUR_BINARY;
    else process.env.PARASAUR_BINARY = original;
  }
});

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// P0 regression: cancel() must kill the whole process tree, not just the
// direct `gah` child. PARASAUR_BINARY here points at a fake "gah" that forks a
// grandchild (a background `sleep`) -- the real dispatch/validation
// processes GAH itself spawns. If cancel() only signalled the direct
// child (or used the unsupported SpawnOptions.setsid that never took
// effect), the grandchild would survive.
test(
  'cancel() confirms termination of the whole descendant process tree, not just the direct child',
  { skip: process.platform === 'win32' ? 'process-group signalling is Unix-only' : false },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gah-descendant-'));
    const script = join(dir, 'fake-gah');
    const marker = join(dir, 'grandchild.pid');
    writeFileSync(
      script,
      `#!/bin/sh
sleep 60 &
echo $! > "${marker}.tmp"
mv "${marker}.tmp" "${marker}"
wait
`
    );
    chmodSync(script, 0o755);

    const original = process.env.PARASAUR_BINARY;
    process.env.PARASAUR_BINARY = script;
    try {
      const dispatch = runDispatchCancellable({ profile: 'p', mode: 'fix' }, () => {});

      await waitUntil(() => existsSync(marker));
      const grandchildPid = Number.parseInt(readFileSync(marker, 'utf8').trim(), 10);
      assert.ok(isPidAlive(grandchildPid), 'grandchild should be running before cancellation');

      const result = await dispatch.cancel();

      assert.equal(result.cancelled, true);
      assert.ok(result.result, "confirmed cancellation includes the observed result");
      assert.equal(
        isPidAlive(grandchildPid),
        false,
        'grandchild must be terminated along with its parent process group'
      );

      // The dispatch polls with an unreferenced timer. Keep the test alive
      // until it settles or the deadline reports a failure.
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const timedOut = new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Dispatch did not settle after cancellation')), 15_000);
        });
        const dispatchResult = await Promise.race([dispatch.promise, timedOut]);
        assert.notEqual(dispatchResult.exitCode, 0);
      } finally {
        clearTimeout(deadline);
      }
    } finally {
      if (original === undefined) delete process.env.PARASAUR_BINARY;
      else process.env.PARASAUR_BINARY = original;
      rmSync(dir, { recursive: true, force: true });
    }
  }
);

// P0 regression: cancel() must not report success for a pid that never
// existed / already exited -- it has to return an explicit error rather
// than a bare "cancelled: true" it cannot actually back up.
test('cancel() returns an explicit error when the process has already completed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-already-done-'));
  const script = join(dir, 'fake-gah');
  writeFileSync(script, `#!/bin/sh\nexit 0\n`);
  chmodSync(script, 0o755);

  const original = process.env.PARASAUR_BINARY;
  process.env.PARASAUR_BINARY = script;
  try {
    const dispatch = runDispatchCancellable({ profile: 'p', mode: 'fix' }, () => {});
    await dispatch.promise;

    const result = await dispatch.cancel();
    assert.equal(result.cancelled, false);
    assert.match(result.error ?? '', /already completed/);
  } finally {
    if (original === undefined) delete process.env.PARASAUR_BINARY;
    else process.env.PARASAUR_BINARY = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prompt policy mutation passes dry-run and content as literal argv', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-prompt-policy-'));
  const script = join(dir, 'fake-gah');
  const log = join(dir, 'args.log');
  const marker = join(dir, 'must-not-exist');
  writeFileSync(script, `#!/bin/sh
printf '%s\n' "$@" > "$PARASAUR_ARGS_LOG"
printf '%s\n' '{"profile":"repo","previous_revision":0,"revision":1,"changed":true,"dry_run":true,"preview_diff":"preview","summary":{"schema_version":1,"profile":"repo","revision":1,"policies":[],"rollback_revisions":[0]}}'
`);
  chmodSync(script, 0o755);
  const savedBinary = process.env.PARASAUR_BINARY;
  const savedLog = process.env.PARASAUR_ARGS_LOG;
  process.env.PARASAUR_BINARY = script;
  process.env.PARASAUR_ARGS_LOG = log;
  try {
    const content = `Keep this literal: $(touch ${marker})`;
    const result = await runPromptPolicyMutation('set', {
      profile: 'repo',
      slot: 'worker_guidance',
      content,
      expected_revision: 0,
      dry_run: true,
    });
    const args = readFileSync(log, 'utf8').trim().split('\n');
    assert.equal(result.dry_run, true);
    assert.ok(args.includes('--dry-run'));
    assert.ok(args.includes(content));
    assert.equal(existsSync(marker), false);
  } finally {
    if (savedBinary === undefined) delete process.env.PARASAUR_BINARY;
    else process.env.PARASAUR_BINARY = savedBinary;
    if (savedLog === undefined) delete process.env.PARASAUR_ARGS_LOG;
    else process.env.PARASAUR_ARGS_LOG = savedLog;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Every caller of cancel() on the same dispatch must observe the exact
// same settlement, and the underlying kill/confirm sequence must run
// exactly once -- not once per caller.
test('cancel() is idempotent: concurrent callers settle on one shared result', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-idempotent-cancel-'));
  const script = join(dir, 'fake-gah');
  writeFileSync(script, `#!/bin/sh\nsleep 60\n`);
  chmodSync(script, 0o755);

  const original = process.env.PARASAUR_BINARY;
  process.env.PARASAUR_BINARY = script;
  try {
    const dispatch = runDispatchCancellable({ profile: 'p', mode: 'fix' }, () => {});
    await new Promise((resolve) => setTimeout(resolve, 50));

    const [first, second] = await Promise.all([dispatch.cancel(), dispatch.cancel()]);
    assert.equal(first.cancelled, true);
    assert.strictEqual(first, second);
  } finally {
    if (original === undefined) delete process.env.PARASAUR_BINARY;
    else process.env.PARASAUR_BINARY = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('factory module disabled rejects loop starts before touching systemd', async () => {
  const restore = pinFakeGah(`echo '{"factory_enabled":false}'`);
  const dir = mkdtempSync(join(tmpdir(), 'gah-disabled-factory-'));
  const marker = join(dir, 'systemctl-called');
  const originalPath = process.env.PATH;
  writeFileSync(join(dir, 'systemctl'), `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(join(dir, 'systemctl'), 0o755);
  process.env.PATH = `${dir}:${originalPath ?? ''}`;
  try {
    assert.deepEqual(await startLoop('fixture'), {
      started: false,
      error: 'Factory automation is disabled. Enable it in this computer’s Settings.',
    });
    assert.equal(existsSync(marker), false, 'disabled module must not enable or probe a loop unit');
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});


test('a closed dispatch parent does not complete while its process group can still execute', { skip: process.platform !== 'linux', timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gah-parent-exit-'));
  const script = join(dir, 'fake-gah'); const marker = join(dir, 'child.pid');
  writeFileSync(script, `#!/bin/sh
sleep 60 >/dev/null 2>&1 &
echo $! > "${marker}.tmp"
mv "${marker}.tmp" "${marker}"
exit 0
`);
  chmodSync(script, 0o755);
  const original = process.env.PARASAUR_BINARY;process.env.PARASAUR_BINARY = script;
  let pid: number | undefined;
  try {
    const dispatch = runDispatchCancellable({ profile: 'fixture', mode: 'fix' }, () => {});
    let settled = false;void dispatch.promise.then(() => { settled = true; });
    await waitUntil(() => existsSync(marker));pid = Number(readFileSync(marker, 'utf8').trim());
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(settled, false, 'parent exit is not descendant completion');
    assert.ok(isPidAlive(pid));
    const cancelled = await dispatch.cancel();assert.equal(cancelled.cancelled, true);
    await waitUntil(() => settled);
    const result = await dispatch.promise;assert.equal(result.exitCode, 0);assert.equal(result.signal, null);
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    if (original === undefined) delete process.env.PARASAUR_BINARY;else process.env.PARASAUR_BINARY = original;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a work id from a request is passed after -- so it cannot be read as an option', async () => {
  const workId = '--config-path=/somewhere/else';
  // The stand-in succeeds only when its last two arguments are `--` and the id.
  const restore = pinFakeGah(`for a; do prev=$last; last=$a; done
[ "$prev" = -- ] && [ "$last" = '${workId}' ] || exit 9
printf '[]\n'`);
  try {
    assert.deepEqual(await runLedgerWork(workId), []);
    await runLedgerClearAttempts({ profile: 'fixture', workId, dryRun: true });
    await runHoldSet({ profile: 'fixture', workId, reason: 'because' });
    await runHoldClear({ profile: 'fixture', workId });
  } finally { restore(); }
});
