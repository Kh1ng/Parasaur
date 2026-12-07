import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { FileHandle } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { nativeGrantRouter } from './nativeGrantRouter.js';
import type { NativeResultAcknowledgement, NativeReservationRelease } from '@git-agent-harness/contracts';
import { ClaimsService, ClaimConflictError } from './claimsService.js';
import { drainDurableWork } from './atomicFile.js';
import { NativeDispatchBroker, type NativeAuthorization, type NativeDispatchBinding, type NativeHostReservation, type NativeWorkerObservation, type NativeStartGrant, type NativeOperationRequest, type NativeWorkerRelease } from './nativeDispatchBroker.js';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function fixture(dispatch_reason: string | null = null, mode = 'fix') {
  let now = Date.parse('2026-11-06T19:00:00Z');
  const root = mkdtempSync(join(tmpdir(), 'gah-native-broker-')); chmodSync(root, 0o700);
  const run = randomUUID(); const runPath = join(root, run); mkdirSync(runPath, { mode: 0o700 });
  const context = join(runPath, 'context'); mkdirSync(context, { mode: 0o700 });
  const request = { args: { run_id: run, profile: 'gah', work_id: '#1525', mode, dispatch_reason, backend: 'opencode', model: 'fixture-model' } };
  const content: Record<string,string> = { 'request.json': JSON.stringify(request), 'policy.json': JSON.stringify({ fields: { repo_id: 'fixture', repo: 'fixture/repo' } }), 'history-0000.jsonl': '' };
  const files = Object.fromEntries(Object.entries(content).map(([name, bytes]) => { writeFileSync(join(context, name), bytes, { mode: 0o600 }); return [name, { sha256: hash(bytes), bytes: Buffer.byteLength(bytes) }]; }));
  const manifest = JSON.stringify({ version: 2, node_id: 'worker', run_id: run, profile: 'gah', central_url: 'https://central.invalid', history_chunks: 1, files });
  writeFileSync(join(context, 'manifest.json'), manifest, { mode: 0o600 });
  const binding: NativeDispatchBinding = { run_id: run, node_id: 'worker', context_sha256: hash(manifest), profile: 'gah', repo_id: 'fixture', repo: 'fixture/repo', work_id: '#1525', mode, backend: 'opencode', model: 'fixture-model', backend_instance: null, branch: null, review_generation: null, dispatch_reason };
  writeFileSync(join(context, 'binding.json'), JSON.stringify(binding), { mode: 0o600 });
  const claimsPath = join(root, 'claims.json'); let claims = new ClaimsService(claimsPath, () => now);
  let stages = 0; let starts = 0; let releases = 0; let imports = 0; let resultReleases = 0;
  const reservation = (): NativeHostReservation => ({ ...binding, id: 'reservation', expires_at: new Date(now + 20_000).toISOString() });
  let observation: NativeWorkerObservation = { ...binding, state: 'ready', reservation: reservation() };
  let authorize: () => Promise<NativeAuthorization> = async () => ({ allowed: true });
  let select: (() => Promise<NativeAuthorization>) | undefined; let selectionTimeout: number | undefined;
  let grant: NativeStartGrant | undefined; let consume = true; let loseConsumedReply = false;
  let stageFails = false; let startFails = false; let importFails = false; let observeFails = false; let stageHangs = false; let timeout=5000;
  let release: ((result: NativeWorkerRelease)=>Promise<NativeWorkerRelease>) = async result=>result;
  let cancel: ((result: NativeReservationRelease)=>Promise<NativeReservationRelease>) = async result=>result;
  const ack: NativeResultAcknowledgement = { ...binding, profile: 'gah', work_id: '#1525', receipt_sha256: 'b'.repeat(64), outcome: 'recorded' };
  const deps = () => ({ root, centralUrl: 'https://central.invalid', coordinatorNodeId: 'central', claims, now: () => now, observationTimeoutMs:timeout,
    selectionTimeoutMs: selectionTimeout ?? timeout,
    authorizeStart: () => (select ?? authorize)(),
    authorizeContinuation: () => authorize(),
    transport: {
      async stage() { stages++; assert.equal(JSON.parse(readFileSync(join(runPath,'broker.json'),'utf8')).stage_offered,true); if (stageHangs) return new Promise<NativeWorkerObservation>(() => undefined); if (stageFails) throw Error('PRIVATE_STAGE_TOKEN'); return observation; },
      async start(_binding: NativeDispatchBinding, offered: NativeStartGrant) {
        starts++; grant = offered;
        assert.equal(JSON.parse(readFileSync(join(runPath,'broker.json'),'utf8')).start_offered,true);
        if (startFails) throw Error('PRIVATE_START_TOKEN');
        if (consume && !(await broker.consumeStartGrant(offered)).allowed) throw Error('Start authority refused');
        if (loseConsumedReply) throw Error('Worker lost the consumption reply');
        observation = { ...binding,state: 'running' }; return observation;
      },
      async observe() { if (observeFails) throw Error('PRIVATE_OBSERVATION_TOKEN'); return observation; },
      async releaseReservation(_binding:NativeDispatchBinding,held:NativeHostReservation) {
        releases++;
        const journal=JSON.parse(readFileSync(join(runPath,'broker.json'),'utf8'));
        assert.equal(journal.phase,'cancelling');
        if(journal.start_grant?.consumed_at) assert.ok(journal.reservation_release.exited_job_invocation);
        assert.ok(journal.reservation_release);assert.ok(claims.getLease('gah','#1525')?.native_handoff);
        return cancel({...binding,reservation_id:held.id,capacity_released:true,dispatch_started:false});
      },
      async releaseResult() {
        resultReleases++;
        const journal=JSON.parse(readFileSync(join(runPath,'broker.json'),'utf8'));
        assert.equal(journal.phase,'terminal'); assert.ok(journal.acknowledgement);
        assert.ok(journal.worker_release); assert.equal(claims.getLease('gah','#1525'),undefined);
        return release({...binding,reservation_id:'reservation',receipt_sha256:journal.acknowledgement.receipt_sha256,
          capacity_released:true,context_history_cleaned:true});
      },
    },
    async recordCanonicalResult({ receiptFile }: { receiptFile: string }) { imports++; if (importFails) throw Error('PRIVATE_IMPORT_TOKEN'); return { ...ack, receipt_sha256: hash(readFileSync(receiptFile,'utf8')), outcome: imports > 1 ? 'already_recorded' as const : 'recorded' as const }; },
  });
  let broker: NativeDispatchBroker = new NativeDispatchBroker(deps());
  return { root, run, runPath, context, binding, ack, request,
    get broker() { return broker; }, get claims() { return claims; }, get stages() { return stages; }, get starts() { return starts; }, get imports() { return imports; }, get releases() { return releases; }, get resultReleases() { return resultReleases; },
    release(value:typeof release) {release=value;},
    cancel(value:typeof cancel) {cancel=value;},
    get grant() { assert.ok(grant); return structuredClone(grant); }, skipConsumption() { consume = false; },
    dropConsumptionReply() { loseConsumedReply = true; },
    observe(value: NativeWorkerObservation) { observation = value; },
    failStage() { stageFails = true; }, failStart() { startFails = true; }, failImport() { importFails = true; }, recoverImport() { importFails = false; }, failObserve() { observeFails = true; },
    hangStage() { stageHangs=true; timeout=5; broker=new NativeDispatchBroker(deps()); },
    shortDeadline() { timeout=5; broker=new NativeDispatchBroker(deps()); },
    /** Only the selection check made before a start is offered. */
    select(value: () => Promise<NativeAuthorization>) { select = value; },
    deadlines(observation: number, selection: number) { timeout = observation; selectionTimeout = selection; broker=new NativeDispatchBroker(deps()); },
    authorize(value: () => Promise<NativeAuthorization>) { authorize = value; }, advance() { now += 24 * 60 * 60_000; },
    reload() { claims = new ClaimsService(claimsPath, () => now); broker = new NativeDispatchBroker(deps()); return broker; },
  };
}

test('a refused start retires only after expiry, matching wrapper exit and confirmed release', async () => {
  const f = fixture();
  let checks = 0;
  f.authorize(async () => ++checks === 1 ? {allowed:true} : {allowed:false,reason:'authority_unavailable'});
  await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const exited = {...f.binding, state:'exited_before_dispatch' as const, reservation_id:f.grant.reservation_id};
  f.observe(exited);
  assert.equal((await f.broker.reconcile(f.run)).phase, 'reconciling');
  f.advance();
  f.observe({...exited, reservation_id:'another-holder'});
  assert.equal((await f.broker.reconcile(f.run)).phase, 'reconciling');
  assert.equal(f.releases, 0);
  f.observe(exited);
  f.cancel(async () => { throw Error('lost release reply'); });
  assert.equal((await f.reload().reconcile(f.run)).phase, 'cancelling');
  assert.ok(f.claims.getLease('gah','#1525'));
  f.cancel(async proof => proof);
  assert.equal((await f.reload().reconcile(f.run)).phase, 'cancelled');
  assert.equal(f.claims.getLease('gah','#1525'), undefined);
  assert.equal(f.starts, 1);
  assert.equal(f.imports, 0);
});

test('a slow disk delays only the dispatch waiting for its commit, not the event loop (#1721)', async t => {
  const f = fixture(); const slow = 400;
  // Either way of flushing a file takes `slow`; only a synchronous flush stops other requests.
  const fsync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', (descriptor: number) => {
    if (fs.fstatSync(descriptor).isFile()) { const until = Date.now() + slow; while (Date.now() < until); }
    fsync(descriptor);
  });
  syncBuiltinESMExports();
  const probe = await fs.promises.open(f.runPath, 'r');
  const handle = Object.getPrototypeOf(probe) as FileHandle; await probe.close();
  const sync = handle.sync; let flushes = 0;
  t.mock.method(handle, 'sync', async function (this: FileHandle) {
    if ((await this.stat()).isFile()) { flushes++; await delay(slow); }
    return sync.call(this);
  });
  let last = performance.now(), stalled = 0;
  const ticker = setInterval(() => { const now = performance.now(); stalled = Math.max(stalled, now - last); last = now; }, 5);
  const started = performance.now();
  try { assert.equal((await f.broker.offerPrepared(f.run, f.binding.context_sha256)).phase, 'running'); }
  finally { clearInterval(ticker); t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(flushes >= 4, 'claims and journal commits were flushed');
  assert.ok(performance.now() - started >= flushes * slow, 'each step still waited for its commit');
  assert.ok(stalled < slow / 2, `the event loop stalled for ${Math.round(stalled)} ms`);
});

test('an observed running job cannot be retired as an unused start after reload', async () => {
  const f = fixture();
  await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  f.advance();
  f.observe({...f.binding,state:'unknown'});
  await f.broker.reconcile(f.run);
  f.observe({...f.binding,state:'exited_before_dispatch',reservation_id:f.grant.reservation_id,exited_job_invocation:'a'.repeat(32)});
  assert.equal((await f.reload().reconcile(f.run)).phase, 'reconciling');
  assert.ok(f.claims.getLease('gah','#1525'));
  assert.equal(f.releases, 0);
});

test('a lost start acknowledgement retires only after matching exit and release proofs', async () => {
  const f = fixture();
  f.dropConsumptionReply();
  const offered = await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  assert.equal(offered.phase, 'reconciling');
  assert.ok(offered.grant_consumed_at);
  const exit = {...f.binding, state:'exited_before_dispatch' as const, reservation_id:f.grant.reservation_id};
  const invocation = 'b'.repeat(32);
  f.observe({...exit, exited_job_invocation:invocation});
  assert.equal((await f.broker.reconcile(f.run)).phase, 'reconciling');
  f.advance();
  f.observe({...exit, exited_job_invocation:invocation + '\n'});
  assert.equal((await f.broker.reconcile(f.run)).phase, 'reconciling');
  f.observe(exit);
  assert.equal((await f.reload().reconcile(f.run)).phase, 'reconciling');
  assert.equal(f.releases, 0);
  f.observe({...exit, exited_job_invocation:invocation});
  f.cancel(async proof => ({...proof, exited_job_invocation:'c'.repeat(32)}));
  const held = await f.broker.reconcile(f.run);
  assert.equal(held.reservation_release?.reason, 'worker_release_mismatch');
  assert.ok(f.claims.getLease('gah','#1525'));
  assert.equal((await f.broker.authorizeOperation(operation(f))).allowed, false);
  f.cancel(async proof => ({...proof, exited_job_invocation:invocation}));
  const retired = await f.reload().reconcile(f.run);
  assert.equal(retired.phase, 'cancelled');
  assert.equal(retired.reservation_release?.proof?.exited_job_invocation, invocation);
  assert.equal(f.reload().get(f.run).phase, 'cancelled');
  assert.equal(f.claims.getLease('gah','#1525'), undefined);
  assert.equal(f.starts, 1);
  assert.equal(f.imports, 0);
});

test('a running claim written before the broker journal survives repeated reconciliation after upgrade', async () => {
  const f = fixture();
  f.dropConsumptionReply();
  await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  await f.claims.observeNative('central', 'gah', '#1525', f.binding, 'running');
  f.advance();
  f.observe({...f.binding,state:'exited_before_dispatch',reservation_id:f.grant.reservation_id,exited_job_invocation:'a'.repeat(32)});
  assert.equal((await f.reload().reconcile(f.run)).phase, 'reconciling');
  assert.equal((await f.reload().reconcile(f.run)).phase, 'reconciling');
  assert.ok(f.claims.getLease('gah','#1525'));
  assert.equal(f.releases, 0);
});

test('a granted claim, attempt or publication still requires a result after a lost start reply', async () => {
  for (const purpose of ['claim','attempt','publish'] as const) {
    const f = fixture();
    f.dropConsumptionReply();
    await f.broker.offerPrepared(f.run, f.binding.context_sha256);
    assert.equal((await f.broker.authorizeOperation(operation(f, 1, purpose))).allowed, true);
    f.advance();
    f.observe({...f.binding,state:'exited_before_dispatch',reservation_id:f.grant.reservation_id,exited_job_invocation:'a'.repeat(32)});
    assert.equal((await f.reload().reconcile(f.run)).phase, 'reconciling');
    assert.ok(f.claims.getLease('gah','#1525'));
    assert.equal(f.releases, 0);
  }
});

async function grantEndpoint(broker: NativeDispatchBroker, worker: (id: string)=>{profiles?:string[]}|undefined) {
  const app=express();app.use(express.json());
  app.use((req,res,next)=>{res.locals.authPrincipal=req.headers['x-test-principal']==='owner'?{kind:'owner'}:{kind:'device',id:'paired-browser'};next();});
  app.use('/api/native-dispatch',nativeGrantRouter({broker,worker}));
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const url=`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/native-dispatch/consume`;
  return {
    post:(body:unknown,owner=true)=>fetch(url,{method:'POST',headers:{'content-type':'application/json','x-test-principal':owner?'owner':'device'},body:JSON.stringify(body)}),
    operation:(body:unknown,owner=true)=>fetch(url.replace('/consume','/operation'),{method:'POST',headers:{'content-type':'application/json','x-test-principal':owner?'owner':'device'},body:JSON.stringify(body)}),
    acknowledgement:(body:unknown,owner=true)=>fetch(url.replace('/consume','/acknowledgement'),{method:'POST',headers:{'content-type':'application/json','x-test-principal':owner?'owner':'device'},body:JSON.stringify(body)}),
    offer:(body:unknown,owner=true)=>fetch(url.replace('/consume','/offer'),{method:'POST',headers:{'content-type':'application/json','x-test-principal':owner?'owner':'device'},body:JSON.stringify(body)}),
    get:(run:string,owner=true)=>fetch(url.replace('/consume',`/runs/${run}`),{headers:{'x-test-principal':owner?'owner':'device'}}),
    holds:(profile:string,owner=true)=>fetch(url.replace('/consume','/holds'),{method:'POST',headers:{'content-type':'application/json','x-test-principal':owner?'owner':'device'},body:JSON.stringify({profile})}),
    pending:(body:unknown,owner=true)=>fetch(url.replace('/consume','/pending-activation'),{method:'POST',headers:{'content-type':'application/json','x-test-principal':owner?'owner':'device'},body:JSON.stringify(body)}),
    close:()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())),
  };
}

test('canonical import drives one physical release, independently of current execution permission', async () => {
  const f=fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.authorize(async()=>{throw Error('Terminal release must not request execution permission');});
  f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  const done=await f.broker.reconcile(f.run);
  assert.equal(done.phase,'terminal');
  assert.deepEqual(done.worker_release,{phase:'released',context_history_cleaned:true});
  const reloaded=f.reload();
  await Promise.all(Array.from({length:6},()=>reloaded.reconcile(f.run)));
  assert.equal(f.resultReleases,1); assert.equal(f.imports,1); assert.equal(f.starts,1);
});

test('lost release replies persist pending capacity and retry the same run after restart', async () => {
  const f=fixture(); f.shortDeadline(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.release(async()=>new Promise<NativeWorkerRelease>(()=>undefined));
  f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  const pending=await f.broker.reconcile(f.run);
  assert.equal(pending.phase,'terminal'); assert.equal(pending.acknowledgement?.outcome,'recorded');
  assert.deepEqual(pending.worker_release,{phase:'pending',context_history_cleaned:false,reason:'worker_release_unconfirmed'});
  assert.equal(f.claims.getLease('gah','#1525'),undefined);
  f.advance(); f.failObserve(); f.release(async result=>result);
  const done=await f.reload().reconcile(f.run);
  assert.deepEqual(done.worker_release,{phase:'released',context_history_cleaned:true});
  assert.equal(f.resultReleases,2); assert.equal(f.imports,1); assert.equal(f.starts,1); assert.equal(f.stages,1);
  assert.equal(JSON.stringify(done).includes('PRIVATE_'),false);
});

test('wrong release identity, receipt, reservation or proof never reports released capacity', async () => {
  for (const changes of [
    {run_id:randomUUID()},{node_id:'other'},{context_sha256:'f'.repeat(64)},
    {reservation_id:'replacement'},{receipt_sha256:'f'.repeat(64)},
    {capacity_released:undefined},{context_history_cleaned:undefined},
    {capacity_released:false,context_history_cleaned:true},
  ]) {
    const f=fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
    f.release(async result=>({...result,...changes}) as NativeWorkerRelease);
    f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
    const done=await f.broker.reconcile(f.run);
    assert.equal(done.phase,'terminal'); assert.equal(done.worker_release?.phase,'pending');
    assert.equal(done.worker_release?.reason,'worker_release_mismatch');
    f.release(async result=>result);
    assert.equal((await f.reload().reconcile(f.run)).worker_release?.phase,'released');
    assert.equal(f.imports,1); assert.equal(f.starts,1);
  }
});

test('worker cleanup retries retain confirmed release and stay separate from central cleanup', async t => {
  const f=fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const unlink=fs.unlinkSync;
  t.mock.method(fs,'unlinkSync',(path:fs.PathLike)=>{
    if(String(path)===join(f.context,'history-0000.jsonl')) throw Error('Fixture central cleanup failure');
    return unlink(path);
  });
  syncBuiltinESMExports();
  f.release(async result=>({...result,context_history_cleaned:false}));
  f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  try {
    const done=await f.broker.reconcile(f.run);
    assert.equal(done.reason,'history_cleanup_pending');
    assert.deepEqual(done.worker_release,{phase:'released',context_history_cleaned:false,reason:'worker_history_cleanup_pending'});
  } finally {t.mock.restoreAll();syncBuiltinESMExports();}
  f.release(async()=>{throw Error('PRIVATE_RELEASE_CREDENTIAL');});
  const deferred=await f.reload().reconcile(f.run);
  assert.equal(deferred.reason,undefined); assert.equal(deferred.worker_release?.phase,'released');
  assert.equal(deferred.worker_release?.context_history_cleaned,false);
  f.release(async result=>result);
  assert.deepEqual((await f.broker.reconcile(f.run)).worker_release,{phase:'released',context_history_cleaned:true});
  assert.equal(f.resultReleases,3); assert.equal(f.imports,1); assert.equal(f.starts,1);
});

test('unconfirmed release intent persistence prevents the worker side effect', async t => {
  const f=fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  const rename=fs.promises.rename;
  t.mock.method(fs.promises,'rename',async(source:fs.PathLike,destination:fs.PathLike)=>{
    await rename(source,destination);
    if(String(destination)===join(f.runPath,'broker.json') && JSON.parse(readFileSync(destination,'utf8')).worker_release) {
      throw Error('Fixture release-intent sync failure');
    }
  });
  syncBuiltinESMExports();
  try {await assert.rejects(f.broker.reconcile(f.run),/persistence is uncertain/);}
  finally {t.mock.restoreAll();syncBuiltinESMExports();}
  assert.equal(f.resultReleases,0); assert.equal(f.imports,1);
  assert.equal((await f.reload().reconcile(f.run)).worker_release?.phase,'released');
  assert.equal(f.resultReleases,1); assert.equal(f.imports,1); assert.equal(f.starts,1);
});

test('failed import and an observed-but-held worker cannot report released capacity', async () => {
  const f=fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.failImport(); f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  assert.equal((await f.broker.reconcile(f.run)).phase,'result_pending'); assert.equal(f.resultReleases,0);
  f.recoverImport(); f.release(async result=>({...result,capacity_released:false,context_history_cleaned:false}));
  assert.equal((await f.broker.reconcile(f.run)).worker_release?.phase,'pending');
  f.release(async result=>result);
  assert.equal((await f.reload().reconcile(f.run)).worker_release?.phase,'released');
  assert.equal(f.resultReleases,2); assert.equal(f.imports,2); assert.equal(f.starts,1);
  const unstarted=fixture();
  unstarted.observe({...unstarted.binding,state:'terminal',receipt_json:'{"preflight":"failed"}'});
  const done=await unstarted.broker.offerPrepared(unstarted.run,unstarted.binding.context_sha256);
  assert.deepEqual(done.worker_release,{phase:'pending',context_history_cleaned:false,reason:'reservation_unavailable'});
  assert.equal(unstarted.resultReleases,0); assert.equal(unstarted.starts,0);
});

test('uncertain final release persistence recovers its saved proof without repeating import or release', async t => {
  const f=fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  const rename=fs.promises.rename;
  t.mock.method(fs.promises,'rename',async(source:fs.PathLike,destination:fs.PathLike)=>{
    await rename(source,destination);
    if(String(destination)===join(f.runPath,'broker.json') && JSON.parse(readFileSync(destination,'utf8')).worker_release?.phase==='released') {
      throw Error('Fixture release-proof sync failure');
    }
  });
  syncBuiltinESMExports();
  try {await assert.rejects(f.broker.reconcile(f.run),/persistence is uncertain/);}
  finally {t.mock.restoreAll();syncBuiltinESMExports();}
  assert.equal(f.resultReleases,1);
  assert.equal((await f.reload().reconcile(f.run)).worker_release?.phase,'released');
  assert.equal(f.resultReleases,1); assert.equal(f.imports,1); assert.equal(f.starts,1);
});

test('concurrent exact requests persist intent before transport and stage/start once', async () => {
  const f = fixture();
  const results = await Promise.all(Array.from({ length: 6 }, () => f.broker.offerPrepared(f.run, f.binding.context_sha256)));
  assert.ok(results.every(result => result.phase === 'running'));
  assert.equal(f.stages, 1); assert.equal(f.starts, 1);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  assert.equal(readFileSync(join(f.runPath,'broker.json'),'utf8').includes(f.grant.token), false);
  assert.ok(results.every(result => result.grant_consumed_at));
  assert.equal(JSON.stringify(f.broker.get(f.run)).includes('token_sha256'),false);
});

test('startup reconciliation resumes durable work once and stops scanning completed runs',async()=>{
  const f=fixture();f.failStage();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  assert.equal(f.starts,0);
  assert.deepEqual(await f.reload().reconcilePending(),{checked:1,unconfirmed:0});
  assert.equal(f.starts,1);assert.equal(f.stages,1);
  f.failImport();f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  assert.deepEqual(await f.broker.reconcilePending(),{checked:1,unconfirmed:1});
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  f.recoverImport();assert.deepEqual(await f.reload().reconcilePending(),{checked:1,unconfirmed:0});
  assert.equal(f.resultReleases,1);assert.equal(f.starts,1);
  assert.deepEqual(await f.broker.reconcilePending(),{checked:0,unconfirmed:0});
});

test('controller reservation remains dormant across reload until a separate activation',async()=>{
  const f=fixture();const held=await f.broker.reservePrepared(f.run,f.binding.context_sha256);
  assert.equal(held.phase,'reserved');assert.equal(held.activated,false);assert.equal(f.stages,0);assert.equal(f.starts,0);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  assert.deepEqual(await f.reload().reconcilePending(),{checked:1,unconfirmed:1});assert.equal(f.stages,0);
  assert.deepEqual(f.broker.pendingActivation('gah'),[f.broker.get(f.run)]);
  assert.deepEqual(f.broker.pendingActivation('other'),[]);
  assert.equal((await f.broker.reservePrepared(f.run,f.binding.context_sha256)).activated,false);
  assert.equal((await f.broker.offerPrepared(f.run,f.binding.context_sha256)).phase,'running');
  assert.equal(f.stages,1);assert.equal(f.starts,1);
  assert.deepEqual(f.broker.pendingActivation('gah'),[]);
});

test('native ownership observation is owner-only and uses canonical held work identities',async()=>{
  const f=fixture();await f.broker.reservePrepared(f.run,f.binding.context_sha256);
  const api=await grantEndpoint(f.broker,()=>({profiles:['gah']}));
  try {
    assert.equal((await api.holds('gah',false)).status,403);
    const held=await api.holds('gah');assert.equal(held.status,200);
    assert.deepEqual(await held.json(),[{profile:'gah',work_id:'#1525',run_id:f.run,node_id:'worker',context_sha256:f.binding.context_sha256,reserves_intake:false}]);
    assert.deepEqual(await (await api.holds('other')).json(),[]);
    assert.equal((await api.pending({profile:'gah'},false)).status,403);
    assert.equal((await api.pending({profile:'gah',activate:true})).status,400);
    assert.deepEqual(await (await api.pending({profile:'other'})).json(),[]);
    assert.deepEqual(await (await api.pending({profile:'gah'})).json(),[f.broker.get(f.run)]);
    assert.equal(f.stages,0);
  }finally{await api.close();}
});

test('prepared-offer HTTP and run observation remain owner-only and never return a start secret',async()=>{
  const f=fixture();const api=await grantEndpoint(f.broker,()=>({profiles:['gah']}));
  const request={run_id:f.run,context_sha256:f.binding.context_sha256};
  try {
    assert.equal((await api.offer(request,false)).status,403);assert.equal(f.stages,0);
    assert.equal((await api.offer({...request,path:'/private/other'})).status,400);
    assert.equal((await api.offer(request)).status,200);assert.equal(f.stages,1);
    assert.equal((await api.offer(request)).status,200);assert.equal(f.starts,1);
    assert.equal((await api.get(f.run,false)).status,403);
    const observed=await api.get(f.run);assert.equal(observed.status,200);
    const payload=await observed.text();assert.equal(JSON.parse(payload).phase,'running');
    assert.equal(payload.includes(f.grant.token),false);assert.equal(payload.includes('token_sha256'),false);
  } finally {await api.close();}
});

const operation=(f:ReturnType<typeof fixture>,sequence=1,purpose:NativeOperationRequest['purpose']='attempt'):NativeOperationRequest=>({
  run_id:f.run,node_id:f.binding.node_id,context_sha256:f.binding.context_sha256,reservation_id:'reservation',sequence,purpose,
});

test('a planned implementation child reserves an intake slot while a worker owns it', async () => {
  const f = fixture('initial', 'improve');
  await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  assert.equal(f.broker.heldWork('gah')[0]?.reserves_intake, true);
});

test('publication recovery reserves issue intake and cannot acquire a backend or claim operation', async () => {
  const f = fixture('recover_publication');
  await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  assert.equal(f.broker.heldWork('gah')[0]?.reserves_intake, true);
  for (const purpose of ['attempt','claim'] as const) {
    assert.deepEqual(await f.broker.authorizeOperation(operation(f,1,purpose)), {allowed:false,reason:'invalid_operation'});
  }
  assert.equal((await f.broker.authorizeOperation(operation(f,1,'publish'))).allowed, true);
});

test('native plan generation grants an attempt and keeps publication with central', async () => {
  const f = fixture('pm_decomposition', 'pm');
  await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  for (const purpose of ['publish', 'claim'] as const) {
    assert.deepEqual(await f.broker.authorizeOperation(operation(f, 1, purpose)), {allowed:false,reason:'invalid_operation'});
  }
  assert.equal((await f.broker.authorizeOperation(operation(f))).allowed, true);
});

test('provider claim writes advance an independent durable sequence during a backend attempt',async()=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  assert.equal((await f.broker.authorizeOperation(operation(f))).allowed,true);
  const claim=operation(f,1,'claim');assert.equal((await f.broker.authorizeOperation(claim)).allowed,true);
  assert.deepEqual(await f.reload().authorizeOperation(claim),{allowed:false,reason:'invalid_operation'});
  assert.equal((await f.broker.authorizeOperation(operation(f,2,'claim'))).allowed,true);
  assert.equal((await f.broker.authorizeOperation(operation(f,2,'publish'))).allowed,true);
  f.authorize(async()=>({allowed:false,reason:'factory_paused'}));
  assert.deepEqual(await f.broker.authorizeOperation(operation(f,3,'claim')),{allowed:false,reason:'factory_paused'});
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);assert.equal(f.starts,1);
});

test('later operations require consumed start authority and exact monotonic sequences across restart',async()=>{
  const unconsumed=fixture();unconsumed.skipConsumption();await unconsumed.broker.offerPrepared(unconsumed.run,unconsumed.binding.context_sha256);
  assert.deepEqual(await unconsumed.broker.authorizeOperation(operation(unconsumed)),{allowed:false,reason:'invalid_operation'});
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const results=await Promise.all([f.broker.authorizeOperation(operation(f)),f.broker.authorizeOperation(operation(f))]);
  assert.equal(results.filter(r=>r.allowed).length,1);
  const granted=results.find(r=>r.allowed)!;
  if(granted.allowed)assert.equal(Date.parse(granted.expires_at)-Date.parse(granted.authorized_at),10000);
  assert.deepEqual(await f.reload().authorizeOperation(operation(f)),{allowed:false,reason:'invalid_operation'});
  assert.deepEqual(await f.broker.authorizeOperation(operation(f,3)),{allowed:false,reason:'invalid_operation'});
  assert.equal((await f.broker.authorizeOperation(operation(f,2,'publish'))).allowed,true);
  f.advance(); // The original reservation's start-offer expiry is not a running job's lifetime.
  assert.equal((await f.reload().authorizeOperation(operation(f,3))).allowed,true);
  assert.equal(f.starts,1);assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('later authority is fresh and denial never consumes an operation sequence or releases ownership',async()=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  for(const reason of ['factory_paused','policy_changed','budget_held','controller_changed','authority_unavailable'] as const){
    f.authorize(async()=>({allowed:false,reason}));
    assert.deepEqual(await f.broker.authorizeOperation(operation(f)),{allowed:false,reason});
    assert.equal(JSON.parse(readFileSync(join(f.runPath,'broker.json'),'utf8')).last_operation,undefined);
  }
  f.authorize(async()=>({allowed:true}));
  assert.equal((await f.broker.authorizeOperation(operation(f))).allowed,true);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('ownership changing during a later check cannot deliver permission',async()=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.authorize(async()=>{
    await f.claims.completeNative('central','gah','#1525',f.binding,async()=>f.ack);
    await f.claims.acquire('replacement','gah','#1525');return {allowed:true};
  });
  assert.deepEqual(await f.broker.authorizeOperation(operation(f)),{allowed:false,reason:'claim_lost'});
  assert.equal(f.claims.getLease('gah','#1525')?.node_id,'replacement');
});

test('uncertain later-permission commit never returns permission or allows replay',async t=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const rename=fs.promises.rename;
  t.mock.method(fs.promises,'rename',async(source:fs.PathLike,destination:fs.PathLike)=>{
    await rename(source,destination);if(String(destination)===join(f.runPath,'broker.json'))throw Error('Injected operation sync uncertainty');
  });syncBuiltinESMExports();
  try {assert.deepEqual(await f.broker.authorizeOperation(operation(f)),{allowed:false,reason:'authority_unavailable'});}
  finally {t.mock.restoreAll();syncBuiltinESMExports();}
  assert.deepEqual(await f.reload().authorizeOperation(operation(f)),{allowed:false,reason:'invalid_operation'});
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('terminal or forged later operations cannot obtain permission',async()=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  for(const changes of [{node_id:'other'},{context_sha256:'f'.repeat(64)},{reservation_id:'other'},{sequence:0},{sequence:1.5},{purpose:'shell'}]){
    assert.equal((await f.broker.authorizeOperation({...operation(f),...changes} as NativeOperationRequest)).allowed,false);
  }
  f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  await f.broker.reconcile(f.run);
  assert.deepEqual(await f.broker.authorizeOperation(operation(f)),{allowed:false,reason:'invalid_operation'});
});

test('later HTTP checks require service ownership, exact input and continuing profile membership',async()=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  let registered=true;const endpoint=await grantEndpoint(f.broker,()=>registered?{profiles:['gah']}:undefined);
  try {
    assert.equal((await endpoint.operation(operation(f),false)).status,403);
    assert.equal((await endpoint.operation({...operation(f),command:'arbitrary'})).status,400);
    registered=false;assert.equal((await endpoint.operation(operation(f))).status,403);
    registered=true;
    f.authorize(async()=>{registered=false;return {allowed:true};});
    assert.equal((await endpoint.operation(operation(f))).status,403);
    registered=true;f.authorize(async()=>({allowed:true}));
    assert.equal((await endpoint.operation(operation(f))).status,409);
    assert.equal((await endpoint.operation(operation(f,2,'publish'))).status,200);
  } finally {await endpoint.close();}
});

test('lost start acknowledgement, expiry, restart and stale ready observations never cause another launch', async () => {
  const f = fixture(); f.failStart();
  assert.equal((await f.broker.offerPrepared(f.run, f.binding.context_sha256)).phase, 'reconciling');
  f.advance(); f.reload();
  assert.equal((await f.broker.offerPrepared(f.run, f.binding.context_sha256)).phase, 'reconciling');
  assert.equal(f.stages, 1); assert.equal(f.starts, 1);
  await assert.rejects(f.claims.acquire('another','gah','#1525'), ClaimConflictError);
  assert.equal(readFileSync(join(f.runPath,'broker.json'),'utf8').includes('PRIVATE_START_TOKEN'), false);
});

test('lost staging acknowledgement and an absent worker preserve ownership without re-offering', async () => {
  const f = fixture(); f.failStage();
  await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  f.observe({ ...f.binding, state: 'unknown' }); f.reload();
  assert.equal((await f.broker.reconcile(f.run)).phase, 'reconciling');
  assert.equal(f.stages,1); assert.equal(f.starts,0);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('denied authority or invalid host reservations cannot issue a start grant', async () => {
  for (const kind of ['denied','expired','wrong-context','malformed-id'] as const) {
    const f = fixture();
    if (kind==='denied') f.authorize(async () => ({allowed:false,reason:'budget_held'}));
    else f.observe({...f.binding,state:'ready',reservation:{...f.binding,id:kind==='malformed-id'?'bad\nreservation':'reservation',context_sha256:kind==='wrong-context'?'c'.repeat(64):f.binding.context_sha256,expires_at:kind==='expired'?'2026-11-06T18:00:00Z':'2026-11-06T19:00:20Z'}});
    assert.equal((await f.broker.offerPrepared(f.run,f.binding.context_sha256)).phase,kind==='denied'?'cancelled':'reconciling');
    assert.equal(f.starts,0); assert.equal(f.releases,kind==='denied'?1:0);
    assert.equal(!!f.claims.getLease('gah','#1525')?.native_handoff,kind!=='denied');
  }
});

test('lost unused-release replies retain the claim and retry only cancellation after reload',async()=>{
  const f=fixture(); f.authorize(async()=>({allowed:false,reason:'factory_paused'}));
  f.cancel(async()=>{throw Error('PRIVATE_CANCELLATION_TOKEN');});
  const pending=await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  assert.equal(pending.phase,'cancelling');assert.equal(pending.reservation_release?.reason,'worker_release_unconfirmed');
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  f.authorize(async()=>{throw Error('Cancellation cannot request new permission');});
  f.observe({...f.binding,state:'ready',reservation:{...f.binding,id:'replacement',expires_at:'2026-11-06T19:00:20Z'}});
  f.cancel(async proof=>{assert.equal(proof.reservation_id,'reservation');return proof;});
  const done=await f.reload().reconcile(f.run);
  assert.equal(done.phase,'cancelled');assert.equal(done.reservation_release?.proof?.capacity_released,true);
  assert.equal(done.acknowledgement,undefined);assert.equal(f.claims.getLease('gah','#1525'),undefined);
  assert.equal((await f.broker.offerPrepared(f.run,f.binding.context_sha256)).phase,'cancelled');
  assert.equal(f.releases,2);assert.equal(f.stages,1);assert.equal(f.starts,0);assert.equal(f.imports,0);
  assert.ok(existsSync(join(f.context,'history-0000.jsonl')));
  assert.equal(JSON.stringify(done).includes('PRIVATE_'),false);
});

test('unused reservation retirement requires exact proof of physical release and no start',async()=>{
  for(const changes of [{run_id:randomUUID()},{node_id:'other'},{context_sha256:'f'.repeat(64)},
    {reservation_id:'other'},{capacity_released:false},{dispatch_started:true},{dispatch_started:undefined}]) {
    const f=fixture();f.authorize(async()=>({allowed:false,reason:'budget_held'}));
    f.cancel(async proof=>({...proof,...changes}) as NativeReservationRelease);
    const pending=await f.broker.offerPrepared(f.run,f.binding.context_sha256);
    assert.equal(pending.phase,'cancelling');assert.equal(pending.reservation_release?.reason,'worker_release_mismatch');
    assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
    f.cancel(async proof=>proof);
    assert.equal((await f.reload().reconcile(f.run)).phase,'cancelled');
    assert.equal(f.claims.getLease('gah','#1525'),undefined);assert.equal(f.starts,0);assert.equal(f.imports,0);
  }
});

test('cancellation intent and proof persistence failures preserve the original claim until reload',async t=>{
  for(const phase of ['intent','proof']) {
    const f=fixture();f.authorize(async()=>({allowed:false,reason:'factory_paused'}));
    const rename=fs.promises.rename;
    t.mock.method(fs.promises,'rename',async(source:fs.PathLike,destination:fs.PathLike)=>{
      await rename(source,destination);
      if(String(destination)===join(f.runPath,'broker.json')) {
        const journal=JSON.parse(readFileSync(destination,'utf8'));
        if(journal.phase==='cancelling' && (phase==='intent' || !!journal.reservation_release?.proof)) throw Error('Fixture cancellation sync failure');
      }
    });
    syncBuiltinESMExports();
    try {await assert.rejects(f.broker.offerPrepared(f.run,f.binding.context_sha256),/persistence is uncertain/);}
    finally {t.mock.restoreAll();syncBuiltinESMExports();}
    assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
    assert.equal(f.releases,phase==='intent'?0:1);
    assert.equal((await f.reload().reconcile(f.run)).phase,'cancelled');
    assert.equal(f.claims.getLease('gah','#1525'),undefined);assert.equal(f.releases,1);assert.equal(f.starts,0);assert.equal(f.imports,0);
  }
});

test('unused release cannot clear a running claim or a newer work owner',async()=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const proof={...f.binding,reservation_id:'reservation',capacity_released:true,dispatch_started:false};
  await assert.rejects(f.claims.cancelNativeReservation('central','gah','#1525',f.binding,'reservation',proof),/canonical result reconciliation/);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  const cancelled=fixture();cancelled.authorize(async()=>({allowed:false,reason:'factory_paused'}));
  cancelled.cancel(async proof=>{
    await cancelled.claims.cancelNativeReservation('central','gah','#1525',cancelled.binding,'reservation',proof);
    await cancelled.claims.acquire('replacement','gah','#1525');return proof;
  });
  assert.equal((await cancelled.broker.offerPrepared(cancelled.run,cancelled.binding.context_sha256)).phase,'cancelled');
  assert.equal(cancelled.claims.getLease('gah','#1525')?.node_id,'replacement');
  assert.equal((await cancelled.reload().reconcile(cancelled.run)).phase,'cancelled');
  assert.equal(cancelled.claims.getLease('gah','#1525')?.node_id,'replacement');
});

test('an observation deadline leaves the exact stage intent held and never repeats it', async () => {
  const f=fixture(); f.hangStage();
  assert.equal((await f.broker.offerPrepared(f.run,f.binding.context_sha256)).phase,'reconciling');
  f.observe({...f.binding,state:'unknown'}); f.reload();
  await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  assert.equal(f.stages,1); assert.equal(f.starts,0);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('a missing journal cannot recreate a held run after a lost start acknowledgement', async () => {
  const f=fixture(); f.failStart(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  unlinkSync(join(f.runPath,'broker.json')); f.reload();
  await assert.rejects(f.broker.offerPrepared(f.run,f.binding.context_sha256),/ownership exists without its broker journal/);
  assert.equal(f.stages,1); assert.equal(f.starts,1);
});

test('capacity wait does not request authority or start; a later fresh reservation can proceed', async () => {
  const f = fixture(); let authorityCalls=0;
  f.observe({ ...f.binding,state:'waiting_capacity' });
  assert.equal((await f.broker.offerPrepared(f.run,f.binding.context_sha256)).phase,'waiting_capacity');
  f.authorize(async () => { authorityCalls++; return { allowed:false,reason:'factory_paused' }; });
  assert.equal(authorityCalls,0); assert.equal(f.starts,0);
  f.observe({ ...f.binding,state:'ready',reservation:{ ...f.binding,id:'new-reservation',expires_at:'2026-11-06T19:00:20Z' } });
  await f.broker.reconcile(f.run); assert.equal(authorityCalls,1); assert.equal(f.starts,0);
});

test('canonical import failure retains spooled result and ownership until replay succeeds', async () => {
  const f = fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.failImport(); f.observe({ ...f.binding,state:'terminal',receipt_json:'{"fixture":"result"}' });
  assert.equal((await f.broker.reconcile(f.run)).phase,'result_pending');
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  f.recoverImport(); f.failObserve(); f.reload();
  assert.equal((await f.broker.reconcile(f.run)).phase,'terminal');
  assert.equal(f.claims.getLease('gah','#1525'),undefined);
  assert.equal(existsSync(join(f.context,'history-0000.jsonl')),false);
  assert.equal(existsSync(join(f.context,'binding.json')),true);
  assert.equal((await f.broker.offerPrepared(f.run,f.binding.context_sha256)).phase,'terminal');
  assert.equal(f.starts,1); assert.equal(f.stages,1);
});

test('a terminal receipt before start can reconcile preflight failure but never restart that run', async () => {
  const f = fixture(); f.failImport(); f.observe({ ...f.binding,state:'terminal',receipt_json:'{"preflight":"failed"}' });
  await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.observe({ ...f.binding,state:'ready',reservation:{ ...f.binding,id:'reservation',expires_at:'2026-11-06T19:00:20Z' } });
  await f.broker.reconcile(f.run);
  assert.equal(f.starts,0); assert.equal(f.imports,2);
});

test('changed manifest-bound controls or binding metadata cannot reuse a prepared run', async () => {
  const f = fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  writeFileSync(join(f.context,'request.json'),JSON.stringify({ args:{...f.request.args,model:'other-model'} }),{mode:0o600});
  await assert.rejects(f.broker.offerPrepared(f.run,f.binding.context_sha256), /request or policy changed/);
  assert.equal(f.starts,1); assert.equal(f.stages,1);
});

test('stale running observations cannot postpone a saved terminal result', async () => {
  const f = fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.failImport(); f.observe({ ...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}' });
  assert.equal((await f.broker.reconcile(f.run)).phase,'result_pending');
  f.recoverImport(); f.observe({ ...f.binding,state:'running' }); f.reload();
  assert.equal((await f.broker.reconcile(f.run)).phase,'terminal');
  assert.equal(f.starts,1); assert.equal(f.claims.getLease('gah','#1525'),undefined);
});

test('a mismatched canonical context acknowledgement retains ownership', async () => {
  const f = fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.ack.context_sha256 = 'c'.repeat(64);
  f.observe({ ...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}' });
  assert.equal((await f.broker.reconcile(f.run)).phase,'result_pending');
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  assert.equal(existsSync(join(f.context,'history-0000.jsonl')),true);
});

test('terminal reconciliation retries deferred history cleanup without importing or starting again', async () => {
  const f = fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const history = join(f.context,'history-0000.jsonl');
  // A directory in place of a history file must never be removed recursively.
  unlinkSync(history); mkdirSync(history,{ mode:0o700 });
  f.observe({ ...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}' });
  const done = await f.broker.reconcile(f.run);
  assert.equal(done.phase,'terminal'); assert.equal(done.reason,'history_cleanup_pending');
  const journal = JSON.parse(readFileSync(join(f.runPath,'broker.json'),'utf8'));
  assert.equal(journal.history_cleaned,false);
  // Simulate the operator resolving the invalid path without another job run.
  const { rmdirSync } = await import('node:fs'); rmdirSync(history);
  assert.equal((await f.reload().reconcile(f.run)).reason,undefined);
  assert.equal(JSON.parse(readFileSync(join(f.runPath,'broker.json'),'utf8')).history_cleaned,true);
  assert.equal(f.imports,1); assert.equal(f.starts,1);
});

test('an uncertain committed stage intent latches the broker and reload never repeats stage', async t => {
  const f=fixture(); const rename=fs.promises.rename; let writes=0;
  t.mock.method(fs.promises,'rename',async(source: fs.PathLike,destination: fs.PathLike)=>{
    await rename(source,destination);
    if (String(destination)===join(f.runPath,'broker.json') && ++writes===3) throw Error('Injected post-rename failure');
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.broker.offerPrepared(f.run,f.binding.context_sha256),/post-rename failure/);
    await assert.rejects(f.broker.reconcile(f.run),/persistence is uncertain/);
    assert.equal(f.stages,0); assert.equal(f.starts,0);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  f.observe({...f.binding,state:'unknown'}); f.reload();
  assert.equal((await f.broker.offerPrepared(f.run,f.binding.context_sha256)).phase,'reconciling');
  assert.equal(f.stages,0); assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('uncertain receipt persistence retains ownership and reload recovers the same result', async t => {
  const f=fixture(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.observe({...f.binding,state:'terminal',receipt_json:'{"fixture":"finished"}'});
  const rename=fs.promises.rename;
  t.mock.method(fs.promises,'rename',async(source: fs.PathLike,destination: fs.PathLike)=>{
    await rename(source,destination);
    if (/receipt-[a-f0-9]{64}\.json$/.test(String(destination))) throw Error('Injected receipt sync failure');
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.broker.reconcile(f.run),/persistence is uncertain/);
    assert.equal(f.imports,0); assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal((await f.reload().reconcile(f.run)).phase,'terminal');
  assert.equal(f.imports,1); assert.equal(f.starts,1);
});

test('concurrent consumption and cold replay can authorize a grant only once', async () => {
  const f=fixture(); f.failStart(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const grant=f.grant;
  const consumed=await Promise.all([f.broker.consumeStartGrant(grant),f.broker.consumeStartGrant(grant)]);
  assert.equal(consumed.filter(result=>result.allowed).length,1);
  assert.ok(f.broker.get(f.run).grant_consumed_at);
  assert.deepEqual(await f.reload().consumeStartGrant(grant),{allowed:false,reason:'already_consumed'});
  await f.broker.reconcile(f.run);
  assert.equal(f.starts,1); assert.equal(f.stages,1);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  assert.equal(readFileSync(join(f.runPath,'broker.json'),'utf8').includes(grant.token),false);
});

test('forged identity, reservation, expiry or token cannot consume a grant, and expired grants stay held', async () => {
  const f=fixture(); f.failStart(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const grant=f.grant;
  for(const changes of [{node_id:'other'},{context_sha256:'b'.repeat(64)},{reservation_id:'other'},{expires_at:'2026-11-06T19:00:11Z'},{token:'0'.repeat(64)}]) {
    assert.deepEqual(await f.broker.consumeStartGrant({...grant,...changes}),{allowed:false,reason:'invalid_grant'});
  }
  assert.equal(f.broker.get(f.run).grant_consumed_at,undefined);
  f.advance(); f.reload();
  assert.deepEqual(await f.broker.consumeStartGrant(grant),{allowed:false,reason:'expired'});
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('consuming a start rechecks the route and never rebuilds the queue', async () => {
  // The selection check is the slow one. It passed before the start was
  // offered; if consumption ran it again, a slow provider would outlast the
  // grant and no start could ever be used.
  const f=fixture(); f.failStart(); let selections=0;
  f.select(async()=>{selections++; if(selections>1) return new Promise<NativeAuthorization>(()=>undefined); return {allowed:true};});
  await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  assert.equal(selections,1);
  assert.equal((await f.broker.consumeStartGrant(f.grant)).allowed,true);
  assert.equal(selections,1);
});

test('a selection check slower than an observation still leads to an offered start', async () => {
  // Observations get 200 ms here and the selection check takes three times
  // that. Under one shared deadline the check timed out and nothing started.
  const f=fixture(); f.deadlines(200,5000); f.failStart();
  f.select(async()=>{await new Promise(resolve=>setTimeout(resolve,600)); return {allowed:true};});
  await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  assert.equal(f.starts,1);
});

test('authority revoked between offer and consumption cannot authorize execution', async () => {
  const f=fixture(); f.failStart(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.authorize(async()=>({allowed:false,reason:'factory_paused'}));
  assert.deepEqual(await f.broker.consumeStartGrant(f.grant),{allowed:false,reason:'factory_paused'});
  assert.equal(f.broker.get(f.run).grant_consumed_at,undefined);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('a grant expiring during the fresh check cannot be consumed or release its ownership',async()=>{
  const f=fixture();f.failStart();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.authorize(async()=>{f.advance();return {allowed:true};});
  assert.deepEqual(await f.broker.consumeStartGrant(f.grant),{allowed:false,reason:'expired'});
  assert.equal(f.broker.get(f.run).grant_consumed_at,undefined);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('an authority timeout during consumption neither burns permission nor keeps an in-memory consumer', async () => {
  const f=fixture(); f.failStart(); await f.broker.offerPrepared(f.run,f.binding.context_sha256); f.shortDeadline();
  f.authorize(()=>new Promise(()=>undefined));
  assert.deepEqual(await f.broker.consumeStartGrant(f.grant),{allowed:false,reason:'authority_unavailable'});
  assert.equal(f.broker.get(f.run).grant_consumed_at,undefined);
  f.authorize(async()=>({allowed:true}));
  assert.equal((await f.broker.consumeStartGrant(f.grant)).allowed,true);
});

test('claim replacement during asynchronous authority checks refuses consumption and preserves the new owner', async () => {
  const f=fixture(); f.failStart(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  f.authorize(async()=>{
    await f.claims.completeNative('central','gah','#1525',f.binding,async()=>f.ack);
    await f.claims.acquire('new-owner','gah','#1525');
    return {allowed:true};
  });
  assert.deepEqual(await f.broker.consumeStartGrant(f.grant),{allowed:false,reason:'claim_lost'});
  assert.equal(f.broker.get(f.run).grant_consumed_at,undefined);
  assert.equal(f.claims.getLease('gah','#1525')?.node_id,'new-owner');
});

test('an uncertain consumed-grant commit never returns permission and cold reload refuses replay', async t => {
  const f=fixture(); f.failStart(); await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const grant=f.grant,rename=fs.promises.rename;
  t.mock.method(fs.promises,'rename',async(source: fs.PathLike,destination: fs.PathLike)=>{
    await rename(source,destination);
    if(String(destination)===join(f.runPath,'broker.json'))throw Error('Injected consumed grant sync failure');
  });syncBuiltinESMExports();
  try {
    assert.deepEqual(await f.broker.consumeStartGrant(grant),{allowed:false,reason:'authority_unavailable'});
    assert.throws(()=>f.broker.get(f.run),/persistence is uncertain/);
  } finally {t.mock.restoreAll();syncBuiltinESMExports();}
  assert.deepEqual(await f.reload().consumeStartGrant(grant),{allowed:false,reason:'already_consumed'});
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('a worker running observation without durable grant consumption remains unconfirmed', async () => {
  const f=fixture();f.skipConsumption();
  const result=await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  assert.equal(result.phase,'reconciling');assert.equal(result.reason,'execution_without_start_authority');
  assert.equal(result.grant_consumed_at,undefined);
  assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
});

test('HTTP consumption requires owner service auth and current registered profile membership', async()=>{
  const f=fixture();f.failStart();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  let registered=true,declared=true;
  const endpoint=await grantEndpoint(f.broker,id=>registered && id==='worker'?{profiles:declared?['gah']:[]}:undefined);
  const {post}=endpoint;
  try {
    const grant=f.grant;
    assert.equal((await post(grant,false)).status,403);
    assert.equal((await post({...grant,contextDirectory:'/untrusted'})).status,400);
    registered=false;assert.equal((await post(grant)).status,403);
    registered=true;declared=false;assert.equal((await post(grant)).status,403);
    assert.equal(f.broker.get(f.run).grant_consumed_at,undefined);
    declared=true;
    const consumed=await post(grant);assert.equal(consumed.status,200);
    const receipt=await consumed.json() as Record<string,unknown>;assert.equal(receipt.allowed,true);assert.equal(receipt.token,undefined);
    const replay=await post(grant);assert.equal(replay.status,409);assert.equal((await replay.json() as Record<string,unknown>).reason,'already_consumed');
    assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  } finally {await endpoint.close();}
});

test('registry revocation during a grant check never delivers permission or allows replay',async()=>{
  const f=fixture();f.failStart();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  let registered=true;
  const endpoint=await grantEndpoint(f.broker,()=>registered?{profiles:['gah']}:undefined);
  try {
    f.authorize(async()=>{registered=false;return {allowed:true};});
    assert.equal((await endpoint.post(f.grant)).status,403);
    assert.ok(f.broker.get(f.run).grant_consumed_at);
    registered=true;assert.equal((await endpoint.post(f.grant)).status,409);
    assert.ok(f.claims.getLease('gah','#1525')?.native_handoff);
  } finally {await endpoint.close();}
});

test('release acknowledgement requires exact durable canonical import and survives expiry/restart/pause',async()=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const receipt='{"fixture":"terminal"}';
  const request={run_id:f.run,node_id:f.binding.node_id,context_sha256:f.binding.context_sha256,
    reservation_id:f.grant.reservation_id,receipt_sha256:hash(receipt)};
  assert.deepEqual(await f.broker.acknowledgeResult(request),{allowed:false,reason:'result_pending'});
  f.failImport();f.observe({...f.binding,state:'terminal',receipt_json:receipt});
  assert.equal((await f.broker.reconcile(f.run)).phase,'result_pending');
  assert.deepEqual(await f.broker.acknowledgeResult(request),{allowed:false,reason:'result_pending'});
  f.recoverImport();assert.equal((await f.reload().reconcile(f.run)).phase,'terminal');
  const expected=await f.broker.acknowledgeResult(request);assert.equal(expected.allowed,true);
  f.advance();f.authorize(async()=>({allowed:false,reason:'factory_paused'}));
  assert.deepEqual(await f.reload().acknowledgeResult(request),expected);
  for(const key of ['node_id','context_sha256','reservation_id','receipt_sha256'] as const){
    assert.deepEqual(await f.broker.acknowledgeResult({...request,[key]:key.endsWith('sha256')?'f'.repeat(64):'wrong'}),
      {allowed:false,reason:'invalid_acknowledgement'});
  }
  assert.equal(f.starts,1);assert.equal(f.releases,0);assert.equal(f.imports,2);
});

test('acknowledgement endpoint is owner-only, strictly scoped and checks current worker membership',async()=>{
  const f=fixture();await f.broker.offerPrepared(f.run,f.binding.context_sha256);
  const receipt='{"fixture":"terminal"}';
  const request={run_id:f.run,node_id:f.binding.node_id,context_sha256:f.binding.context_sha256,
    reservation_id:f.grant.reservation_id,receipt_sha256:hash(receipt)};
  let registered=true;
  const endpoint=await grantEndpoint(f.broker,()=>({profiles:registered?['gah']:[]}));
  try{
    assert.equal((await endpoint.acknowledgement(request,false)).status,403);
    assert.equal((await endpoint.acknowledgement({...request,command:'release'})).status,400);
    assert.equal((await endpoint.acknowledgement(request)).status,409);
    f.observe({...f.binding,state:'terminal',receipt_json:receipt});await f.broker.reconcile(f.run);
    const response=await endpoint.acknowledgement(request);assert.equal(response.status,200);
    const result=await response.json() as {allowed:boolean;acknowledgement:NativeResultAcknowledgement};
    assert.equal(result.allowed,true);assert.equal(result.acknowledgement.receipt_sha256,hash(receipt));
    registered=false;assert.equal((await endpoint.acknowledgement(request)).status,403);
    registered=true;assert.equal((await endpoint.acknowledgement({...request,receipt_sha256:'f'.repeat(64)})).status,409);
  }finally{await endpoint.close();}
});

/** Hold the journal write whose new contents match until `release`; the disk keeps the previous journal meanwhile. */
function holdJournal(f: ReturnType<typeof fixture>, t: { mock: { method: typeof test.mock.method } }, match: (journal: Record<string, unknown>) => boolean) {
  const rename = fs.promises.rename; let release!: () => void; let reached!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; }); const held = new Promise<void>(resolve => { reached = resolve; });
  t.mock.method(fs.promises, 'rename', async (source: fs.PathLike, destination: fs.PathLike) => {
    if (String(destination) === join(f.runPath, 'broker.json') && match(JSON.parse(readFileSync(source, 'utf8')))) { reached(); await released; }
    return rename(source, destination);
  });
  syncBuiltinESMExports();
  return { held, release };
}
const journalOnDisk = (f: ReturnType<typeof fixture>) => JSON.parse(readFileSync(join(f.runPath, 'broker.json'), 'utf8'));
const settledBy = <T>(promise: Promise<T>, ms: number) => Promise.race([promise.then(() => 'settled'), delay(ms).then(() => 'waiting')]);

test('an operation permission is not delivered when termination is observed during its commit', async t => {
  const f = fixture(); await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const gate = holdJournal(f, t, journal => !!journal.last_operation);
  try {
    const permission = f.broker.authorizeOperation(operation(f));
    await gate.held;
    f.observe({ ...f.binding, state: 'terminal', receipt_json: '{"fixture":"finished"}' });
    const reconciled = f.broker.reconcile(f.run);
    await delay(50); gate.release();
    assert.deepEqual(await permission, { allowed: false, reason: 'invalid_operation' });
    await reconciled;
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(journalOnDisk(f).last_operation.sequence, 1, 'the refused sequence stays burned');
  assert.deepEqual(await f.broker.authorizeOperation(operation(f)), { allowed: false, reason: 'invalid_operation' });
});

test('a start grant is not delivered when termination is observed during its consumption commit', async t => {
  const f = fixture(); f.failStart(); await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const gate = holdJournal(f, t, journal => !!(journal.start_grant as { consumed_at?: string } | undefined)?.consumed_at);
  try {
    const consumed = f.broker.consumeStartGrant(f.grant);
    await gate.held;
    f.observe({ ...f.binding, state: 'terminal', receipt_json: '{"fixture":"finished"}' });
    const reconciled = f.broker.reconcile(f.run);
    await delay(50); gate.release();
    assert.equal((await consumed).allowed, false);
    await reconciled;
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(journalOnDisk(f).start_grant.consumed_at, 'the refused grant stays consumed');
});

test('run status reports only durable journal states', async t => {
  const f = fixture(); await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const gate = holdJournal(f, t, journal => journal.phase === 'terminal');
  f.observe({ ...f.binding, state: 'terminal', receipt_json: '{"fixture":"finished"}' });
  try {
    const reconciled = f.broker.reconcile(f.run);
    await gate.held;
    assert.equal(f.broker.get(f.run).phase, 'result_pending', 'a terminal phase still in flight is not reported');
    gate.release(); await reconciled;
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(f.broker.get(f.run).phase, 'terminal');
});

test('a reconciliation commit in flight keeps the run readable', async t => {
  const f = fixture(); f.failStage();
  const gate = holdJournal(f, t, journal => journal.phase === 'reconciling');
  try {
    const offered = f.broker.offerPrepared(f.run, f.binding.context_sha256);
    await gate.held;
    assert.equal(f.broker.get(f.run).phase, 'stage_offered');
    // acknowledgeResult reads the newest (in-flight) journal.
    assert.deepEqual(await settledBy(f.broker.acknowledgeResult({ run_id: f.run, node_id: f.binding.node_id, context_sha256: f.binding.context_sha256,
      reservation_id: 'reservation', receipt_sha256: 'b'.repeat(64) }).then(result => assert.deepEqual(result, { allowed: false, reason: 'invalid_acknowledgement' })), 1000), 'settled');
    gate.release(); assert.equal((await offered).phase, 'reconciling');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('a result acknowledgement waits until the terminal record is durable', async t => {
  const f = fixture(); await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const receipt = '{"fixture":"finished"}';
  const gate = holdJournal(f, t, journal => journal.phase === 'terminal');
  f.observe({ ...f.binding, state: 'terminal', receipt_json: receipt });
  try {
    const reconciled = f.broker.reconcile(f.run);
    await gate.held;
    const reply = f.broker.acknowledgeResult({ run_id: f.run, node_id: f.binding.node_id, context_sha256: f.binding.context_sha256,
      reservation_id: f.grant.reservation_id, receipt_sha256: hash(receipt) });
    assert.equal(await settledBy(reply, 50), 'waiting', 'the worker would delete its result before central has it');
    gate.release();
    assert.equal((await reply).allowed, true);
    await reconciled;
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('a journal update made during an in-flight consumption commit keeps the consumption', async t => {
  const f = fixture(); f.failStart(); await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const gate = holdJournal(f, t, journal => !!(journal.start_grant as { consumed_at?: string } | undefined)?.consumed_at);
  try {
    const consumed = f.broker.consumeStartGrant(f.grant);
    await gate.held;
    f.observe({ ...f.binding, state: 'unknown' });
    const reconciled = f.broker.reconcile(f.run);
    await delay(50); gate.release();
    assert.equal((await consumed).allowed, true);
    assert.equal((await reconciled).phase, 'reconciling');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.ok(journalOnDisk(f).start_grant.consumed_at, 'the later update kept the consumption record');
  assert.deepEqual(await f.reload().consumeStartGrant(f.grant), { allowed: false, reason: 'already_consumed' });
});

test('run status keeps the previous journal until the new one survives its directory flush', async t => {
  const f = fixture(); await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const probe = await fs.promises.open(f.runPath, 'r');
  const handle = Object.getPrototypeOf(probe) as FileHandle; await probe.close();
  const sync = handle.sync; let release!: () => void; let reached!: () => void;
  const released = new Promise<void>(resolve => { release = resolve; }); const held = new Promise<void>(resolve => { reached = resolve; });
  t.mock.method(handle, 'sync', async function (this: FileHandle) {
    if ((await this.stat()).isDirectory() && journalOnDisk(f).phase === 'terminal') { reached(); await released; }
    return sync.call(this);
  });
  f.observe({ ...f.binding, state: 'terminal', receipt_json: '{"fixture":"finished"}' });
  try {
    const reconciled = f.broker.reconcile(f.run);
    await held;
    assert.equal(journalOnDisk(f).phase, 'terminal', 'renamed, not yet durable');
    assert.equal(f.broker.get(f.run).phase, 'result_pending', 'callers decide only from a durable journal');
    release(); await reconciled;
  } finally { release(); t.mock.restoreAll(); }
  assert.equal(f.broker.get(f.run).phase, 'terminal');
});

test('the start token is not sent when the claim is lost while the start intent commits', async t => {
  const f = fixture();
  const gate = holdJournal(f, t, journal => journal.phase === 'start_offered');
  try {
    const offered = f.broker.offerPrepared(f.run, f.binding.context_sha256);
    await gate.held;
    await f.claims.completeNative('central', 'gah', '#1525', f.binding, async () => f.ack);
    gate.release();
    assert.equal((await offered).phase, 'reconciling');
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
  assert.equal(f.starts, 0, 'transport.start never received the token');
  assert.equal(journalOnDisk(f).start_offered, true, 'the intent stays for reconciliation');
});

test('a restart removes old temporary journal files left by a stop', async () => {
  const f = fixture(); await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const old = join(f.runPath, 'broker.json.1.abcdef.tmp'); const fresh = join(f.runPath, 'broker.json.2.abcdef.tmp');
  writeFileSync(old, '{"torn":'); writeFileSync(fresh, '{"live":');
  const hours = new Date(Date.now() - 2 * 60 * 60 * 1000); fs.utimesSync(old, hours, hours);
  f.reload();
  assert.equal(existsSync(old), false); assert.equal(existsSync(fresh), true);
});

// Draining closes durable writes for the rest of this process, so this test runs last.
test('once shutdown starts, the broker admits no new dispatch work', async () => {
  const f = fixture(); await f.broker.offerPrepared(f.run, f.binding.context_sha256);
  const starting = fixture(); starting.failStart(); await starting.broker.offerPrepared(starting.run, starting.binding.context_sha256);
  const other = fixture();
  assert.equal(await drainDurableWork(5000), true);
  assert.deepEqual(await starting.broker.consumeStartGrant(starting.grant), { allowed: false, reason: 'authority_unavailable' });
  assert.equal(journalOnDisk(starting).start_grant.consumed_at, undefined, 'no consumption was recorded');
  assert.deepEqual(await f.broker.authorizeOperation(operation(f)), { allowed: false, reason: 'authority_unavailable' });
  await assert.rejects(f.broker.reconcile(f.run));
  await assert.rejects(other.broker.offerPrepared(other.run, other.binding.context_sha256));
  assert.equal(journalOnDisk(f).last_operation, undefined, 'no permission was recorded');
  assert.equal(other.stages, 0);
});
