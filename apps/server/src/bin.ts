#!/usr/bin/env node

import { sweepChatAttachmentsAtStartup } from './managerChat/chatAttachments.js';
import './legacySettings.js';
import { createAuthorizedWebSocketServer } from './webSocketAuth.js';
import { startModelPriceRefresh } from './modelPricing.js';
import { helperPriceExtractor } from './modelPriceHelper.js';
import { DeviceAccess } from './deviceAccess.js';
import { createServer as createExpressServer, initializeSkillBank } from './server.js';
import { createServer as createHttpServer } from 'http';
import { createWebSocketHandler } from './wsServer.js';
import { validateNodeRole, workerMemoryEnvironment } from './nodeRole.js';
import { runNodeRole, runProfileList, findGahBinary } from './gahCli.js';
import { NativeWorker } from './nativeWorker.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isGahCliAvailable } from './gahCli.js';
import { chooseDefaultProfile, defaultProfile } from './defaultProfile.js';
import { getProviderRegistry } from './provider/ProviderRegistry.js';
import { RegistryService } from './registryService.js';
import { getCoordinatorIdentity } from './coordinatorIdentity.js';
import { markReadinessCheck } from './serverReadiness.js';
import { resolveWebRoot } from './webRoot.js';
import {
  InvalidBindHostError,
  resolveBindHost,
  networkExposureWarning,
  validateBindHost
} from './bindHost.js';
import { startChatMaintenanceScheduler, stopChatMaintenanceScheduler } from './managerChat/chatMaintenance.js';
import { scheduledChatDeps } from './managerChat/scheduledChatRunner.js';
import { ScheduledChatTasks } from './scheduledChatTasks.js';
import { previewProxy } from './managerChat/previewProxy.js';
import { grantAgentMemoryGateway } from './managerChat/childEnv.js';
import { ActivityFeed } from './activityFeed.js';
import { WebPushNotifications } from './webPush.js';
import { apnsFromEnvironment } from './apns.js';
import { channelDelivery, commandDelivery, deliverToAll } from './notifyDelivery.js';
import { AuthHealthMonitor, AuthHealthProber, configureChatAuthHealth } from './authHealth.js';
import { LoginRepairBroker, LoginRepairs, loadProviderKeys } from './loginRepair.js';
import { WorkerUpdateBroker } from './workerUpdateBroker.js';
import { AgentCliVersions } from './agentCliVersions.js';
import { AgentCliFleet } from './agentCliRoutes.js';
import { WorkerUpdateService } from './workerUpdate.js';
import { createCliRouterModelRefresher, createCliRouterQuotaObserver } from './cliRouter.js';
import { startQuotaRefreshScheduler } from './quotaRefreshScheduler.js';
import { startMemorySampler } from './diagnostics.js';
import { terminals } from './terminals.js';
import { drainDurableWork } from './atomicFile.js';

const PORT = parseInt(process.env.PORT || '3773');
const HOST = resolveBindHost();

// launchd and systemd logs carry no timestamps; restart timing is diagnosed
// from these lines.
function logLifecycle(message: string) {
  console.log(`${new Date().toISOString()} ${message}`);
}

async function main() {
  try {
    validateBindHost(HOST);
  } catch (error) {
    if (error instanceof InvalidBindHostError) {
      console.error(`Failed to start server: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }

  logLifecycle('Starting Parasaur server...');
  // Previews must never point back at the control plane, whatever port it
  // ends up on; the proxy's own PORT parse is only a fallback.
  previewProxy.configure({ protectedPorts: [PORT] });
  // Keys repaired from another device (#1272) apply to checks and backends.
  loadProviderKeys();

  const node = validateNodeRole(await runNodeRole());
  const memoryEnvironment = workerMemoryEnvironment(node, process.env.COORDINATOR_TOKEN);
  Object.assign(process.env, memoryEnvironment);
  // Agent children get an allow-listed environment; worker memory hooks
  // receive only the gateway variables, never the token under its own name.
  grantAgentMemoryGateway(memoryEnvironment);
  console.log(`Node role: ${node.role}; central URL: ${node.central_url ?? '(unset)'}`);
  if (node.role === 'central') initializeSkillBank(node);

  const coordinatorIdentity = getCoordinatorIdentity(undefined, PORT);
  const deviceAccess = node.role === 'central' ? new DeviceAccess() : undefined;
  const registryService = new RegistryService(node.role === 'worker' ? null : undefined, coordinatorIdentity.advertised_url, PORT);
  const webPushNotifications = node.role === 'central' ? new WebPushNotifications() : undefined;
  const apnsNotifications = node.role === 'central' ? apnsFromEnvironment() : undefined;
  const activityFeed = new ActivityFeed(undefined, node.role === 'central' ? deliverToAll([
    webPushNotifications && ((event) => webPushNotifications.deliverActivity(event, id => deviceAccess!.canApprovePairing(id))),
    apnsNotifications && ((event) => apnsNotifications.deliverActivity(event, id => deviceAccess!.canApprovePairing(id))),
    channelDelivery(coordinatorIdentity.advertised_url),
    commandDelivery(coordinatorIdentity.advertised_url)
  ]) : undefined);

  // Every node checks its own logins; central watches the fleet's (#1271).
  const authHealthProber = new AuthHealthProber();
  const authHealthMonitor = node.role === 'central'
    ? new AuthHealthMonitor(
      { nodeId: coordinatorIdentity.node_id, nodeName: coordinatorIdentity.display_name, prober: authHealthProber },
      () => registryService.getCachedObservations()
    )
    : undefined;
  if (authHealthMonitor) {
    registryService.onChange(() => authHealthMonitor.observationsChanged());
    configureChatAuthHealth(authHealthMonitor);
  }
  // A repair reports success only after this node's login check has re-run.
  const loginRepairs = new LoginRepairs({ nodeId: coordinatorIdentity.node_id, onSuccess: () => authHealthProber.refresh() });
  const loginRepairBroker = node.role === 'central'
    ? new LoginRepairBroker({
      localNodeId: coordinatorIdentity.node_id,
      local: loginRepairs,
      registry: registryService,
      onRemoteSuccess: (nodeId) => { void registryService.checkNodeHealth(nodeId).catch(() => undefined); }
    })
    : undefined;

  const cliRouterQuotaObserver = node.role === 'central' ? createCliRouterQuotaObserver() : undefined;

  // Issue #1416: a worker runs release updates on central's instruction;
  // central brokers the fleet's updates and sweeps opted-in nodes.
  const workerUpdates = node.role === 'worker' ? new WorkerUpdateService() : undefined;
  const workerUpdateBroker = node.role === 'central'
    ? new WorkerUpdateBroker({ localNodeId: coordinatorIdentity.node_id, registry: registryService })
    : undefined;
  const agentCliVersions = new AgentCliVersions(coordinatorIdentity);
  const agentCliFleet = node.role === 'central' ? new AgentCliFleet(agentCliVersions, registryService) : undefined;
  let stopWorkerAutoUpdate: (() => void) | undefined;

  // A central or standalone node serves the dashboard itself unless the
  // operator pointed PARASAUR_WEB_ROOT elsewhere or emptied it (#1327). A worker
  // has no dashboard.
  const webRoot = node.role === 'worker' ? null : resolveWebRoot(process.env.PARASAUR_WEB_ROOT);
  process.env.PARASAUR_WEB_ROOT = webRoot ?? '';

  const scheduledChatTasks = node.role === 'central' ? new ScheduledChatTasks(scheduledChatDeps()) : undefined;

  // Create Express app
  const app = createExpressServer({
    coordinatorPort: PORT,
    node,
    scheduledChatTasks,
    deviceAccess,
    registryService,
    nativeDispatchRoot:node.role==='central'?join(process.env.XDG_STATE_HOME??join(homedir(),'.local','state'),'gah','native-dispatch'):undefined,
    nativeWorker:node.role==='worker' && process.platform==='linux'?new NativeWorker({
      root:join(process.env.XDG_STATE_HOME??join(homedir(),'.local','state'),'gah','native-worker'),
      nodeId:coordinatorIdentity.node_id,binary:findGahBinary(),config:process.env.PARASAUR_CONFIG_PATH,
      profiles:runProfileList,centralToken:()=>process.env.COORDINATOR_TOKEN,
      draining:()=>workerUpdates?.draining() ?? false,
    }):undefined,
    webPushNotifications,
    apnsNotifications,
    activityFeed,
    authHealthProber,
    authHealthMonitor,
    loginRepairs,
    loginRepairBroker,
    workerUpdates,
    workerUpdateBroker,
    agentCliVersions,
    agentCliFleet,
    cliRouterQuotaObserver
  });
  
  // Create HTTP server from Express app
  const server = createHttpServer(app);
  
  // Create WebSocket server
  const wss = createAuthorizedWebSocketServer(server, node.role, deviceAccess, Date.now, app.locals.gitLabIdentity);
  
  // Check GAH CLI availability (real status/dispatch data is loaded
  // on-demand per WebSocket connection in wsServer.ts's sendWelcomeMessage,
  // not cached at startup).
  const cliAvailable = await isGahCliAvailable();
  if (cliAvailable) {
    console.log('Parasaur CLI is available - using real CLI integration');
  } else {
    console.log('Parasaur CLI not found - running in limited mode');
  }
  markReadinessCheck(
    'rustBackend',
    cliAvailable,
    cliAvailable ? undefined : 'gah CLI not found'
  );

  // Initialize provider registry with default profile
  const providerRegistry = getProviderRegistry();
  // Chosen before the first client connects, so nothing starts on a profile
  // this installation does not have.
  // A CLI that cannot list profiles leaves the default alone; it must never
  // stop the server from starting.
  if (cliAvailable) {
    chooseDefaultProfile(await runProfileList().catch(() => null));
  }

  // Set up WebSocket handler
  createWebSocketHandler(wss, {
    registryService,
    coordinatorIdentity,
    node,
    activityFeed,
    authHealthMonitor,
    // Background delivery must not depend on an open dashboard. Poll every
    // configured profile, but only while some device is registered for push.
    backgroundProfiles: node.role === 'central' && cliAvailable
      ? async () => {
        const devices = (webPushNotifications?.list().count ?? 0) + (apnsNotifications?.list().count ?? 0);
        return devices > 0 ? (await runProfileList()).map((profile) => profile.name) : [];
      }
      : undefined,
    onChatLifecycle: (event) => {
      void apnsNotifications?.deliverChatLifecycle(event).catch((error) => {
        console.error(`[apns] chat lifecycle delivery failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  });
  markReadinessCheck('webSocket', true);
  // Replay accepted hooks only after the shared fleet dispatcher is ready.
  app.locals.gitLabEventsQueue?.start();
  
  // Node liveness scheduler (issue #883): polls registered nodes on an
  // interval instead of only reacting to dashboard/dispatch activity, so a
  // node with nothing currently dispatching to it still gets flagged if it
  // goes dark. No-op when no nodes are registered.
  if (node.role === 'central') registryService.startLivenessScheduler();

  // Issue #1416: opted-in nodes update themselves whenever central sees
  // them behind; the sweep is quiet when nothing is eligible.
  if (workerUpdateBroker) {
    const timer = setInterval(() => {
      void agentCliFleet?.scheduledUpdate();
      workerUpdateBroker!.autoUpdateSweep().catch((error) => {
        console.error(`Worker auto-update sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 5 * 60_000);
    timer.unref?.();
    stopWorkerAutoUpdate = () => clearInterval(timer);
  }

  // Chat maintenance scheduler (#1036): settles chat sessions whose branch's
  // PR merged/closed (or whose issue closed) on a bounded interval instead
  // of only at the daily prune, so "the work shipped" is visible while it
  // still matters.
  if (node.role === 'central') startChatMaintenanceScheduler();
  // Before listening, so no upload is in flight: reclaim a crash's leftover
  // attachment temp files, orphaned blobs and expired drafts.
  if (node.role === 'central') {
    await sweepChatAttachmentsAtStartup().catch(() => console.warn('Chat attachment startup sweep failed; leftovers are retried at the next upload.'));
  }

  let stopRouterModelRefresh: (() => void) | undefined;
  let stopRouterQuotaRefresh: (() => void) | undefined;
  let stopQuotaRefresh: (() => Promise<void>) | undefined;
  // Start HTTP server
  let stopNativeReconciliation:(()=>void)|undefined;
  server.listen(PORT, HOST, () => {
    if(app.locals.nativeDispatchBroker) {
      let checking=false;
      const reconcile=async()=>{
        if(checking) return;checking=true;
        try {await app.locals.nativeDispatchBroker.reconcilePending();}
        catch {console.warn('Native dispatch reconciliation unavailable; existing runs remain held.');}
        finally {checking=false;}
      };
      const timer=setInterval(()=>{void reconcile();},10_000);timer.unref();
      stopNativeReconciliation=()=>clearInterval(timer);void reconcile();
    }
    logLifecycle(`Parasaur server listening on ${HOST}:${PORT}`);
    scheduledChatTasks?.start();
    // A slow ledger/availability read must not hide health and repair APIs.
    // The registry owns its pending, failed and recovered readiness state.
    void providerRegistry.refreshAllFromGah().catch(() => {
      markReadinessCheck('providerRegistry', false, 'Provider status initialization failed');
    });
    // Model prices: checked a few seconds after start when a day old, then daily.
    if (process.env.PARASAUR_DISABLE_PRICE_REFRESH !== '1') startModelPriceRefresh(helperPriceExtractor(defaultProfile()), logLifecycle);
    console.log(`WebSocket server available on ws://${HOST}:${PORT}`);
    console.log(`Health check available on http://${HOST}:${PORT}/health`);
    if (webRoot) {
      console.log(`Dashboard served from ${webRoot}`);
    } else if (node.role !== 'worker') {
      console.warn('No dashboard is served: apps/web is not built and PARASAUR_WEB_ROOT is not set. Run `gah update`, or set PARASAUR_WEB_ROOT to a built web app.');
    }
    const warning = networkExposureWarning(HOST);
    if (warning) {
      console.warn(warning);
    }
    // Memory timeline for Settings → Diagnostics and `gah diag export`.
    startMemorySampler();
    stopRouterModelRefresh = createCliRouterModelRefresher().start();
    // After listening: login checks spawn provider CLIs and must never delay health.
    if (cliAvailable) {
      authHealthProber.start();
      stopQuotaRefresh = startQuotaRefreshScheduler();
      stopRouterQuotaRefresh = cliRouterQuotaObserver?.start();
    }
  });
  
  // Close listeners immediately and terminate the quota process tree before
  // exit; keep-alive or WebSocket connections do not hold up shutdown.
  let shuttingDown = false;
  const shutdown = async () => {
    // A second signal stops at once, without waiting for a slow disk.
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    logLifecycle('Shutting down...');
    // Nothing below may hold the stop indefinitely: the quota process cleanup
    // takes at most 10 s, and this timer ends the process regardless.
    setTimeout(() => { logLifecycle('Shutdown did not finish in 11 s; exiting'); process.exit(1); }, 11_000);
    // Accept no new state changes; finish the ones already accepted, but not
    // for so long that a stalled disk holds the stop indefinitely. This runs
    // alongside the cleanup below.
    const drained = drainDurableWork(5000);
    registryService.stopLivenessScheduler();
    app.locals.gitLabEventsQueue?.stop();
    stopChatMaintenanceScheduler();
    scheduledChatTasks?.close();
    stopWorkerAutoUpdate?.();
    stopNativeReconciliation?.();
    authHealthProber.stop();
    const terminalsClosed = terminals.closeAll();
    server.close();
    stopRouterQuotaRefresh?.();
    stopRouterModelRefresh?.();
    await stopQuotaRefresh?.();
    await terminalsClosed;
    if (!await drained) logLifecycle('Stopped waiting for the disk after 5 s; state changes still in progress were not acknowledged');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((error) => {
  console.error('Failed to start server:', error);
  process.exit(1);
});
