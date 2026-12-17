import * as http from 'http';
import * as os from 'os';
import * as fs from 'fs';
import { HAWebSocketClient } from './websocket-ha';
import { TintaCoreSocket } from './websocket-core';
import { buildHACommand } from './entities';
import { configureHAForTunnel, removeOwnHttpBlock } from './ha-configurator';
import { RemoteAccess, type HaAddress } from './ha-remote-access';
import { copyAvatar } from './ha-support-user';
import { countSupportActivity } from './ha-activity-log';
import { haRequest, type HaHttpConfig } from './ha-http';
import { applyTemplate } from './ha-templates';
import { ensureAccessToggleEntity, ACCESS_TOGGLE_ENTITY } from './ha-access-toggle';
import { showConnectedBanner } from './ha-banner';
import { ensureTunnelRunning, stopTunnel } from './cloudflared-tunnel';
import { SupportSession } from './support-session';
import { enrollWithRetry, normalizeInstallToken, type Credentials } from './enrollment';
import { createSetupNotifier, installPageUrl } from './setup-notice';
import { isSelfUpdateAllowed } from './self-update-guard';

const AGENT_VERSION    = '2026.12.0';
const CORE_WS          = process.env.TINTA_CORE_WS ?? 'wss://api.tinta-lab.de/tinta/ws';
const CREDENTIALS_PATH = '/data/tinta_credentials.json';
const SESSION_PATH     = '/data/tinta_support_session.json';

// When HA_HOST=homeassistant the agent is running as a HA Supervisor addon.
// In that case all HA traffic must go through the supervisor proxy (supervisor:80).
const SUPERVISOR_PROXY = process.env.HA_HOST === 'homeassistant';
const HA_HOST = SUPERVISOR_PROXY ? 'supervisor' : (process.env.HA_HOST ?? 'supervisor');
const HA_PORT = SUPERVISOR_PROXY ? 80 : parseInt(process.env.HA_PORT ?? '8123', 10);

// ── Enrollment ────────────────────────────────────────────────────────
// Credentials type and the retry/backoff logic live in ./enrollment.ts —
// extracted for the same reason support-expiry-timer.ts was: agent.ts
// itself exports nothing, so this couldn't be unit tested in place.

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function loadOrEnroll(notifier: ReturnType<typeof createSetupNotifier>): Promise<Credentials> {
  // 1. Persisted credentials from previous enrollment
  if (fs.existsSync(CREDENTIALS_PATH)) {
    try {
      const saved = JSON.parse(fs.readFileSync(CREDENTIALS_PATH, 'utf8')) as Credentials;
      if (saved.clientId && saved.agentToken) {
        console.log('[Tinta Agent] Loaded credentials from storage');
        return saved;
      }
    } catch { /* corrupt file — fall through */ }
  }

  // 2. One-time install token enrollment
  const installToken = normalizeInstallToken(process.env.TINTA_INSTALL_TOKEN ?? '');
  if (installToken) {
    const coreBase = CORE_WS.replace('wss://', 'https://').replace('ws://', 'http://').replace('/tinta/ws', '');
    const installUrl = installPageUrl(coreBase, installToken);
    const enrolled = await enrollWithRetry(coreBase, installToken, {
      fetchFn: fetch,
      sleepFn: sleep,
      log: (msg) => console.log(msg),
      warn: (msg) => console.warn(msg),
      error: (msg) => console.error(msg),
      onStatus: (status) => {
        void notifier.show(status, status.kind === 'waiting_consent' ? installUrl : null);
      },
    });
    const creds: Credentials = { ...enrolled, managesNetwork: true };
    await notifier.clear();
    try { fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(creds, null, 2)); }
    catch (e: any) { console.warn('[Tinta Agent] Could not persist credentials:', e.message); }
    console.log(`[Tinta Agent] Enrolled as client ${creds.clientId}`);
    return creds;
  }

  // 3. Legacy env vars (standalone/PM2 deployments — no HA add-on options UI)
  const clientId = process.env.TINTA_CLIENT_ID;
  const agentToken = process.env.TINTA_AGENT_TOKEN;
  if (!clientId || !agentToken) {
    // Was process.exit(1): HA then just shows the add-on as stopped. Stay up
    // and tell the installer what's missing; saving a code in the add-on
    // config restarts the add-on, which is what gets us out of here.
    console.error('[Tinta Agent] No credentials: set tinta_install_token in the add-on configuration');
    await notifier.show({ kind: 'missing_code' }, null);
    for (;;) await sleep(60 * 60 * 1000);
  }
  return {
    clientId,
    agentToken,
    externalUrl: process.env.TINTA_EXTERNAL_URL ?? '',
    tunnelToken: process.env.TINTA_TUNNEL_TOKEN ?? null,
  };
}

// ── Self-update via HA Supervisor ─────────────────────────────────────

async function triggerSelfUpdate(targetVersion: string): Promise<void> {
  // Defense-in-depth: refuse a downgrade even if it slipped past the
  // backend's own guard (tinta-lab backend/src/common/agent-version.ts).
  if (!isSelfUpdateAllowed(AGENT_VERSION, targetVersion)) {
    console.warn(`[Tinta Agent] Refusing self-update: target ${targetVersion} is not newer than installed ${AGENT_VERSION}`);
    return;
  }
  const supervisorToken = process.env.SUPERVISOR_TOKEN;
  if (!supervisorToken) { console.log('[Tinta Agent] No SUPERVISOR_TOKEN — skipping self-update'); return; }
  const body = targetVersion ? JSON.stringify({ version: targetVersion }) : '{}';
  return new Promise(resolve => {
    const req = http.request(
      { host: 'supervisor', port: 80, path: '/addons/self/update', method: 'POST',
        headers: { Authorization: `Bearer ${supervisorToken}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      res => { console.log(`[Tinta Agent] Supervisor update: HTTP ${res.statusCode}`); resolve(); },
    );
    req.on('error', e => { console.warn('[Tinta Agent] Supervisor update error:', e.message); resolve(); });
    req.end(body);
  });
}

let haClient: HAWebSocketClient;
let coreSocket: TintaCoreSocket;
const startTime = Date.now();

// ── System metrics ────────────────────────────────────────────────────

function getCpuPercent(): number {
  const cpus = os.cpus();
  let idle = 0, total = 0;
  for (const cpu of cpus) {
    for (const t of Object.values(cpu.times)) total += t;
    idle += cpu.times.idle;
  }
  return 100 - (100 * idle / total);
}

function getMemPercent(): number {
  const t = os.totalmem(), f = os.freemem();
  return ((t - f) / t) * 100;
}

function getDiskPercent(): number {
  try {
    const statfs = (fs as any).statfsSync;
    if (typeof statfs === 'function') {
      const s = statfs('/');
      return ((s.blocks - s.bfree) / s.blocks) * 100;
    }
    return 0;
  } catch { return 0; }
}

function getUptimeSeconds(): number {
  return Math.floor((Date.now() - startTime) / 1000);
}

// ── HA version via REST API ───────────────────────────────────────────

const HA_HTTP: HaHttpConfig = {
  host: HA_HOST,
  port: HA_PORT,
  token: process.env.SUPERVISOR_TOKEN ?? '',
  ssl: !SUPERVISOR_PROXY && process.env.HA_SSL === 'true',
  supervisorProxy: SUPERVISOR_PROXY,
};

async function getHAVersion(): Promise<string | null> {
  if (!HA_HTTP.token) return null;
  try { return JSON.parse((await haRequest(HA_HTTP, 'GET', '/api/config')).body)?.version ?? null; }
  catch { return null; }
}

// ── Main ──────────────────────────────────────────────────────────────

async function main() {
  // HA first: needs only SUPERVISOR_TOKEN, and lets enrollment report its
  // progress as an HA notification instead of only in the add-on log.
  haClient = new HAWebSocketClient({
    host: HA_HOST,
    port: HA_PORT,
    token: process.env.SUPERVISOR_TOKEN ?? '',
    ssl: !SUPERVISOR_PROXY && process.env.HA_SSL === 'true',
    supervisorProxy: SUPERVISOR_PROXY,
  });
  try {
    await haClient.connect();
    log('Connected to Home Assistant');
  } catch (err: any) {
    log('Failed to connect to HA:', err.message, '— continuing anyway');
  }

  const creds = await loadOrEnroll(createSetupNotifier(haClient));
  const CLIENT_ID   = creds.clientId;
  const AGENT_TOKEN = creds.agentToken;
  const EXTERNAL_URL = creds.externalUrl || process.env.TINTA_EXTERNAL_URL || '';

  let haVersion = (await getHAVersion()) ?? 'unknown';
  log(`Starting v${AGENT_VERSION} | HA ${haVersion} | client ${CLIENT_ID}`);

  // Start the managed Cloudflare Tunnel immediately using whatever token we
  // already have persisted (covers cold start before Core is reachable).
  // Re-confirmed/updated below on every successful `register` ack, which is
  // what actually picks it up for agents enrolled before this existed.
  ensureTunnelRunning(creds.tunnelToken);

  coreSocket = new TintaCoreSocket(CORE_WS, CLIENT_ID, AGENT_TOKEN, AGENT_VERSION, () => haVersion);
  const support = new SupportSession({
    haClient,
    file: SESSION_PATH,
    countActivity: (userId, from) => countSupportActivity(HA_HTTP, userId, from),
    sendReport: report => coreSocket.sendSessionReport(report),
    sendToggle: enabled => coreSocket.sendAccessToggle(enabled),
    log,
  });
  copyAvatar();

  let haAddress: HaAddress | null = null;
  const remoteAccess = new RemoteAccess({
    haClient,
    host: process.env.HA_HOST ?? 'homeassistant', // not the Supervisor proxy
    onAddress: address => {
      haAddress = address;
      coreSocket.sendHaAddress(address);
    },
    onTrusted: () => removeOwnHttpBlock(),
    log,
  });

  // The only Home Assistant event that concerns us is the client's switch for
  // support access. Device names and states stay in the home (Tinta Lab
  // Datenschutz).
  haClient.onEvent(event => {
    const next = event.data?.new_state;
    if (next?.entity_id !== ACCESS_TOGGLE_ENTITY) return;
    const before = event.data.old_state?.state;
    const restored = !before || before === 'unavailable' || before === 'unknown';
    support.switched(next.state, restored).catch(e => log(`Access switch: ${e.message}`));
  });
  await haClient.subscribeEvents('state_changed').catch(e => log(`Subscribe: ${e.message}`));
  // Now and after every reconnect: Home Assistant may have been restarted or
  // updated, and what Core or the clock asked for meanwhile is still to do.
  haClient.onReady(async () => {
    haVersion = (await getHAVersion()) ?? haVersion;
    // These two can't wait until everything is loaded: access that has to be
    // closed, and network settings Home Assistant undoes unless confirmed.
    await support.haReady();
    await configureHAForTunnel({
      haHost: HA_HOST,
      haPort: HA_PORT,
      token: process.env.SUPERVISOR_TOKEN ?? '',
      ssl: !SUPERVISOR_PROXY && process.env.HA_SSL === 'true',
      externalUrl: EXTERNAL_URL,
      supervisorProxy: SUPERVISOR_PROXY,
      managesNetwork: creds.managesNetwork === true,
      trustTunnel: () => remoteAccess.ensure(),
    }, haClient);
    await haClient.started();
    await ensureAccessToggleEntity(haClient);
  });

  // Core hands back the current tunnel token on every successful register —
  // this is what makes the tunnel self-heal for agents enrolled before it
  // was auto-managed, and picks up a recreated tunnel automatically without
  // needing a fresh install link.
  coreSocket.onRegistered((tunnelToken) => {
    support.coreReady();
    if (haAddress) coreSocket.sendHaAddress(haAddress);
    ensureTunnelRunning(tunnelToken);
    if (tunnelToken && tunnelToken !== creds.tunnelToken) {
      creds.tunnelToken = tunnelToken;
      try { fs.writeFileSync(CREDENTIALS_PATH, JSON.stringify(creds, null, 2)); }
      catch (e: any) { log(`Could not persist updated tunnel token: ${e.message}`); }
    }
  });

  // Remote command handler
  coreSocket.onCommand(async cmd => {
    const { domain, service, serviceData } = buildHACommand(cmd.haEntityId, cmd.action, cmd.data ?? {});
    await haClient.callService(domain, service, serviceData);
    log(`Executed: ${domain}.${service} on ${cmd.haEntityId}`);
  });

  // Template apply handler
  coreSocket.onApplyTemplate(async template => {
    log(`Template ${template.slug}: ${await applyTemplate(haClient, HA_HTTP, template)}`);
  });

  // Support access: what Core says should be; support-session.ts makes it so.
  coreSocket.onSupportAccess(({ enabled, password, accessLogId, grantedAt, expiresAt }) =>
    enabled && password && accessLogId
      ? support.open({ password, accessLogId, grantedAt, expiresAt })
      : support.close(),
  );

  // A specific support employee connected — name them in the banner
  coreSocket.onSupportConnected(async (accessedByName, expiresAt) => {
    if (!support.isOpen()) return;
    await showConnectedBanner(haClient, accessedByName, expiresAt);
  });

  // Self-update handler — Core instructs agent to trigger HA Supervisor update
  coreSocket.onSelfUpdate(async (targetVersion: string) => {
    log(`Self-update → v${targetVersion || 'latest'}`);
    await triggerSelfUpdate(targetVersion);
  });

  // Remote diagnostics provider
  coreSocket.onDiagnostics(() => ({
    clientId: CLIENT_ID,
    agentVersion: AGENT_VERSION,
    haVersion,
    haConnected: haClient.isConnected(),
    uptimeSeconds: getUptimeSeconds(),
    nodeVersion: process.version,
    platform: `${os.platform()}/${os.arch()}`,
    cpuPercent: getCpuPercent(),
    memPercent: getMemPercent(),
    diskPercent: getDiskPercent(),
    timestamp: new Date().toISOString(),
  }));

  coreSocket.connect();

  // Health server for Docker HEALTHCHECK / Proxmox monitoring
  http.createServer((req, res) => {
    const status = {
      status: 'ok',
      clientId: CLIENT_ID,
      agentVersion: AGENT_VERSION,
      haConnected: haClient.isConnected(),
      coreConnected: coreSocket.isConnected(),
      uptimeSeconds: getUptimeSeconds(),
    };
    res.writeHead(haClient.isConnected() ? 200 : 503);
    res.end(JSON.stringify(status));
  }).listen(3100, () => log('Health server on :3100'));

  // Metrics every 5 minutes (numbers only)
  setInterval(async () => {
    if (!haClient.isConnected()) return;
    try {
      // Counted here; the states themselves are never sent.
      const states = await haClient.getStates();

      const deviceCount     = states.filter(s => !s.entity_id.startsWith('automation.')).length;
      const automationCount = states.filter(s => s.entity_id.startsWith('automation.')).length;

      coreSocket.sendMetrics({
        clientId: CLIENT_ID,
        cpuPercent: getCpuPercent(),
        memPercent: getMemPercent(),
        diskPercent: getDiskPercent(),
        deviceCount,
        automationCount,
        uptimeSeconds: getUptimeSeconds(),
      });

      log(`Metrics: ${deviceCount} devices, ${automationCount} automations`);
    } catch (err: any) {
      log('Metrics:', err.message);
    }
  }, 5 * 60 * 1000);
}

function log(...args: any[]) {
  console.log(`[Tinta Agent] ${args.join(' ')}`);
}

main().catch(err => {
  console.error('[Tinta Agent] Fatal:', err);
  process.exit(1);
});

process.on('SIGTERM', () => {
  log('Shutting down...');
  stopTunnel();
  haClient?.disconnect();
  coreSocket?.disconnect();
  process.exit(0);
});
