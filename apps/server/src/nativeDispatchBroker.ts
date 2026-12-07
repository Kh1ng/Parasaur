/** Central native dispatch orchestration. One service owns this root; completed
 * runs stay on disk rather than in an ever-growing in-memory receipt map. */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { accessSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { opendir } from 'node:fs/promises';
import type { NativeClaimBinding, NativeClaimHold, NativeResultAcknowledgement, NativeReservationRelease,NativeHeldWork } from '@git-agent-harness/contracts';
import { canonicalWorkId,type ClaimsService } from './claimsService.js';
import { commitFileAtomic, durableWork, flushDirectory, sweepTemporaryFiles } from './atomicFile.js';

export interface NativeDispatchBinding extends NativeClaimBinding {
  profile: string; repo_id: string; repo: string; work_id: string; mode: string;
  backend: string; backend_instance: string | null; model: string | null;
  branch: string | null; review_generation: string | null; dispatch_reason: string | null;
}
export interface NativeHostReservation extends NativeClaimBinding {
  id: string; expires_at: string;
}
/** A short-lived permission to start the verified job wrapper, not blanket
 * permission for subsequent backend attempts or publication. */
export interface NativeStartGrant extends NativeClaimBinding {
  reservation_id: string; expires_at: string; token: string;
}
const authorityReasons = ['factory_paused','controller_changed','policy_changed','budget_held','claim_lost','authority_unavailable','authority_busy'] as const;
export type NativeAuthorization = { allowed: true }
  | { allowed: false; reason: typeof authorityReasons[number] };
export type NativeGrantConsumption = (NativeClaimBinding & { allowed: true; reservation_id: string; expires_at: string; consumed_at: string })
  | { allowed: false; reason: 'invalid_grant' | 'expired' | 'already_consumed' | 'consumption_in_progress' | Exclude<NativeAuthorization, {allowed:true}>['reason'] };
export interface NativeOperationRequest extends NativeClaimBinding {
  reservation_id: string; sequence: number; purpose: 'attempt' | 'publish' | 'claim';
}
export interface NativeAcknowledgementRequest extends NativeClaimBinding {
  reservation_id: string; receipt_sha256: string;
}
export type NativeAcknowledgement = { allowed: true; acknowledgement: NativeResultAcknowledgement }
  | { allowed: false; reason: 'result_pending' | 'invalid_acknowledgement' | 'authority_unavailable' };
export type NativeOperationAuthorization = (NativeOperationRequest & { allowed: true; authorized_at: string; expires_at: string })
  | { allowed: false; reason: 'invalid_operation' | 'operation_in_progress' | Exclude<NativeAuthorization, {allowed:true}>['reason'] };
export type NativeWorkerObservation = NativeClaimBinding & (
  { state: 'waiting_capacity' } | { state: 'ready'; reservation: NativeHostReservation }
  | { state: 'exited_before_dispatch'; reservation_id: string; exited_job_invocation?: string }
  | { state: 'running' } | { state: 'unknown' } | { state: 'terminal'; receipt_json: string }
);
/** The worker verifies central's acknowledgement itself and proves physical
 * release. A delivered request or a terminal process is not that proof. */
export interface NativeWorkerRelease extends NativeClaimBinding {
  reservation_id: string; receipt_sha256: string;
  capacity_released: boolean; context_history_cleaned: boolean;
}
export interface NativeWorkerTransport {
  stage(binding: NativeDispatchBinding, contextDirectory: string, signal?: AbortSignal): Promise<NativeWorkerObservation>;
  start(binding: NativeDispatchBinding, grant: NativeStartGrant, signal?: AbortSignal): Promise<NativeWorkerObservation>;
  observe(binding: NativeDispatchBinding, signal?: AbortSignal): Promise<NativeWorkerObservation>;
  releaseReservation(binding: NativeDispatchBinding, reservation: NativeHostReservation, signal?: AbortSignal): Promise<NativeReservationRelease>;
  releaseResult(binding: NativeDispatchBinding, reservation: NativeHostReservation, signal?: AbortSignal): Promise<NativeWorkerRelease>;
}
interface WorkerRelease {
  phase: 'pending' | 'released'; context_history_cleaned: boolean;
  reason?: 'reservation_unavailable' | 'worker_release_unconfirmed' | 'worker_release_mismatch' | 'worker_history_cleanup_pending';
}
type Phase = 'prepared' | 'reserved' | 'stage_offered' | 'waiting_capacity' | 'authorization_deferred'
  | 'start_offered' | 'running' | 'reconciling' | 'result_pending' | 'terminal' | 'cancelling' | 'cancelled';
interface Journal {
  version: 1; binding: NativeDispatchBinding; binding_sha256: string; phase: Phase; stage_offered: boolean; start_offered: boolean; terminal_observed: boolean;
  updated_at: string; reason?: string; receipt_file?: string; receipt_sha256?: string;
  acknowledgement?: NativeResultAcknowledgement; history_cleaned?: boolean;
  worker_release?: WorkerRelease;
  reservation_release?: { reservation: NativeHostReservation; exited_job_invocation?: string; proof?: NativeReservationRelease; reason?: 'worker_release_unconfirmed' | 'worker_release_mismatch' };
  execution_observed?: true;
  activated?: boolean;
  start_grant?: { reservation: NativeHostReservation; issued_at: string; expires_at: string; token_sha256: string; consumed_at?: string };
  last_operation?: { sequence: number; purpose: NativeOperationRequest['purpose']; authorized_at: string };
  last_claim_operation?: { sequence: number; purpose: 'claim'; authorized_at: string };
}
export type NativeDispatchView = Pick<Journal, 'phase' | 'updated_at' | 'reason' | 'acknowledgement' | 'worker_release' | 'reservation_release' | 'activated'> & { binding: NativeDispatchBinding; grant_consumed_at?: string };
type Deps = {
  root: string; centralUrl: string; coordinatorNodeId: string; claims: ClaimsService; transport: NativeWorkerTransport;
  authorizeStart: (binding: NativeDispatchBinding, reservation: NativeHostReservation, signal?: AbortSignal) => Promise<NativeAuthorization>;
  authorizeContinuation: (binding: NativeDispatchBinding, reservation: NativeHostReservation, signal?: AbortSignal) => Promise<NativeAuthorization>;
  recordCanonicalResult: (files: { bindingFile: string; receiptFile: string }) => Promise<NativeResultAcknowledgement>;
  now?: () => number;
  observationTimeoutMs?: number;
  /** Deadline for `authorizeStart`, the full selection check made before a
   * start is offered. It rebuilds the controller's evidence, provider calls
   * included, so it is slower than an observation and has its own limit. */
  selectionTimeoutMs?: number;
};
const MAX_JSON = 8 * 1024 * 1024;
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const same = (left: NativeClaimBinding, right: NativeClaimBinding) => left?.run_id === right.run_id && left.node_id === right.node_id && left.context_sha256 === right.context_sha256;
export const isNativeRunId = (value: unknown): value is string => typeof value === 'string' && value.length === 36 && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value) && value !== '00000000-0000-0000-0000-000000000000';

/** Resolve a run below its configured store, checking containment at the filesystem boundary. */
export function nativeRunPath(root: string, run: string): string {
  if (!isNativeRunId(run)) throw Error('Invalid native run identity');
  const prefix = join(resolve(root), sep);
  const path = resolve(prefix, run);
  if (!path.startsWith(prefix)) throw Error('Native run must be inside its store');
  return path;
}
const digest = (value: string) => /^[a-f0-9]{64}$/.test(value);

/** A consumed start can retire only with two matching host observations of
 * the exited wrapper, and no evidence of execution or authorized side effects. */
function canRetireStart(journal: Journal, exitedJob: unknown): boolean {
  if (!journal.start_grant?.consumed_at) return exitedJob === undefined;
  return typeof exitedJob === 'string' && exitedJob.length === 32 && /^[a-f0-9]{32}$/.test(exitedJob)
    && !journal.execution_observed && journal.phase !== 'running' && !journal.terminal_observed
    && !journal.last_operation && !journal.last_claim_operation && !journal.receipt_file && !journal.acknowledgement;
}

/** A run that may no longer receive start or operation permission. */
const fenced = (journal: Journal) => journal.terminal_observed || journal.phase === 'terminal' || journal.phase === 'cancelled' || !!journal.reservation_release;

function claimShowsExecution(hold: NativeClaimHold | undefined, binding: NativeDispatchBinding): boolean {
  return !!hold && same(hold, binding) && (hold.phase === 'running' || hold.phase === 'result_pending');
}
const phases: Phase[] = ['prepared', 'reserved', 'stage_offered', 'waiting_capacity', 'authorization_deferred', 'start_offered', 'running', 'reconciling', 'result_pending', 'terminal', 'cancelling', 'cancelled'];
const bindingFields = ['run_id', 'node_id', 'context_sha256', 'profile', 'repo_id', 'repo', 'work_id', 'mode', 'backend', 'backend_instance', 'model', 'branch', 'review_generation', 'dispatch_reason'] as const;
const bindingHash = (binding: NativeDispatchBinding) => hash(JSON.stringify(bindingFields.map(key => binding[key])));

function syncDirectory(path: string): void {
  if (process.platform === 'win32') return;
  const file = openSync(path, constants.O_RDONLY);
  try { fsyncSync(file); } finally { closeSync(file); }
}
function directory(path: string): void {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || (process.platform !== 'win32'
    && (info.uid !== process.getuid!() || (info.mode & 0o022) !== 0))) throw Error('Native broker directory is not owned and protected');
}
function readPrivate(path: string): Buffer {
  const file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.size > MAX_JSON || (process.platform !== 'win32' && (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0))) throw Error('Native broker input is not a private bounded file');
    return readFileSync(file);
  } finally { closeSync(file); }
}
const readJson = <T>(path: string): T => JSON.parse(readPrivate(path).toString('utf8')) as T;
function view(journal: Journal): NativeDispatchView {
  return structuredClone({ binding: journal.binding, phase: journal.phase, updated_at: journal.updated_at,
    ...(journal.activated!==undefined?{activated:journal.activated}:{}),
    ...(journal.worker_release ? { worker_release: journal.worker_release } : {}),
    ...(journal.reservation_release ? { reservation_release: journal.reservation_release } : {}),
    ...(journal.start_grant?.consumed_at ? { grant_consumed_at: journal.start_grant.consumed_at } : {}),
    ...(journal.reason ? { reason: journal.reason } : {}), ...(journal.acknowledgement ? { acknowledgement: journal.acknowledgement } : {}) });
}

export class NativeDispatchBroker {
  private readonly root: string;
  private readonly now: () => number;
  private readonly active = new Map<string, Promise<NativeDispatchView>>();
  private readonly consuming = new Set<string>();
  private readonly advancing = new Set<string>();
  private persistenceUncertain = false;
  /** Journals written but not yet durable. Every read-modify-write decides
   * synchronously from the newest state, as it did when commits blocked the
   * event loop; only the wait for the disk is asynchronous. Entries leave once
   * durable, so finished runs are not retained in memory. */
  private readonly pending = new Map<string, { journal: Journal; committed: Promise<void> }>();
  /** For a run with commits in flight, its last journal whose commit fully
   * succeeded (null: none yet). Status and decisions outside the broker use it. */
  private readonly confirmed = new Map<string, Journal | null>();
  private readonly timeout: number;
  private readonly selectionTimeout: number;

  constructor(private readonly deps: Deps) {
    this.root = resolve(deps.root); this.now = deps.now ?? Date.now;
    this.timeout = deps.observationTimeoutMs ?? 5000;
    if (!Number.isInteger(this.timeout) || this.timeout < 1 || this.timeout > 60_000) throw Error('Invalid native observation timeout');
    // A ready worker's reservation is good for 20 seconds, so a selection
    // check that outlasts this would only issue a start no worker can use.
    this.selectionTimeout = deps.selectionTimeoutMs ?? 15_000;
    if (!Number.isInteger(this.selectionTimeout) || this.selectionTimeout < 1 || this.selectionTimeout > 60_000) throw Error('Invalid native selection timeout');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    directory(this.root);
    // Persist directory entries up to the first parent where this account
    // cannot create entries. A managed home can have a search-only parent.
    if (process.platform !== 'win32') for (let parent = dirname(this.root);;) {
      try { accessSync(parent, constants.W_OK); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EROFS') break;
        throw error;
      }
      syncDirectory(parent);
      const next = dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    if (process.platform !== 'win32' && (lstatSync(this.root).mode & 0o077) !== 0) throw Error('Native broker root must be private');
    // Journal and receipt replacements a stop cut short.
    for (const entry of readdirSync(this.root, { withFileTypes: true })) {
      if (entry.isDirectory() && isNativeRunId(entry.name)) sweepTemporaryFiles(join(this.root, entry.name));
    }
  }

  /** Transfer central ownership without offering worker execution. The
   * controller may release its matching local claim only after this returns;
   * a separate offer then activates this durable run. */
  reservePrepared(runId:string,contextSha256:string):Promise<NativeDispatchView> {
    if(!isNativeRunId(runId) || !digest(contextSha256)) return Promise.reject(Error('Invalid native run binding'));
    return this.serial(runId,async()=>{
      const prepared=this.prepared(runId,contextSha256);const path=this.journalPath(runId);
      if(!existsSync(path) && this.deps.claims.getLeases().some(lease=>lease.native_handoff?.run_id===runId)) throw Error('Native ownership exists without its broker journal');
      let journal=existsSync(path)?this.read(runId):await this.create(prepared,false);
      if(journal.binding_sha256!==bindingHash(prepared)) throw Error('Native reservation conflicts with its durable binding');
      if(!journal.stage_offered && ['prepared','reserved'].includes(journal.phase)) {
        await this.deps.claims.reserveNative(this.deps.coordinatorNodeId,prepared.profile,prepared.work_id,prepared);
        journal=await this.update(journal,{phase:'reserved'});
      }
      return view(journal);
    });
  }

  /** The context must already have been prepared by the trusted central CLI in
   * root/<run UUID>/context. Changed requests/policies produce another digest
   * and cannot replace this run. No caller supplies an arbitrary binding path. */
  offerPrepared(runId: string, contextSha256: string): Promise<NativeDispatchView> {
    if (!isNativeRunId(runId) || !digest(contextSha256)) return Promise.reject(Error('Invalid native run binding'));
    return this.serial(runId, async () => {
      const prepared = this.prepared(runId, contextSha256);
      const path = this.journalPath(runId);
      if (!existsSync(path) && this.deps.claims.getLeases().some(lease => lease.native_handoff?.run_id === runId)) {
        throw Error('Native ownership exists without its broker journal; retain the run for reconciliation');
      }
      let journal = existsSync(path) ? this.read(runId) : await this.create(prepared);
      if (journal.binding_sha256 !== bindingHash(prepared)) throw Error('Native offer conflicts with its durable run binding');
      if (journal.phase === 'terminal') return this.finishTerminal(journal);
      if (journal.reservation_release) return this.cancelReservation(journal);
      if(journal.activated===false) journal=await this.update(journal,{activated:true});
      if (journal.stage_offered) return this.reconcileRun(journal);
      await this.deps.claims.reserveNative(this.deps.coordinatorNodeId, prepared.profile, prepared.work_id, prepared);
      journal = await this.update(journal, { phase: 'reserved' });
      // Both durable intent records precede the first transport side effect.
      await this.deps.claims.observeNative(this.deps.coordinatorNodeId, prepared.profile, prepared.work_id, prepared, 'offered');
      journal = await this.update(journal, { phase: 'stage_offered', stage_offered: true });
      try { return await this.observed(journal, await this.deadline(signal => this.deps.transport.stage(prepared, this.contextPath(runId), signal))); }
      catch { return this.uncertain(journal, 'stage_unconfirmed'); }
    });
  }

  /** Poll the same durable run. A missing roster item, timeout or restart is
   * never permission to repeat stage/start or invent a terminal result. */
  reconcile(runId: string): Promise<NativeDispatchView> {
    if (!isNativeRunId(runId)) return Promise.reject(Error('Invalid native run identity'));
    return this.serial(runId, () => this.reconcileRun(this.read(runId)));
  }
  /** The last durable journal: callers decide from it, so a state still being
   * committed (renamed but not yet through its directory flush) is not shown. */
  get(runId: string): NativeDispatchView {
    if (!this.pending.has(runId)) return view(this.read(runId, true));
    if (this.persistenceUncertain) throw Error('Native broker persistence is uncertain; inspect and reload its journal');
    const durable = this.confirmed.get(runId);
    if (!durable) throw Error('Native run has no durable journal yet');
    return view(durable);
  }

  /** Controller recovery observes only dormant runs still backed by canonical
   * ownership. Observation itself never stages or activates a reservation. */
  pendingActivation(profile:string):NativeDispatchView[] {
    return this.heldWork(profile).map(hold=>{
      const current=this.get(hold.run_id);
      if(current.binding.profile!==profile || current.binding.node_id!==hold.node_id
        || current.binding.context_sha256!==hold.context_sha256
        || canonicalWorkId(current.binding.work_id)!==canonicalWorkId(hold.work_id)) throw Error('Native reservation ownership changed');
      return current;
    }).filter(current=>current.activated===false && current.phase==='reserved');
  }

  heldWork(profile:string):NativeHeldWork[] {
    const leases=this.deps.claims.getLeases().filter(lease=>lease.profile===profile && lease.native_handoff);
    if(leases.length>4096) throw Error('Native ownership observation exceeds its limit');
    return leases.map(lease=>{
      const hold=lease.native_handoff!;let reserves_intake=true;
      try {const binding=this.get(hold.run_id).binding;
        reserves_intake = binding.branch === null && (
          (binding.mode === 'estimate' && binding.dispatch_reason === 'estimate_before_dispatch') ||
          ((binding.mode === 'fix' || binding.mode === 'improve') &&
            ['initial', 'retry', 'escalate', 'recover_publication'].includes(binding.dispatch_reason ?? '')));
      }catch{/* Unknown native work still reserves intake conservatively. */}
      return {profile,work_id:lease.work_id,run_id:hold.run_id,node_id:hold.node_id,context_sha256:hold.context_sha256,reserves_intake};
    });
  }

  /** Stream durable offers on startup/poll without retaining an ever-growing
   * run map. One failed worker cannot erase or re-offer another run. */
  async reconcilePending():Promise<{checked:number;unconfirmed:number}> {
    let checked=0,unconfirmed=0;
    const entries=await opendir(this.root);
    for await(const entry of entries) {
      if(!entry.isDirectory() || !isNativeRunId(entry.name) || this.active.has(entry.name)) continue;
      if(!existsSync(join(this.root,entry.name,'broker.json'))) continue;
      try {
        const journal=this.read(entry.name);
        if(journal.phase==='cancelled' || (journal.phase==='terminal' && journal.history_cleaned
          && journal.worker_release?.phase==='released' && journal.worker_release.context_history_cleaned)) continue;
        checked++;
        if(journal.activated===false) {unconfirmed++;continue;}
        const current=journal.stage_offered?await this.reconcile(entry.name):await this.offerPrepared(entry.name,journal.binding.context_sha256);
        if(['reconciling','result_pending','cancelling'].includes(current.phase)) unconfirmed++;
      } catch {unconfirmed++;}
    }
    return {checked,unconfirmed};
  }

  /** Replay only the durable canonical acknowledgement, never an execution
   * permission. A receipt or an expired/absent claim alone cannot release the
   * worker's physical reservation. Current factory pause does not erase facts. */
  async acknowledgeResult(request: NativeAcknowledgementRequest): Promise<NativeAcknowledgement> {
    if (!request || !isNativeRunId(request.run_id) || !digest(request.context_sha256)
      || !digest(request.receipt_sha256) || typeof request.reservation_id !== 'string') {
      return { allowed: false, reason: 'invalid_acknowledgement' };
    }
    const journal = this.read(request.run_id);
    if (!same(request, journal.binding) || journal.start_grant?.reservation.id !== request.reservation_id) {
      return { allowed: false, reason: 'invalid_acknowledgement' };
    }
    if (journal.phase !== 'terminal') return { allowed: false, reason: 'result_pending' };
    const ack = journal.acknowledgement!;
    if (ack.receipt_sha256 !== request.receipt_sha256) return { allowed: false, reason: 'invalid_acknowledgement' };
    if (bindingHash(this.prepared(request.run_id, request.context_sha256)) !== journal.binding_sha256) {
      return { allowed: false, reason: 'authority_unavailable' };
    }
    // The worker deletes its result on this reply: the terminal record must be durable first.
    await this.durable(request.run_id);
    return { allowed: true, acknowledgement: {
      outcome: ack.outcome, run_id: ack.run_id, node_id: ack.node_id, context_sha256: ack.context_sha256,
      profile: ack.profile, work_id: ack.work_id, receipt_sha256: ack.receipt_sha256,
    } };
  }

  /** A worker wrapper exchanges its secret before entering dispatch. This
   * cannot take the offer lock: transport.start may await this very callback.
   * After the asynchronous fresh check, re-read and record the consumption
   * without yielding (the disk wait comes after), so only one caller can
   * receive permission, and only once that record is durable. A lost reply is never replayed as
   * permission; the wrapper must stop and retain its result for reconciliation.
   * This receipt grants no later attempt or publication authority. */
  consumeStartGrant(grant: NativeStartGrant): Promise<NativeGrantConsumption> {
    // Shutdown admits no new permission and waits for one already being decided.
    return durableWork(() => this.consumeGrant(grant)).catch(() => ({ allowed: false, reason: 'authority_unavailable' }));
  }
  private async consumeGrant(grant: NativeStartGrant): Promise<NativeGrantConsumption> {
    if (!grant || !isNativeRunId(grant.run_id) || !digest(grant.context_sha256) || typeof grant.token !== 'string'
      || !/^[a-f0-9]{64}$/.test(grant.token)) return { allowed: false, reason: 'invalid_grant' };
    if (this.consuming.has(grant.run_id)) return { allowed: false, reason: 'consumption_in_progress' };
    this.consuming.add(grant.run_id);
    try {
      let journal = this.read(grant.run_id);
      const refusal = this.grantRefusal(journal, grant);
      if (refusal) return { allowed: false, reason: refusal };
      if (!this.owns(journal.binding)) return { allowed: false, reason: 'claim_lost' };
      // The grant is itself the proof that the full selection check passed
      // moments ago: it is issued only after that check and lives ten seconds.
      // What can still be withdrawn in that time is rechecked here (the
      // controller, the worker's account and route, policy and the claim).
      // Rebuilding the whole queue again took longer than the grant lived
      // whenever the provider was slow, and every start then expired.
      let decision: NativeAuthorization;
      try { decision = await this.deadline(signal => this.deps.authorizeContinuation(journal.binding, journal.start_grant!.reservation, signal)); }
      catch { return { allowed: false, reason: 'authority_unavailable' }; }
      if (decision?.allowed !== true) return { allowed: false, reason: this.denialReason(decision) };
      // Fresh permission cannot revive an expired/consumed grant or replace
      // ownership that changed while policy/provider checks were running.
      journal = this.read(grant.run_id);
      const changed = this.grantRefusal(journal, grant);
      if (changed) return { allowed: false, reason: changed };
      if (!this.owns(journal.binding)) return { allowed: false, reason: 'claim_lost' };
      if (bindingHash(this.prepared(grant.run_id, grant.context_sha256)) !== journal.binding_sha256) return { allowed: false, reason: 'invalid_grant' };
      const consumedTime = this.now();
      if (consumedTime >= Date.parse(journal.start_grant!.expires_at)) return { allowed: false, reason: 'expired' };
      const consumed_at = new Date(consumedTime).toISOString();
      await this.update(journal, { start_grant: { ...journal.start_grant!, consumed_at } });
      // Termination, cancellation or a lost claim seen during the commit
      // withdraws the permission; the grant stays consumed.
      const committed = this.read(grant.run_id);
      if (fenced(committed) || committed.start_grant?.consumed_at !== consumed_at) return { allowed: false, reason: 'invalid_grant' };
      if (!this.owns(committed.binding)) return { allowed: false, reason: 'claim_lost' };
      if (this.now() >= Date.parse(grant.expires_at)) return { allowed: false, reason: 'expired' };
      return { allowed: true, run_id: grant.run_id, node_id: grant.node_id, context_sha256: grant.context_sha256,
        reservation_id: grant.reservation_id, expires_at: grant.expires_at, consumed_at };
    } catch { return { allowed: false, reason: 'authority_unavailable' }; }
    finally { this.consuming.delete(grant.run_id); }
  }

  private denialReason(decision: NativeAuthorization): Exclude<NativeAuthorization, { allowed: true }>['reason'] {
    return decision?.allowed === false && authorityReasons.includes(decision.reason)
      ? decision.reason : 'authority_unavailable';
  }

  /** Renew one attempt/publication prerequisite after the initial grant was
   * consumed. Commit its sequence before returning permission; lost replies
   * burn that sequence. Never cache permission or replay an earlier response.
   * The worker must separately enforce its actual holder, source validation,
   * attempt limits and durable job lifecycle before performing the operation. */
  authorizeOperation(request: NativeOperationRequest): Promise<NativeOperationAuthorization> {
    return durableWork(() => this.authorizeNext(request)).catch(() => ({ allowed: false, reason: 'authority_unavailable' }));
  }
  private async authorizeNext(request: NativeOperationRequest): Promise<NativeOperationAuthorization> {
    if (!request || !isNativeRunId(request.run_id) || !digest(request.context_sha256)
      || !Number.isSafeInteger(request.sequence) || request.sequence < 1
      || !['attempt','publish','claim'].includes(request.purpose)) return {allowed:false,reason:'invalid_operation'};
    request={run_id:request.run_id,node_id:request.node_id,context_sha256:request.context_sha256,
      reservation_id:request.reservation_id,sequence:request.sequence,purpose:request.purpose};
    if (this.advancing.has(request.run_id)) return {allowed:false,reason:'operation_in_progress'};
    this.advancing.add(request.run_id);
    try {
      let journal=this.read(request.run_id);
      if (!this.operationMatches(journal,request)) return {allowed:false,reason:'invalid_operation'};
      if (!this.owns(journal.binding)) return {allowed:false,reason:'claim_lost'};
      const decision=await this.deadline(signal=>this.deps.authorizeContinuation(journal.binding,journal.start_grant!.reservation,signal));
      if (decision?.allowed!==true) return {allowed:false,reason:this.denialReason(decision)};
      journal=this.read(request.run_id);
      if (!this.operationMatches(journal,request)) return {allowed:false,reason:'invalid_operation'};
      if (!this.owns(journal.binding)) return {allowed:false,reason:'claim_lost'};
      if (bindingHash(this.prepared(request.run_id,request.context_sha256))!==journal.binding_sha256) return {allowed:false,reason:'invalid_operation'};
      const authorized_at=new Date(this.now()).toISOString();
      const expires_at=new Date(Date.parse(authorized_at)+10_000).toISOString();
      await this.update(journal,request.purpose==='claim'
        ? {last_claim_operation:{sequence:request.sequence,purpose:'claim',authorized_at}}
        : {last_operation:{sequence:request.sequence,purpose:request.purpose,authorized_at}});
      // Recheck what the commit wait may have changed; the sequence stays burned.
      const committed=this.read(request.run_id);
      const recorded=request.purpose==='claim'?committed.last_claim_operation:committed.last_operation;
      if (fenced(committed) || recorded?.sequence!==request.sequence || recorded.authorized_at!==authorized_at) return {allowed:false,reason:'invalid_operation'};
      if (!this.owns(committed.binding)) return {allowed:false,reason:'claim_lost'};
      if (this.now()>=Date.parse(expires_at)) return {allowed:false,reason:'authority_unavailable'};
      return {...request,allowed:true,authorized_at,expires_at};
    } catch { return {allowed:false,reason:'authority_unavailable'}; }
    finally {this.advancing.delete(request.run_id);}
  }

  private operationMatches(journal: Journal, request: NativeOperationRequest): boolean {
    const previous=request.purpose==='claim'?journal.last_claim_operation:journal.last_operation;
    return (journal.binding.dispatch_reason !== 'recover_publication' || request.purpose === 'publish')
      && (journal.binding.mode !== 'pm' || request.purpose === 'attempt')
      && journal.start_offered && !!journal.start_grant?.consumed_at && !journal.terminal_observed
      && journal.phase!=='terminal' && !journal.reservation_release && same(journal.binding,request)
      && journal.start_grant.reservation.id===request.reservation_id
      && this.now()>=Date.parse(journal.start_grant.consumed_at)
      && [journal.last_operation,journal.last_claim_operation].every(operation=>!operation || this.now()>=Date.parse(operation.authorized_at))
      && request.sequence===(previous?.sequence??0)+1;
  }
  private owns(binding: NativeDispatchBinding): boolean {
    const held = this.deps.claims.getLease(binding.profile, binding.work_id);
    return held?.node_id === this.deps.coordinatorNodeId && !!held.native_handoff && same(held.native_handoff, binding);
  }
  private grantRefusal(journal: Journal, grant: NativeStartGrant): 'invalid_grant' | 'expired' | 'already_consumed' | undefined {
    const stored = journal.start_grant;
    if (!journal.start_offered || journal.reservation_release || journal.phase === 'terminal' || journal.terminal_observed || !stored || !same(grant, journal.binding)
      || grant.reservation_id !== stored.reservation.id || grant.expires_at !== stored.expires_at
      || !timingSafeEqual(Buffer.from(hash(grant.token), 'hex'), Buffer.from(stored.token_sha256, 'hex'))) return 'invalid_grant';
    if (stored.consumed_at) return 'already_consumed';
    if (this.now() < Date.parse(stored.issued_at) || Date.parse(stored.expires_at) <= this.now() || Date.parse(stored.reservation.expires_at) <= this.now()) return 'expired';
  }

  /** Abort only the network observation. The recorded worker operation may
   * still have happened; deadlines never cancel or re-offer the native run. */
  private async deadline<T>(operation: (signal: AbortSignal) => Promise<T>, limit = this.timeout): Promise<T> {
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([operation(controller.signal), new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(Error('Native observation deadline exceeded')); }, limit);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  /** One offer or reconciliation per run at a time. Shutdown admits no new
   * one and waits for those already running. */
  private serial(run: string, operation: () => Promise<NativeDispatchView>): Promise<NativeDispatchView> {
    if (this.persistenceUncertain) return Promise.reject(Error('Native broker persistence is uncertain; inspect and reload its journal'));
    return durableWork(() => {
      const previous = this.active.get(run);
      const current = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(() => {
        if (this.persistenceUncertain) throw Error('Native broker persistence is uncertain; inspect and reload its journal');
        return operation();
      });
      this.active.set(run, current);
      void current.finally(() => { if (this.active.get(run) === current) this.active.delete(run); }).catch(() => undefined);
      return current;
    });
  }
  private runPath(run: string): string {
    if (!isNativeRunId(run)) throw Error('Invalid native run identity');
    const path = nativeRunPath(this.root, run); directory(path); return path;
  }
  private contextPath(run: string): string { const path = join(this.runPath(run), 'context'); directory(path); return path; }
  private journalPath(run: string): string { return join(this.runPath(run), 'broker.json'); }
  private prepared(run: string, expected: string): NativeDispatchBinding {
    const context = this.contextPath(run);
    const binding = readJson<NativeDispatchBinding>(join(context, 'binding.json'));
    const bytes = readPrivate(join(context, 'manifest.json'));
    const manifest = JSON.parse(bytes.toString('utf8')) as { version: number; run_id: string; node_id: string; profile: string; central_url: string; history_chunks: number; files: Record<string, { sha256: string }> };
    if (binding.run_id !== run || binding.context_sha256 !== expected || hash(bytes) !== expected
      || manifest.version !== 2 || manifest.run_id !== run || manifest.node_id !== binding.node_id || manifest.profile !== binding.profile
      || !Number.isInteger(manifest.history_chunks) || manifest.history_chunks < 1 || manifest.history_chunks > 8
      || manifest.central_url !== this.deps.centralUrl.replace(/\/$/, '')
      || Object.keys(binding).length !== bindingFields.length || bindingFields.some(key => !(key in binding))
      || !binding.profile || !binding.work_id || !binding.node_id || !binding.model || ['auto', 'default'].includes(binding.model.toLowerCase())
      || !['codex','claude','opencode','openhands','cloud-coder','hermes','vibe','agy','agy-main','agy-second'].includes(binding.backend)) throw Error('Prepared native context does not match the trusted offer');
    const requestBytes = readPrivate(join(context, 'request.json'));
    const policyBytes = readPrivate(join(context, 'policy.json'));
    if (hash(requestBytes) !== manifest.files['request.json']?.sha256 || hash(policyBytes) !== manifest.files['policy.json']?.sha256) throw Error('Prepared native request or policy changed');
    const args = (JSON.parse(requestBytes.toString('utf8')) as { args: Record<string, unknown> }).args;
    const fields = (JSON.parse(policyBytes.toString('utf8')) as { fields: Record<string, unknown> }).fields;
    const derived = { run_id: args.run_id, node_id: manifest.node_id, context_sha256: expected, profile: args.profile,
      repo_id: fields.repo_id, repo: fields.repo, work_id: args.work_id, mode: args.mode, backend: args.backend,
      backend_instance: args.backend_instance ?? null, model: args.model ?? null, branch: args.existing_branch ?? args.branch ?? null,
      review_generation: args.expected_review_generation ?? null, dispatch_reason: args.dispatch_reason ?? null } as NativeDispatchBinding;
    if (bindingHash(binding) !== bindingHash(derived)) throw Error('Prepared binding differs from its manifest-bound request');
    return binding;
  }
  private async create(binding: NativeDispatchBinding,activated=true): Promise<Journal> {
    // Persist the run directory entry as well as the journal inside it.
    await flushDirectory(this.root, process.platform !== 'win32');
    const journal: Journal = { version: 1, binding, activated, binding_sha256: bindingHash(binding), phase: 'prepared', stage_offered: false, start_offered: false, terminal_observed: false, updated_at: new Date(this.now()).toISOString() };
    await this.write(journal, null); return journal;
  }
  /** The newest journal, including one still being committed, unless `onDisk`. */
  private read(run: string, onDisk = false): Journal {
    if (this.persistenceUncertain) throw Error('Native broker persistence is uncertain; inspect and reload its journal');
    const pending = onDisk ? undefined : this.pending.get(run)?.journal;
    const journal = pending ? structuredClone(pending) : readJson<Journal>(this.journalPath(run));
    const grant = journal.start_grant;
    const operation = journal.last_operation;
    const claimOperation = journal.last_claim_operation;
    const cancellation = journal.reservation_release;
    if (journal.version !== 1 || journal.binding?.run_id !== run || !digest(journal.binding.context_sha256)
      || !phases.includes(journal.phase) || typeof journal.stage_offered !== 'boolean' || typeof journal.start_offered !== 'boolean'
      || typeof journal.terminal_observed !== 'boolean' || journal.binding_sha256 !== bindingHash(journal.binding)
      || (Object.hasOwn(journal,'activated') && typeof journal.activated!=='boolean') || (journal.activated===false && journal.stage_offered)
      || (Object.hasOwn(journal,'execution_observed') && (journal.execution_observed!==true || !grant?.consumed_at))
      || (grant && (!journal.start_offered || !same(grant.reservation, journal.binding) || !grant.reservation.id || !digest(grant.token_sha256)
        || !Number.isFinite(Date.parse(grant.issued_at)) || !Number.isFinite(Date.parse(grant.expires_at)) || !Number.isFinite(Date.parse(grant.reservation.expires_at))
        || Date.parse(grant.expires_at) <= Date.parse(grant.issued_at) || Date.parse(grant.expires_at) - Date.parse(grant.issued_at) > 10_000
        || Date.parse(grant.expires_at) > Date.parse(grant.reservation.expires_at)
        || (grant.consumed_at !== undefined && (!Number.isFinite(Date.parse(grant.consumed_at))
          || Date.parse(grant.consumed_at) < Date.parse(grant.issued_at) || Date.parse(grant.consumed_at) >= Date.parse(grant.expires_at)))))
      || (journal.start_offered && !journal.stage_offered) || (journal.phase === 'terminal' && (!journal.terminal_observed || !journal.acknowledgement
        || !same(journal.acknowledgement, journal.binding) || journal.acknowledgement.profile !== journal.binding.profile
        || journal.acknowledgement.work_id !== journal.binding.work_id || !digest(journal.acknowledgement.receipt_sha256)
        || !['recorded','already_recorded'].includes(journal.acknowledgement.outcome)))
      || (Object.hasOwn(journal,'last_operation') && (!operation || !grant?.consumed_at || !Number.isSafeInteger(operation.sequence) || operation.sequence<1
        || !['attempt','publish'].includes(operation.purpose) || !Number.isFinite(Date.parse(operation.authorized_at))
        || Date.parse(operation.authorized_at)<Date.parse(grant.consumed_at)))
      || (Object.hasOwn(journal,'last_claim_operation') && (!claimOperation || !grant?.consumed_at
        || !Number.isSafeInteger(claimOperation.sequence) || claimOperation.sequence<1 || claimOperation.purpose!=='claim'
        || !Number.isFinite(Date.parse(claimOperation.authorized_at)) || Date.parse(claimOperation.authorized_at)<Date.parse(grant.consumed_at)))
      || ((journal.phase==='cancelling' || journal.phase==='cancelled') && !cancellation)
      || (Object.hasOwn(journal,'reservation_release') && (!cancellation || !['cancelling','cancelled'].includes(journal.phase)
        || !canRetireStart(journal, cancellation.exited_job_invocation)
        || (journal.start_offered && (!grant
          || grant.reservation.id !== cancellation.reservation?.id || grant.reservation.expires_at !== cancellation.reservation?.expires_at))
        || journal.terminal_observed || !!journal.acknowledgement || !same(cancellation.reservation,journal.binding)
        || !cancellation.reservation.id || typeof cancellation.reservation.id!=='string' || cancellation.reservation.id.length>4096
        || /[\x00-\x1f\x7f]/.test(cancellation.reservation.id) || !Number.isFinite(Date.parse(cancellation.reservation.expires_at))
        || (cancellation.proof && !this.reservationReleased(journal.binding,cancellation.reservation,cancellation.proof,cancellation.exited_job_invocation))
        || (journal.phase==='cancelled' && !cancellation.proof)
        || (cancellation.reason!==undefined && !['worker_release_unconfirmed','worker_release_mismatch'].includes(cancellation.reason))))
      || (Object.hasOwn(journal,'worker_release') && (journal.phase!=='terminal' || !journal.worker_release
        || !['pending','released'].includes(journal.worker_release.phase) || typeof journal.worker_release.context_history_cleaned!=='boolean'
        || (journal.worker_release.phase==='pending' && journal.worker_release.context_history_cleaned)
        || (journal.worker_release.phase==='released' && !grant)
        || (journal.worker_release.reason!==undefined && !['reservation_unavailable','worker_release_unconfirmed','worker_release_mismatch','worker_history_cleanup_pending'].includes(journal.worker_release.reason))))) throw Error('Unsupported native broker journal; retain it for reconciliation');
    return journal;
  }
  /** Make `journal` the state every later read sees, then wait until it is
   * durable. Commits to one journal reach the disk in call order. */
  private write(journal: Journal, base: Journal | null): Promise<void> {
    if (this.persistenceUncertain) return Promise.reject(Error('Native broker persistence is uncertain; inspect and reload its journal'));
    const run = journal.binding.run_id; const text = JSON.stringify(journal);
    const committed = commitFileAtomic(this.journalPath(run), `${text}\n`, 0o600, process.platform !== 'win32')
      .catch((error: unknown) => { this.persistenceUncertain = true; throw error; });
    // Keep exactly what the disk will hold (no `undefined` fields).
    const entry = { journal: JSON.parse(text) as Journal, committed };
    // `base` was read when nothing was in flight, so it is the durable state.
    if (!this.pending.has(run)) this.confirmed.set(run, base);
    this.pending.set(run, entry);
    void committed.then(() => { if (this.pending.has(run)) this.confirmed.set(run, entry.journal); }, () => undefined)
      .finally(() => { if (this.pending.get(run) === entry) { this.pending.delete(run); this.confirmed.delete(run); } });
    return committed;
  }
  /** Wait until every journal state already written for `run` is durable. */
  private durable(run: string): Promise<void> { return this.pending.get(run)?.committed ?? Promise.resolve(); }
  /** Decides from the newest state before its first await, so no other
   * caller can interleave between that read and this write. */
  private async update(previous: Journal, changes: Partial<Journal>): Promise<Journal> {
    const run = previous.binding.run_id;
    const current = this.pending.has(run) || existsSync(this.journalPath(run)) ? this.read(run) : previous;
    if (current.binding_sha256 !== previous.binding_sha256) throw Error('Native run binding changed during reconciliation');
    if (current.phase === 'terminal' || current.phase === 'cancelled') { await this.durable(run); return current; }
    const next = { ...current, ...changes, updated_at: new Date(this.now()).toISOString() };
    // Retain a running observation when a later read times out, including
    // journals created by versions that only stored the current phase.
    if (current.phase === 'running' || next.phase === 'running') next.execution_observed = true;
    await this.write(next, current); return next;
  }
  private async uncertain(journal: Journal, reason: string): Promise<NativeDispatchView> {
    const current = this.read(journal.binding.run_id);
    if (current.phase === 'terminal' || current.reservation_release) return view(current);
    const held = this.deps.claims.getLease(current.binding.profile, current.binding.work_id);
    // An older controller may have written the running claim immediately
    // before it stopped, without updating the separate broker journal.
    const executionObserved = current.start_grant?.consumed_at && claimShowsExecution(held?.native_handoff, current.binding);
    const next = await this.update(current, {phase:'reconciling', reason, execution_observed: executionObserved ? true : current.execution_observed});
    if (held?.node_id === this.deps.coordinatorNodeId && held.native_handoff && same(held.native_handoff, current.binding)) {
      await this.deps.claims.observeNative(this.deps.coordinatorNodeId, current.binding.profile, current.binding.work_id, current.binding, 'reconciling');
    }
    return view(next);
  }
  private async reconcileRun(journal: Journal): Promise<NativeDispatchView> {
    if (journal.phase === 'terminal') return this.finishTerminal(journal);
    if (journal.reservation_release) return this.cancelReservation(journal);
    if (!journal.stage_offered) return view(journal);
    try { return await this.observed(journal, await this.deadline(signal => this.deps.transport.observe(journal.binding, signal))); }
    catch {
      if (journal.receipt_file) return this.importResult(journal);
      return this.uncertain(journal, 'worker_unreachable');
    }
  }
  private async observed(previous: Journal, observation: NativeWorkerObservation): Promise<NativeDispatchView> {
    let journal = this.read(previous.binding.run_id); const binding = journal.binding;
    if (journal.phase === 'terminal') return view(journal);
    if (journal.reservation_release) return this.cancelReservation(journal);
    if (!same(observation, binding)) return this.uncertain(journal, 'worker_identity_mismatch');
    if (observation.state === 'terminal') return this.receiveResult(journal, observation.receipt_json);
    // Once termination is saved centrally, a stale live-worker observation
    // must not postpone canonical import or downgrade its recovery state.
    if (journal.terminal_observed && journal.receipt_file) return this.importResult(journal);
    if (observation.state === 'exited_before_dispatch') {
      const grant = journal.start_grant;
      const exitedJob = grant?.consumed_at ? observation.exited_job_invocation : undefined;
      const hold = this.deps.claims.getLease(binding.profile, binding.work_id)?.native_handoff;
      if (!grant || !canRetireStart(journal, exitedJob) || claimShowsExecution(hold, binding) || !journal.start_offered || journal.terminal_observed
        || grant.reservation.id !== observation.reservation_id || Date.parse(grant.expires_at) > this.now()) {
        return this.uncertain(journal, 'start_unconfirmed');
      }
      return this.cancelReservation(await this.update(journal, { phase: 'cancelling', reason: 'exited_before_dispatch',
        reservation_release: { reservation: grant.reservation, exited_job_invocation: exitedJob, reason: 'worker_release_unconfirmed' } }));
    }
    if (observation.state === 'unknown') return journal.receipt_file ? this.importResult(journal) : this.uncertain(journal, 'worker_state_unconfirmed');
    if (observation.state === 'running') {
      if (!journal.start_offered) return this.uncertain(journal, 'execution_without_start_intent');
      if (!journal.start_grant?.consumed_at) return this.uncertain(journal, 'execution_without_start_authority');
      await this.deps.claims.observeNative(this.deps.coordinatorNodeId, binding.profile, binding.work_id, binding, 'running');
      return view(await this.update(journal, { phase: 'running', reason: undefined }));
    }
    // A stale ready/capacity observation cannot cause a second start.
    if (journal.start_offered || journal.terminal_observed) return journal.receipt_file ? this.importResult(journal) : this.uncertain(journal, 'start_unconfirmed');
    if (observation.state === 'waiting_capacity') return view(await this.update(journal, { phase: 'waiting_capacity', reason: 'host_capacity' }));
    if (observation.state !== 'ready') return this.uncertain(journal, 'worker_state_unconfirmed');
    const reservation = observation.reservation;
    if (!same(reservation, binding) || typeof reservation.id !== 'string' || !reservation.id || reservation.id.length > 4096
      || /[\x00-\x1f\x7f]/.test(reservation.id) || typeof reservation.expires_at !== 'string' || reservation.expires_at.length > 64 || Date.parse(reservation.expires_at) <= this.now()
      || !Number.isFinite(Date.parse(reservation.expires_at))) return this.uncertain(journal, 'host_reservation_invalid');
    if (bindingHash(this.prepared(binding.run_id, binding.context_sha256)) !== journal.binding_sha256) return this.uncertain(journal, 'prepared_context_changed');
    let decision: NativeAuthorization;
    try { decision = await this.deadline(signal => this.deps.authorizeStart(binding, reservation, signal), this.selectionTimeout); }
    catch { decision = { allowed: false, reason: 'authority_unavailable' }; }
    journal = this.read(binding.run_id);
    if (journal.phase === 'terminal') return view(journal);
    if (journal.start_offered) return this.reconcileRun(journal);
    if (decision?.allowed !== true || Date.parse(reservation.expires_at) <= this.now()) {
      const reason = decision?.allowed ? 'host_reservation_expired' : this.denialReason(decision);
      return this.cancelReservation(await this.update(journal,{phase:'cancelling',reason,
        reservation_release:{reservation:{run_id:binding.run_id,node_id:binding.node_id,context_sha256:binding.context_sha256,
          id:reservation.id,expires_at:reservation.expires_at},reason:'worker_release_unconfirmed'}}));
    }
    if (!this.owns(binding)) return this.uncertain(journal, 'claim_lost');
    if (bindingHash(this.prepared(binding.run_id, binding.context_sha256)) !== journal.binding_sha256) return this.uncertain(journal, 'prepared_context_changed');
    const issued = this.now();
    const issued_at = new Date(issued).toISOString();
    const until = Math.min(issued + 10_000, Date.parse(reservation.expires_at));
    if (until <= issued) return view(await this.update(journal, { phase: 'authorization_deferred', reason: 'host_reservation_expired' }));
    const grant: NativeStartGrant = { run_id: binding.run_id, node_id: binding.node_id, context_sha256: binding.context_sha256,
      reservation_id: reservation.id, expires_at: new Date(until).toISOString(), token: randomBytes(32).toString('hex') };
    // The grant is passed only to the worker, never written into public state.
    journal = await this.update(journal, { phase: 'start_offered', start_offered: true, reason: undefined,
      start_grant: { reservation: { run_id: binding.run_id, node_id: binding.node_id, context_sha256: binding.context_sha256,
        id: reservation.id, expires_at: reservation.expires_at }, issued_at, expires_at: grant.expires_at, token_sha256: hash(grant.token) } });
    if (until <= this.now()) return this.uncertain(journal, 'authority_expired_before_start');
    // The commit wait may have withdrawn the start: recheck right before the token leaves.
    const committed = this.read(binding.run_id);
    if (fenced(committed) || committed.start_grant?.token_sha256 !== hash(grant.token)) return this.uncertain(committed, 'start_unconfirmed');
    if (!this.owns(binding)) return this.uncertain(committed, 'claim_lost');
    try { return await this.observed(journal, await this.deadline(signal => this.deps.transport.start(binding, grant, signal))); }
    catch { return this.uncertain(journal, 'start_unconfirmed'); }
  }
  private async receiveResult(journal: Journal, receipt: string): Promise<NativeDispatchView> {
    journal = await this.update(journal, { terminal_observed: true });
    if (typeof receipt !== 'string' || Buffer.byteLength(receipt) > MAX_JSON) return this.uncertain(journal, 'worker_receipt_invalid');
    const name = `receipt-${hash(receipt)}.json`;
    const path = join(this.runPath(journal.binding.run_id), name);
    if (!existsSync(path)) {
      if (readdirSync(this.runPath(journal.binding.run_id)).filter(name => /^receipt-[a-f0-9]{64}\.json$/.test(name)).length >= 4) return this.uncertain(journal, 'worker_result_changed_repeatedly');
      try { await commitFileAtomic(path, receipt, 0o600, process.platform !== 'win32'); }
      catch (error) { this.persistenceUncertain = true; throw error; }
    }
    const pending = await this.update(journal, { phase: 'result_pending', receipt_file: name, receipt_sha256: hash(receipt), reason: undefined });
    return this.importResult(pending);
  }

  private reservationReleased(binding: NativeDispatchBinding, reservation: NativeHostReservation, proof: NativeReservationRelease, exitedJob?: string): boolean {
    return !!proof && same(proof,binding) && proof.reservation_id===reservation.id
      && (exitedJob === undefined || proof.exited_job_invocation === exitedJob)
      && proof.capacity_released===true && proof.dispatch_started===false;
  }

  /** Persist cancellation before transport. This permanently fences the old
   * run out of start permission. Release its central claim only after durable
   * proof that the original unused physical reservation is gone. */
  private async cancelReservation(previous: Journal): Promise<NativeDispatchView> {
    let journal=this.read(previous.binding.run_id);
    if (journal.phase==='cancelled') return view(journal);
    const cancellation=journal.reservation_release!;
    if (!cancellation.proof) {
      let proof: NativeReservationRelease;
      try {proof=await this.deadline(signal=>this.deps.transport.releaseReservation(journal.binding,cancellation.reservation,signal));}
      catch {return view(journal);}
      if (!this.reservationReleased(journal.binding,cancellation.reservation,proof,cancellation.exited_job_invocation)) {
        return view(await this.update(journal,{reservation_release:{...cancellation,reason:'worker_release_mismatch'}}));
      }
      journal=await this.update(journal,{reservation_release:{reservation:cancellation.reservation,exited_job_invocation:cancellation.exited_job_invocation,proof:{
        run_id:proof.run_id,node_id:proof.node_id,context_sha256:proof.context_sha256,reservation_id:proof.reservation_id,
        exited_job_invocation:cancellation.exited_job_invocation,capacity_released:true,dispatch_started:false}}});
    }
    // A cold reader may see the proof rename before its directory sync.
    try {await flushDirectory(this.runPath(journal.binding.run_id),process.platform!=='win32');}
    catch(error) {this.persistenceUncertain=true;throw error;}
    await this.deps.claims.cancelNativeReservation(this.deps.coordinatorNodeId,journal.binding.profile,journal.binding.work_id,
      journal.binding,journal.reservation_release!.reservation.id,journal.reservation_release!.proof!);
    return view(await this.update(journal,{phase:'cancelled'}));
  }
  private async importResult(previous: Journal): Promise<NativeDispatchView> {
    const journal = this.read(previous.binding.run_id);
    if (journal.phase === 'terminal') return this.finishTerminal(journal);
    if (!journal.receipt_file || !/^receipt-[a-f0-9]{64}\.json$/.test(journal.receipt_file)) throw Error('Native receipt spool is missing or unsupported');
    const path = join(this.runPath(journal.binding.run_id), journal.receipt_file);
    if (hash(readPrivate(path)) !== journal.receipt_sha256) return this.uncertain(journal, 'worker_receipt_changed');
    if (bindingHash(this.prepared(journal.binding.run_id, journal.binding.context_sha256)) !== journal.binding_sha256) return this.uncertain(journal, 'prepared_binding_changed');
    let terminal: Journal;
    try {
      const acknowledgement = await this.deps.claims.completeNative(this.deps.coordinatorNodeId, journal.binding.profile, journal.binding.work_id,
        // Rust's acknowledgement digest identifies its canonical JSON payload;
        // receipt_sha256 above guards the exact spool bytes, including formatting.
        journal.binding, () => this.deps.recordCanonicalResult({ bindingFile: join(this.contextPath(journal.binding.run_id), 'binding.json'), receiptFile: path }));
      terminal = await this.update(journal, { phase: 'terminal', acknowledgement, reason: undefined });
    } catch { return view(await this.update(journal, { phase: 'result_pending', reason: 'canonical_import_unconfirmed' })); }
    return this.finishTerminal(terminal);
  }

  /** Completion of business work and physical release are independent facts.
   * Persist intent before the idempotent worker command. A lost reply retries
   * that same release; it never reimports, reauthorizes or starts the job. */
  private async finishTerminal(previous: Journal): Promise<NativeDispatchView> {
    let terminal = await this.cleanHistory(previous);
    if (terminal.worker_release?.phase==='released' && terminal.worker_release.context_history_cleaned) {
      // A cold reader may see a rename whose directory sync never completed.
      try { await flushDirectory(this.runPath(terminal.binding.run_id), process.platform !== 'win32'); }
      catch (error) { this.persistenceUncertain=true; throw error; }
      return view(terminal);
    }
    const reservation = terminal.start_grant?.reservation;
    const save = async (worker_release: WorkerRelease) => {
      const current = this.read(terminal.binding.run_id);
      terminal = { ...current, worker_release, updated_at: new Date(this.now()).toISOString() };
      await this.write(terminal, current);
      return view(terminal);
    };
    if (!reservation) return save({phase:'pending',context_history_cleaned:false,reason:'reservation_unavailable'});
    // Retain any earlier physical-release proof while retrying only cleanup.
    const pending: WorkerRelease = terminal.worker_release?.phase==='released'
      ? terminal.worker_release : {phase:'pending',context_history_cleaned:false,reason:'worker_release_unconfirmed'};
    await save(pending);
    let result: NativeWorkerRelease;
    try { result = await this.deadline(signal => this.deps.transport.releaseResult(terminal.binding, reservation, signal)); }
    catch { return view(terminal); }
    if (!result || !same(result,terminal.binding) || result.reservation_id!==reservation.id
      || result.receipt_sha256!==terminal.acknowledgement!.receipt_sha256
      || typeof result.capacity_released!=='boolean' || typeof result.context_history_cleaned!=='boolean'
      || (!result.capacity_released && result.context_history_cleaned)) {
      return save({...pending,reason:'worker_release_mismatch'});
    }
    if (!result.capacity_released) return view(terminal);
    return save({phase:'released',context_history_cleaned:result.context_history_cleaned,
      ...(!result.context_history_cleaned ? {reason:'worker_history_cleanup_pending' as const} : {})});
  }

  /** Keep the compact request/policy/binding/receipt journal permanently, but
   * reclaim history copies only after the canonical result is acknowledged.
   * Fixed owned filenames only; never recurse or delete a run directory. */
  private async cleanHistory(terminal: Journal): Promise<Journal> {
    if (terminal.history_cleaned) return terminal;
    let reason: string | undefined;
    try {
      const context = this.contextPath(terminal.binding.run_id);
      const manifest = readJson<{ history_chunks: number }>(join(context, 'manifest.json'));
      if (!Number.isInteger(manifest.history_chunks) || manifest.history_chunks < 1 || manifest.history_chunks > 8) throw Error('Unsupported history count');
      for (let index = 0; index < manifest.history_chunks; index++) {
        const path = join(context, `history-${String(index).padStart(4, '0')}.jsonl`);
        if (!existsSync(path)) continue;
        const info = lstatSync(path);
        if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || (process.platform !== 'win32'
          && (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0))) throw Error('History is not an owned private file');
        unlinkSync(path);
      }
      await flushDirectory(context, process.platform !== 'win32');
    } catch { reason = 'history_cleanup_pending'; }
    const current = this.read(terminal.binding.run_id);
    const updated = { ...current, history_cleaned: !reason, reason };
    await this.write(updated, current); return updated;
  }
}
