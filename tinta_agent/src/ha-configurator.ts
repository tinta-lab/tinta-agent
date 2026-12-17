import * as fs from 'fs';
import * as path from 'path';
import * as http from 'http';
import { HAWebSocketClient } from './websocket-ha';

// RFC1918 ranges cover cloudflared running anywhere on the local network.
// Cloudflare CDN IPs are included for reverse-proxy setups (non-tunnel).
const TRUSTED_PROXIES = [
  '127.0.0.1',
  '::1',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
];

export interface HAConfiguratorOptions {
  haHost: string;
  haPort: number;
  token: string;
  ssl: boolean;
  externalUrl: string;
  supervisorProxy?: boolean;
  managesNetwork: boolean; // see Credentials
  // Home Assistant from 2026.8 on (ha-remote-access.ts). False: it still
  // reads configuration.yaml.
  trustTunnel: () => Promise<boolean>;
}

// Shorter than the client's own request timeout: external_url is a
// best-effort improvement, not a precondition — so it must fail fast.
const HA_WS_COMMAND_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

// config/core/update (external_url/internal_url) has never existed as a
// REST route — HA only ever exposed it as a WebSocket command, the one its
// own frontend "General" settings page uses. The previous implementation
// called POST /api/config/core/update over plain HTTP and always got a 404,
// on every HA version, not just a specific one. Both read (get_config) and
// write (config/core/update) go through the Agent's own already-connected
// HA WebSocket client instead — no second connection is opened here, and a
// failed/absent HA WS simply skips this step (see configureHAForTunnel).
async function setExternalUrl(haClient: HAWebSocketClient, opts: HAConfiguratorOptions): Promise<void> {
  const config = await withTimeout(
    haClient.sendCommand<{ external_url?: string }>({ type: 'get_config' }),
    HA_WS_COMMAND_TIMEOUT_MS,
    'get_config',
  );
  const currentExternal = config?.external_url ?? '';

  if (currentExternal === opts.externalUrl) {
    console.log(`[HA Configurator] external_url already set to ${opts.externalUrl} ✓`);
    return;
  }

  // In supervisor proxy mode haHost is 'supervisor' — use HA_INTERNAL_URL env or skip internal_url.
  const internalUrl = process.env.HA_INTERNAL_URL ?? (opts.supervisorProxy ? undefined : `http${opts.ssl ? 's' : ''}://${opts.haHost}:${opts.haPort}`);
  await withTimeout(
    haClient.sendCommand({
      type: 'config/core/update',
      external_url: opts.externalUrl,
      ...(internalUrl ? { internal_url: internalUrl } : {}),
    }),
    HA_WS_COMMAND_TIMEOUT_MS,
    'config/core/update',
  );

  // Trust but verify: config/core/update resolving doesn't by itself prove
  // HA actually applied it, so re-read the same way applications page would.
  const confirmed = await withTimeout(
    haClient.sendCommand<{ external_url?: string }>({ type: 'get_config' }),
    HA_WS_COMMAND_TIMEOUT_MS,
    'get_config (verify)',
  );
  if (confirmed?.external_url !== opts.externalUrl) {
    throw new Error(
      `HA accepted config/core/update but external_url reads back as ` +
        `${JSON.stringify(confirmed?.external_url)}, not ${JSON.stringify(opts.externalUrl)}`,
    );
  }
  console.log(`[HA Configurator] external_url configured ✓`);
}

// Inserts use_x_forwarded_for/trusted_proxies into an existing inline
// `http:` block, matching its indentation. Without them HA answers every
// request that arrives through the tunnel with 400 Bad Request, so this used
// to be a silent "remote access doesn't work" on any HA whose http: section
// already existed (e.g. for ssl or a custom port). Returns null when the
// block isn't a plain inline mapping we can safely extend.
export function addTrustedProxiesToHttpSection(content: string): string | null {
  const lines = content.split('\n');
  const start = lines.findIndex(l => /^http:\s*(#.*)?$/.test(l));
  if (start === -1) return null; // `http: !include ...` or similar — leave it
  let end = start + 1;
  let indent = '';
  while (end < lines.length && (/^\s+\S/.test(lines[end]) || lines[end].trim() === '')) {
    if (!indent && /^\s+\S/.test(lines[end])) indent = lines[end].match(/^(\s+)/)![1];
    end++;
  }
  if (!indent) indent = '  ';
  const block = lines.slice(start + 1, end).join('\n');
  const insert: string[] = [];
  if (!/^\s+use_x_forwarded_for:/m.test(block)) insert.push(`${indent}use_x_forwarded_for: true`);
  insert.push(`${indent}trusted_proxies:`, ...TRUSTED_PROXIES.map(ip => `${indent}${indent}- ${ip}`));
  lines.splice(start + 1, 0, ...insert);
  return lines.join('\n');
}

const HTTP_BLOCK = [
  '',
  '# Tinta Agent — Cloudflare Tunnel proxy configuration',
  'http:',
  '  use_x_forwarded_for: true',
  '  trusted_proxies:',
  ...TRUSTED_PROXIES.map(ip => `    - ${ip}`),
  '',
].join('\n');

// Home Assistant from 2026.8 on has taken it over and shows a repair notice
// as long as it is there. Only exactly what we wrote; anything changed since
// belongs to the household.
export function removeOwnHttpBlock(configDir = process.env.HA_CONFIG_DIR ?? '/config'): void {
  const file = path.join(configDir, 'configuration.yaml');
  try {
    const content = fs.readFileSync(file, 'utf8');
    if (!content.includes(HTTP_BLOCK)) return;
    fs.writeFileSync(file, content.replace(HTTP_BLOCK, ''), 'utf8');
    console.log('[HA Configurator] Removed our http: section — Home Assistant keeps these settings itself now ✓');
  } catch { /* not readable: nothing of ours to remove */ }
}

// Returns true if configuration needs a restart (was changed).
function ensureHttpTrustedProxies(configDir: string): boolean {
  const log = (m: string) => console.log(`[HA Configurator] ${m}`);

  // Clean up old package file if we created it before (causes duplicate key errors).
  const pkgFile = path.join(configDir, 'packages', 'tinta_http.yaml');
  try {
    if (fs.existsSync(pkgFile)) {
      fs.unlinkSync(pkgFile);
      log('Removed stale packages/tinta_http.yaml');
    }
  } catch { /* ignore */ }

  const configFile = path.join(configDir, 'configuration.yaml');
  let content: string;
  try { content = fs.readFileSync(configFile, 'utf8'); }
  catch { log('Could not read configuration.yaml — skipping http config'); return false; }

  const hasHttpSection = /^http:/m.test(content);
  const hasTrustedProxies = /trusted_proxies:/m.test(content);
  // If RFC1918 or the Cloudflare ranges are already present, we consider it configured.
  const hasRfc1918 = content.includes('192.168.0.0/16') || content.includes('10.0.0.0/8');

  if (hasHttpSection && hasTrustedProxies && hasRfc1918) {
    log('http.trusted_proxies already configured ✓');
    return false;
  }

  if (hasHttpSection && hasTrustedProxies && !hasRfc1918) {
    // Patch: add RFC1918 ranges right after 'trusted_proxies:' line.
    const patched = content.replace(
      /([ \t]*trusted_proxies:[ \t]*\n)/,
      `$1    - 10.0.0.0/8\n    - 172.16.0.0/12\n    - 192.168.0.0/16\n`,
    );
    if (patched !== content) {
      fs.writeFileSync(configFile, patched, 'utf8');
      log('Added RFC1918 ranges to existing trusted_proxies ✓');
      return true;
    }
    return false;
  }

  if (hasHttpSection && !hasTrustedProxies) {
    const patched = addTrustedProxiesToHttpSection(content);
    if (patched === null) {
      log('⚠ http: section exists but could not be patched safely (e.g. !include) — add trusted_proxies manually');
      return false;
    }
    fs.writeFileSync(configFile, patched, 'utf8');
    log('Added trusted_proxies to existing http: section ✓');
    return true;
  }

  // No http: section at all — append a complete one.
  fs.appendFileSync(configFile, HTTP_BLOCK, 'utf8');
  log('Appended http.trusted_proxies to configuration.yaml ✓');
  return true;
}

async function restartHACore(supervisorToken: string): Promise<void> {
  return new Promise(resolve => {
    const req = http.request(
      { host: 'supervisor', port: 80, path: '/core/restart', method: 'POST',
        headers: { Authorization: `Bearer ${supervisorToken}`, 'Content-Type': 'application/json' } },
      res => { res.resume(); res.on('end', resolve); },
    );
    req.on('error', e => {
      console.warn(`[HA Configurator] Could not trigger HA Core restart: ${e.message}`);
      resolve();
    });
    req.end();
  });
}

export async function configureHAForTunnel(
  opts: HAConfiguratorOptions,
  haClient: HAWebSocketClient | undefined,
): Promise<void> {
  const log = (msg: string) => console.log(`[HA Configurator] ${msg}`);

  if (!opts.externalUrl) {
    log('TINTA_EXTERNAL_URL not set — skipping HA auto-configuration');
    return;
  }

  // external_url — best-effort; don't abort trusted_proxies setup if this
  // fails, or if the HA WebSocket itself isn't up: this runs again after
  // every reconnect (agent.ts).
  if (!haClient?.isConnected()) {
    log('HA WebSocket not connected — skipping external_url configuration');
  } else {
    try {
      await setExternalUrl(haClient, opts);
    } catch (err: any) {
      console.warn(`[HA Configurator] Could not set external_url: ${err.message}`);
    }
  }

  if (!opts.managesNetwork) {
    log('Installed before 2026.12.0 — network settings are left as they are');
    return;
  }

  // trusted_proxies — runs independently of external_url result
  try {
    if (await opts.trustTunnel()) return;
    const configDir = process.env.HA_CONFIG_DIR ?? '/config';
    const needsRestart = ensureHttpTrustedProxies(configDir);

    if (needsRestart && opts.supervisorProxy && opts.token) {
      log('Restarting HA Core to apply trusted_proxies...');
      await restartHACore(opts.token);
      log('HA Core restart triggered ✓');
    } else if (needsRestart) {
      log('⚠ Restart HA Core manually to apply trusted_proxies');
    }
  } catch (err: any) {
    console.warn(`[HA Configurator] access through the tunnel: ${err.message}`);
  }
}
