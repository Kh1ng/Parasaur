import type { RequestHandler } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { link, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { commitFileAtomic, durableWork, flushDirectory } from './atomicFile.js';

type Operation =
  | 'compute_output.discard'
  | 'compute_journal.cleanup'
  | 'gitlab.dead_letter.retry'
  | 'gitlab.dead_letter.discard'
  | 'agents.update'
  | 'loop.start'
  | 'loop.stop'
  | 'dispatch.cancel'
  | 'hold.set'
  | 'hold.clear'
  | 'availability.clear'
  | 'ledger.clear_attempts'
  | 'route_approval.grant'
  | 'route_approval.revoke'
  | 'external_approval.grant'
  | 'external_approval.deny'
  | 'external_approval.revoke'
  | 'backend_instance.set_enabled'
  | 'backend_instance.configure'
  | 'backend_instance.authenticate'
  | 'git.commit'
  | 'git.publish'
  | 'git.update'
  | 'config.routing_candidate.add'
  | 'config.routing_candidate.remove'
  | 'config.routing_candidate.move'
  | 'config.prompt_policy.set'
  | 'config.prompt_policy.reset'
  | 'config.prompt_policy.rollback'
  | 'messaging_bridge.pair'
  | 'messaging_bridge.revoke'
  | 'push_subscription.add'
  | 'push_subscription.remove'
  | 'apns_device.add'
  | 'apns_device.remove'
  | 'activity.record'
  | 'auth.repair.start'
  | 'cli_router.configure'
  | 'cli_router.routing'
  | 'cli_router.account'
  | 'cli_router.refresh';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
/** Identifies this server process in receipts, together with its pid. */
const BOOT = randomBytes(8).toString('hex');
type ReceiptState = 'reserved' | 'started' | 'completed' | 'failed';
const alive = (pid: unknown) => {
  if (!Number.isInteger(pid)) return false;
  try { process.kill(pid as number, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

// JSON object order is not part of the request's meaning; array order is.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

/** Protect fixed, non-streaming HTTP operations after authentication. A durable
 * exclusive receipt prevents repeats across restarts and concurrent servers.
 * Duplicate requests return 409: callers must inspect current state, never
 * silently retry with a new key. No response bodies or credentials are stored.
 * Every flush runs off the event loop; audit records are appended in call order.
 * A receipt appears under its name only when complete (the store needs hard
 * links), and a shutdown drain waits for receipt and audit writes already
 * started. The receipt records how far its request got: `reserved` (the
 * action has not run), `started`, then `completed` or `failed`. A retry may
 * run the action again only when the receipt is still `reserved` and the
 * process that wrote it has stopped.
 */
export function mutationSafety(nodeId: string, directory = process.env.PARASAUR_MUTATION_STORE_PATH ?? resolve('config/mutations')): (operation: Operation) => RequestHandler {
  const syncDirectory = () => flushDirectory(directory, true);
  // A stop can leave a temporary receipt behind. Live writes finish in
  // seconds, so an hour-old temporary file has no writer.
  try {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      if (name.endsWith('.tmp') && Date.now() - statSync(path).mtimeMs > 60 * 60 * 1000) rmSync(path, { force: true });
    }
  } catch { /* No store yet. */ }

  /** Move an abandoned `reserved` receipt aside so the key can be reserved again.
   * Only one caller can move it; false when another already did. */
  async function takeOver(path: string, abandoned: { boot?: string }): Promise<boolean> {
    const aside = `${path}.${randomBytes(6).toString('hex')}.abandoned.tmp`;
    try { await rename(path, aside); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    // ponytail: put back a receipt that another reclaimer created in between;
    // a third concurrent reclaimer of one crashed key is not handled.
    if (JSON.parse(await readFile(aside, 'utf8')).boot !== abandoned.boot) { await link(aside, path); await rm(aside, { force: true }); return false; }
    await rm(aside, { force: true });
    return true;
  }

  let audit: Promise<unknown> = Promise.resolve();
  function append(record: object): Promise<void> {
    const line = `${JSON.stringify({ schema_version: 1, timestamp: new Date().toISOString(), node_id: nodeId, ...record })}\n`;
    // Records outcomes of accepted requests, so a shutdown drain still admits it.
    const current = durableWork(() => audit.catch(() => undefined).then(async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = await open(join(directory, 'audit.jsonl'), 'a+', 0o600);
      try {
        const { size } = await file.stat();
        const tail = Buffer.alloc(1);
        if (size > 0 && ((await file.read(tail, 0, 1, size - 1)).bytesRead !== 1 || tail[0] !== 10)) throw new Error('Incomplete audit record');
        await file.writeFile(line);
        await file.sync();
      }
      finally { await file.close(); }
      // Persist the directory entry too when this append first creates the log.
      await syncDirectory();
    }), true);
    audit = current;
    return current;
  }

  // Express 4 does not catch a rejected handler; pass it to the error handler.
  return operation => (req, res, next) => void (async () => {
    res.setHeader('Cache-Control', 'no-store');
    const principal = res.locals.authPrincipal;
    const actor = principal?.kind === 'owner' ? 'owner' : principal?.kind === 'device' ? `device:${principal.id}` : 'unauthenticated';
    const key = req.get('Idempotency-Key');
    const target = digest(canonical({ params: req.params, body: req.body ?? null, query: req.query }));
    const operationId = digest(canonical([nodeId, actor, operation, key ?? null]));
    const record = { actor, operation, operation_id: operationId, target_digest: target };
    const reject = async (status: number, code: string, message: string, state?: ReceiptState) => {
      try { await append({ ...record, result: 'rejected', reason: code, status }); }
      catch { return res.status(503).json({ error: 'mutation_storage_unavailable', message: 'Cannot record this operation. No new action was started.' }); }
      return res.status(status).json({ error: code, message, operationId, ...(state ? { state } : {}) });
    };
    if (actor === 'unauthenticated') return reject(401, 'authentication_required', 'Authenticate before changing node state.');
    if ((
      operation === 'agents.update' ||
      operation === 'ledger.clear_attempts' ||
      operation === 'compute_output.discard' ||
      operation === 'compute_journal.cleanup' ||
      operation.startsWith('gitlab.dead_letter.') ||
      operation.startsWith('route_approval.') ||
      operation.startsWith('external_approval.') ||
      operation.startsWith('backend_instance.') ||
      operation.startsWith('config.routing_candidate.') ||
      operation.startsWith('config.prompt_policy.') ||
      operation.startsWith('messaging_bridge.') ||
      operation.startsWith('cli_router.')
    ) && principal.kind !== 'owner') return reject(403, 'owner_required', 'This operation requires owner access.');
    if (!key || !/^[A-Za-z0-9_-]{16,128}$/.test(key)) return reject(400, 'idempotency_key_required', 'Supply an Idempotency-Key of 16–128 letters, digits, underscores, or hyphens.');

    const path = join(directory, `${operationId}.json`);
    const receipt = { ...record, pid: process.pid, boot: BOOT };
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      // ponytail: receipts are retained indefinitely; add indexed archival if
      // operator traffic makes this directory large, never expire replay guards.
      // Write and flush the receipt under a private name, then link it into
      // place: link is the exclusive create, and a stop between steps never
      // leaves an incomplete receipt under the key.
      const create = () => durableWork(async () => {
        const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
        try {
          const file = await open(temporary, 'wx', 0o600);
          try { await file.writeFile(JSON.stringify({ ...receipt, state: 'reserved' })); await file.sync(); }
          finally { await file.close(); }
          try { await link(temporary, path); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
        } finally { await rm(temporary, { force: true }); }
        await syncDirectory();
        return true;
      });
      let created = await create();
      if (!created) {
        // Malformed/partial receipts fail closed. They never authorize a retry.
        let previous = JSON.parse(await readFile(path, 'utf8'));
        if (previous.state === 'reserved' && previous.boot !== BOOT && !alive(previous.pid) && await takeOver(path, previous)) {
          created = await create();
          if (!created) previous = JSON.parse(await readFile(path, 'utf8'));
        }
        if (!created) {
          if (previous.target_digest !== target) return reject(409, 'idempotency_conflict', 'This key was already used for different input.');
          return reject(409, 'mutation_already_accepted', 'This operation was already accepted and will not run again. Refresh its status before taking another action.', previous.state ?? 'started');
        }
      }
      await append({ ...record, result: 'accepted', reason: 'authorized' });
      // From here a retry must assume the action may have run.
      await durableWork(() => commitFileAtomic(path, JSON.stringify({ ...receipt, state: 'started' }), 0o600, true), true);
    } catch {
      return res.status(503).json({ error: 'mutation_storage_unavailable', message: 'Cannot record this operation. No new action was started.', operationId });
    }

    // These handlers end with JSON. Record the outcome before acknowledging
    // it; a failed terminal write retains the receipt and cannot rerun the action.
    const json = res.json.bind(res);
    res.json = body => {
      res.json = json;
      const result = res.statusCode < 400 ? 'completed' : 'failed';
      durableWork(async () => {
        await commitFileAtomic(path, JSON.stringify({ ...receipt, state: result }), 0o600, true);
        await append({ ...record, result, reason: 'http_result', status: res.statusCode });
      }, true).then(
        () => json(body),
        () => res.status(503).json({ error: 'mutation_outcome_unknown', message: 'The operation may have completed, but its outcome could not be recorded. Refresh status before taking another action.', operationId }),
      ).catch(error => console.error('Failed to send a mutation response:', error));
      return res;
    };
    res.setHeader('X-GAH-Operation-Id', operationId);
    next();
  })().catch(next);
}
