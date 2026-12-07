import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash,randomUUID } from 'node:crypto';
import { mkdtempSync,mkdirSync,chmodSync,readFileSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { NativeWorkerCatalog,ProfileSummary,RegisteredNode } from '@git-agent-harness/contracts';
import { NativeDispatchProducer } from './nativeDispatchProducer.js';
import { NativeDispatchBroker,type NativeDispatchBinding,type NativeStartGrant } from './nativeDispatchBroker.js';
import { ClaimsService } from './claimsService.js';
import { drainDurableWork } from './atomicFile.js';
import type { NativeWorkerHttpTransport } from './nativeWorkerTransport.js';
import { NativeRouteRefusalError } from './gahCli.js';
import type { HumanRequiredReasonCode,RemediationPlan } from '@git-agent-harness/contracts';

type RefusalMode='same'|'mixed'|'capacity_and_approval'|'approval_and_unready'|'disabled_and_approval';
function fixture() {
  const root=mkdtempSync(join(tmpdir(),'gah-native-producer-'));chmodSync(root,0o700);
  const claimsPath=join(root,'claims.json');let claims=new ClaimsService(claimsPath);
  const request={args:{profile:'test',work_id:'#1',run_id:randomUUID(),mode:'fix',backend:'auto',retries:2,dispatch_reason:'initial'}};
  let plans=0,preparations=0,stages=0,starts=0,failPreparation=false,loseReply=false;
  let routeRefusal:RefusalMode|undefined;
  let catalogFails=false,denyStart=false,releaseFails=false;
  const workers=[{node_id:'worker-a',profiles:['test']},{node_id:'worker-b',profiles:['test']}] as RegisteredNode[];
  const transport={async catalog(scope:{node_id:string;profile:string;repo_id:string;repo:string}):Promise<NativeWorkerCatalog>{
    if(catalogFails&&scope.node_id==='worker-a') throw Error('The operation was aborted due to timeout');
    return {protocol:1,...scope,instances:[{backend_instance:'codex',logical_backend:'codex',enabled:true,executable_ready:true,auth_ready:null,supported_models:['fixture-model']}]};
  }} as unknown as NativeWorkerHttpTransport;
  let broker:NativeDispatchBroker;
  const deps=()=>({root,centralUrl:'https://central.invalid',coordinatorNodeId:'central',claims,
    transport:{async stage(binding:NativeDispatchBinding){stages++;return {...binding,state:'ready' as const,reservation:{...binding,id:'a'.repeat(32),expires_at:new Date(Date.now()+20000).toISOString()}};},
      async start(binding:NativeDispatchBinding,grant:NativeStartGrant){starts++;assert.equal((await broker.consumeStartGrant(grant)).allowed,true);return {...binding,state:'running' as const};},
      async observe(binding:NativeDispatchBinding){return {...binding,state:'unknown' as const};},
      async releaseReservation(binding:NativeDispatchBinding,reservation:{id:string}){if(releaseFails)throw Error('release unconfirmed');return {...binding,reservation_id:reservation.id,capacity_released:true,dispatch_started:false};},
      async releaseResult(){throw Error('Fixture has no result');}},
    authorizeStart:async()=>denyStart?{allowed:false as const,reason:'factory_paused' as const}:{allowed:true as const},authorizeContinuation:async()=>({allowed:true as const}),
    recordCanonicalResult:async()=>{throw Error('Fixture cannot import');}});
  broker=new NativeDispatchBroker(deps());
  const producer=()=>new NativeDispatchProducer({root,centralUrl:'https://central.invalid',coordinatorId:'central',claims,broker,workers:()=>workers,
    profiles:async()=>[{name:'test',repo_id:'repo',repo:'owner/repo'}] as ProfileSummary[],transport,
    plan:async request=>{
      plans++;
      if(routeRefusal) {
        const approval=routeRefusal!=='same'&&plans===2;
        const capacity=routeRefusal==='capacity_and_approval'&&plans===1;
        const unready=routeRefusal==='approval_and_unready'&&plans%2===1;
        const disabled=routeRefusal==='disabled_and_approval'&&plans===1;
        throw new NativeRouteRefusalError(approval
          ? {kind:'approval_required',backend:'codex',backend_instance:'work',model:'fixture-model',
            skipped:[{backend:'codex',backend_instance:'work',model:'fixture-model',reason:'paid_route_approval_required',unavailable_until:null}]}
          : {kind:'no_eligible_backend',preferred_backend:'codex',preferred_model:'fixture-model',
            skipped:[{backend:'codex',backend_instance:'work',model:'fixture-model',
              reason:capacity?'max_concurrent_reached':unready?'backend_not_ready':disabled?'backend instance disabled':'already_attempted_after_capability_failure',unavailable_until:null}],
            earliest_reset:null});
      }
      return {args:{...request.args,backend:'codex',model:'fixture-model'}};
    },
    prepare:async options=>{
      preparations++;if(failPreparation)throw Error('PRIVATE_PREPARATION_FAILURE');
      const args=JSON.parse((await import('node:fs')).readFileSync(options.requestFile,'utf8')).args;
      mkdirSync(options.output,{mode:0o700});
      const content={'request.json':JSON.stringify({args}),'policy.json':JSON.stringify({fields:{repo_id:'repo',repo:'owner/repo'}}),'history-0000.jsonl':''};
      const hash=(bytes:string)=>createHash('sha256').update(bytes).digest('hex');
      const files=Object.fromEntries(Object.entries(content).map(([name,bytes])=>{writeFileSync(join(options.output,name),bytes,{mode:0o600});return [name,{sha256:hash(bytes),bytes:Buffer.byteLength(bytes)}];}));
      const manifest=JSON.stringify({version:2,run_id:args.run_id,node_id:options.nodeId,profile:'test',central_url:options.centralUrl,history_chunks:1,files});
      writeFileSync(join(options.output,'manifest.json'),manifest,{mode:0o600});
      const binding:NativeDispatchBinding={run_id:args.run_id,node_id:options.nodeId,context_sha256:hash(manifest),profile:'test',repo_id:'repo',repo:'owner/repo',work_id:args.work_id,
        mode:'fix',backend:'codex',model:'fixture-model',backend_instance:null,branch:null,review_generation:null,dispatch_reason:'initial'};
      writeFileSync(join(options.output,'binding.json'),JSON.stringify(binding),{mode:0o600});
      if(loseReply)throw Error('PRIVATE_LOST_PREPARATION_REPLY');return binding;
    }});
  let current=producer();
  return {root,request,workers,get producer(){return current;},get broker(){return broker;},get claims(){return claims;},
    get plans(){return plans;},get preparations(){return preparations;},get stages(){return stages;},get starts(){return starts;},
    failPreparation(){failPreparation=true;},loseReply(){loseReply=true;},
    refuseRoute(mode:RefusalMode='same'){routeRefusal=mode;},
    failCatalog(){catalogFails=true;},denyStart(){denyStart=true;},failRelease(value:boolean){releaseFails=value;},
    reload(){claims=new ClaimsService(claimsPath);broker=new NativeDispatchBroker(deps());current=producer();return current;}};
}
test('producer reserves ownership without staging until explicit controller activation',async()=>{
  const f=fixture();const reserved=await f.producer.reserve(f.request);
  assert.equal(reserved.phase,'reserved');assert.equal(reserved.activated,false);assert.ok(f.claims.getLease('test','#1')?.native_handoff);
  assert.equal(f.stages,0);assert.equal(f.starts,0);
  assert.deepEqual(await f.broker.reconcilePending(),{checked:1,unconfirmed:1});assert.equal(f.stages,0);
  const replay=await f.reload().reserve({args:{...f.request.args,run_id:randomUUID(),work_id:'TICKET-001'}});
  assert.equal(replay.binding.run_id,reserved.binding.run_id);assert.equal(f.plans,1);assert.equal(f.preparations,1);
  assert.equal((await f.broker.offerPrepared(replay.binding.run_id,replay.binding.context_sha256)).phase,'running');
  assert.equal(f.stages,1);assert.equal(f.starts,1);
});
test('lost preparation reply recovers the original completed context without copying again',async()=>{
  const f=fixture();f.loseReply();await assert.rejects(f.producer.reserve(f.request));
  assert.equal(f.producer.status('test','#1')?.phase,'preparing');assert.equal(f.claims.getLease('test','#1'),undefined);
  const recovered=await f.reload().reserve({args:{...f.request.args,run_id:randomUUID()}});
  assert.equal(recovered.binding.run_id,f.request.args.run_id);assert.equal(recovered.activated,false);
  assert.equal(f.preparations,1);assert.equal(f.plans,1);assert.equal(f.stages,0);
});
test('partial preparation remains inspectable and cannot allocate another history copy',async()=>{
  const f=fixture();f.failPreparation();await assert.rejects(f.producer.reserve(f.request));
  await assert.rejects(f.reload().reserve({args:{...f.request.args,run_id:randomUUID()}}),/Original native preparation is unconfirmed/);
  assert.equal(f.producer.status('test','#1')?.run_id,f.request.args.run_id);
  assert.equal(f.preparations,1);assert.equal(f.plans,1);assert.equal(f.stages,0);assert.equal(f.starts,0);
});
test('worker selection avoids unrelated native load and never adopts an ordinary claim',async()=>{
  const f=fixture();await f.claims.reserveNative('central','test','#other',{run_id:randomUUID(),node_id:'worker-a',context_sha256:'f'.repeat(64)});
  assert.equal((await f.producer.reserve(f.request)).binding.node_id,'worker-b');
  const held=fixture();await held.claims.acquire('legacy-worker','test','#1');
  await assert.rejects(held.producer.reserve(held.request),/existing dispatch/);assert.equal(held.plans,0);assert.equal(held.preparations,0);
});
test('all worker route refusals retain structured diagnostics instead of an opaque 409',async()=>{
  const f=fixture();f.refuseRoute();
  await assert.rejects(f.producer.reserve(f.request),error=>{
    assert.ok(error instanceof NativeRouteRefusalError);
    assert.equal(error.routeError.kind,'no_eligible_backend');
    assert.equal(error.routeError.skipped.length,2);
    assert.ok(error.routeError.skipped.every(route=>route.reason==='already_attempted_after_capability_failure'));
    assert.match(error.message,/already_attempted_after_capability_failure/);
    return true;
  });
  assert.equal(f.plans,2);assert.equal(f.preparations,0);assert.equal(f.stages,0);
});

test('mixed worker route refusals prefer operator approval over no-route',async()=>{
  const f=fixture();f.refuseRoute('mixed');
  await assert.rejects(f.producer.reserve(f.request),error=>{
    assert.ok(error instanceof NativeRouteRefusalError);
    assert.equal(error.routeError.kind,'approval_required');
    assert.equal(error.routeError.skipped.length,2);
    return true;
  });
});

test('capacity from any worker takes precedence over other route refusals',async()=>{
  const f=fixture();f.refuseRoute('capacity_and_approval');
  await assert.rejects(f.producer.reserve(f.request),error=>{
    assert.ok(error instanceof NativeRouteRefusalError);
    assert.equal(error.routeError.kind,'no_eligible_backend');
    assert.deepEqual(error.routeError.skipped.map(route=>route.reason),
      ['max_concurrent_reached','paid_route_approval_required']);
    return true;
  });
});

test('approval takes precedence over a disabled backend instance',async()=>{
  const f=fixture();f.refuseRoute('disabled_and_approval');
  await assert.rejects(f.producer.reserve(f.request),error=>{
    assert.ok(error instanceof NativeRouteRefusalError);
    assert.equal(error.routeError.kind,'approval_required');
    assert.deepEqual(error.routeError.skipped.map(route=>route.reason),
      ['backend instance disabled','paid_route_approval_required']);
    return true;
  });
});

test('a worker whose catalog times out keeps the fleet refusal typed and retryable',async()=>{
  const f=fixture();f.failCatalog();f.refuseRoute();
  await assert.rejects(f.producer.reserve(f.request),error=>{
    assert.ok(error instanceof NativeRouteRefusalError);
    assert.equal(error.routeError.kind,'no_eligible_backend');
    assert.deepEqual(error.routeError.skipped.map(route=>route.reason).sort(),
      ['already_attempted_after_capability_failure','worker_catalog_unavailable']);
    return true;
  });
  assert.equal(f.plans,1);
});

test('an empty worker registry is a typed fleet refusal, not an opaque error',async()=>{
  const f=fixture();f.workers.length=0;
  await assert.rejects(f.producer.reserve(f.request),error=>{
    assert.ok(error instanceof NativeRouteRefusalError);
    assert.deepEqual(error.routeError.skipped.map(route=>route.reason),['no_registered_worker']);
    return true;
  });
});

test('an unready free worker outranks an approval another worker asks for',async()=>{
  const f=fixture();f.refuseRoute('approval_and_unready');
  await assert.rejects(f.producer.reserve(f.request),error=>{
    assert.ok(error instanceof NativeRouteRefusalError);
    assert.equal(error.routeError.kind,'no_eligible_backend');
    assert.ok(error.routeError.skipped.some(route=>route.reason==='backend_not_ready'));
    return true;
  });
});

test('a cancelled start is not re-offered under a new run before its retry delay',async()=>{
  for(const reconciled of [false,true]) {
    const f=fixture();const reserved=await f.producer.reserve(f.request);
    f.denyStart();f.failRelease(reconciled);
    const offered=await f.broker.offerPrepared(reserved.binding.run_id,reserved.binding.context_sha256);
    if(reconciled) {
      assert.equal(offered.phase,'cancelling');
      const held=await f.producer.reserve({args:{...f.request.args,run_id:randomUUID()}});
      assert.equal(held.binding.run_id,reserved.binding.run_id);
      f.failRelease(false);
      assert.equal((await f.broker.reconcile(reserved.binding.run_id)).phase,'cancelled');
    } else assert.equal(offered.phase,'cancelled');
    assert.equal(f.claims.getLease('test','#1'),undefined);
    await assert.rejects(f.reload().reserve({args:{...f.request.args,run_id:randomUUID()}}),error=>{
      assert.ok(error instanceof NativeRouteRefusalError);
      assert.equal(error.routeError.kind,'no_eligible_backend');
      assert.ok(error.routeError.kind==='no_eligible_backend'&&Date.parse(error.routeError.earliest_reset??'')>Date.now()+4*60_000);
      assert.equal(error.routeError.skipped[0]?.reason,'native_start_cancelled');
      assert.equal(error.runId,reserved.binding.run_id);
      return true;
    });
    assert.equal(f.plans,1);assert.equal(f.preparations,1);
  }
});

test('native gate reasons in the Rust remediation plans are in the shared contract',()=>{
  // Written by the Rust test native_route_gate_release_preserves_attempt_history.
  const plans=JSON.parse(readFileSync(new URL('../../../tests/fixtures/native-route-remediation.json',import.meta.url),'utf8')) as RemediationPlan[];
  const expected:HumanRequiredReasonCode[]=['route_unavailable','native_handoff_unconfirmed'];
  assert.deepEqual(plans.map(plan=>plan.reason_code),expected);
  assert.ok(plans.every(plan=>plan.result==='no_automatic_remediation'&&plan.required_authority==='operator'
    && plan.safe_actions.some(action=>action.command?.startsWith('gah ledger release-route-gate '))));
});

// Draining closes durable writes for the rest of this process, so this test runs last.
test('once shutdown starts, no new native preparation is admitted',async()=>{
  const f=fixture();
  assert.equal(await drainDurableWork(5000),true);
  await assert.rejects(f.producer.reserve(f.request),/accepts no new state changes/);
  assert.equal(f.plans,0);assert.equal(f.preparations,0);
});
