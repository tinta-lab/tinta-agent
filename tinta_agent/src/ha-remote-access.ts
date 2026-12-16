import * as http from 'http';
import * as https from 'https';
import type { HAWebSocketClient } from './websocket-ha';

// Where Home Assistant listens. Core points the tunnel at it.
export interface HaAddress {
  port: number;
  ssl: boolean;
}

export interface RemoteAccessDeps {
  haClient: HAWebSocketClient;
  host: string; // the name the tunnel uses for Home Assistant
  onAddress: (address: HaAddress) => void;
  onTrusted: () => void;
  log: (msg: string) => void;
}

const PROBE_TIMEOUT_MS = 10_000;
const RETRY_MS = 30_000;
// Add-ons live in this network, with an address that changes.
const ADDON_NETWORK = '172.30.32.0/23';

// Since 2026.8 Home Assistant keeps its web server settings itself; `http:` in
// configuration.yaml is read once, at the very first start at the latest, and
// ignored afterwards. New installations listen on port 80 instead of 8123.
//
// Requests through the tunnel are refused (400) unless Home Assistant trusts
// the address they come from. So: ask the way the tunnel asks and, only if
// that is refused, add this address to the settings. Home Assistant restarts
// with them and goes back to the old ones unless they are confirmed within
// five minutes.
export class RemoteAccess {
  private changed = false; // at most once per start of the agent
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: RemoteAccessDeps) {}

  // After every connect to Home Assistant. False: this version still reads
  // configuration.yaml (ha-configurator.ts).
  async ensure(): Promise<boolean> {
    const { haClient, host, onAddress, onTrusted, log } = this.deps;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;

    let settings: any;
    try {
      settings = await haClient.sendCommand({ type: 'http/config' });
    } catch (e: any) {
      if (e.code === 'unknown_command') return false;
      throw e;
    }
    const { stable, pending, active_config_type: slot } = settings;
    const trial = slot === 'pending' && !!pending;
    if (!trial && slot !== 'stable') {
      log('Remote access: Home Assistant runs with emergency settings — left alone');
      return true;
    }
    const active = trial ? pending : stable;
    const address = { port: active.server_port, ssl: !!active.ssl_certificate };
    onAddress(address);

    const probe = await askAsTunnel(host, address);
    if (probe.status === null) {
      log(`Remote access: Home Assistant does not answer on port ${address.port} (${probe.error})`);
      this.retry();
      return true;
    }
    const wanted = withTrust(stable, probe.from);
    if (probe.status !== 400) {
      if (trial && same(pending, wanted)) {
        await haClient.sendCommand({ type: 'http/config/promote' });
        log('Remote access: settings confirmed ✓');
      }
      onTrusted();
      return true;
    }
    if (pending && !pending.error) {
      log('Remote access: refused, but someone is changing the web server settings — waiting');
      this.retry();
      return true;
    }
    if (this.changed || same(stable, wanted)) {
      log('Remote access: refused although the settings are right — needs a look at Settings > System > Network');
      return true;
    }
    this.changed = true;
    log(`Remote access: Home Assistant refuses the tunnel — trusting ${probe.from}, restarting Home Assistant`);
    try {
      await haClient.sendCommand({ type: 'http/config/configure', config: wanted });
    } catch (e: any) {
      if (e.code !== 'not_running' && haClient.isConnected()) throw e;
      this.changed = e.code !== 'not_running'; // still starting: ask again
      this.retry();
    }
    return true;
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  private retry() {
    this.timer = setTimeout(() => {
      this.ensure().catch(e => this.deps.log(`Remote access: ${e.message}`));
    }, RETRY_MS);
  }
}

const META = ['created_at', 'error', 'error_message'];
const strip = (config: Record<string, any>) =>
  Object.fromEntries(Object.entries(config).filter(([k]) => !META.includes(k)));

function withTrust(config: Record<string, any>, from: string): Record<string, any> {
  return {
    ...strip(config),
    use_x_forwarded_for: true,
    trusted_proxies: [...new Set([...(config.trusted_proxies ?? []), from])],
  };
}

function same(a: Record<string, any>, b: Record<string, any>): boolean {
  const flat = (c: Record<string, any>) => JSON.stringify(Object.entries(strip(c)).sort(([x], [y]) => (x < y ? -1 : 1)));
  return flat(a) === flat(b);
}

// A request as cloudflared passes it on. `from`: our address as Home
// Assistant sees it, as a network.
function askAsTunnel(
  host: string,
  { port, ssl }: HaAddress,
): Promise<{ status: number | null; from: string; error?: string }> {
  return new Promise(resolve => {
    let from = '';
    const req = (ssl ? https : http).get(
      {
        host, port, path: '/manifest.json', agent: false,
        headers: { 'X-Forwarded-For': '203.0.113.1' }, // documentation address
        ...(ssl ? { rejectUnauthorized: false } : {}), // issued for another name
      },
      res => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, from });
      },
    );
    req.on('socket', s => s.once('connect', () => { from = network(s.localAddress ?? ''); }));
    req.on('error', e => resolve({ status: null, from, error: e.message }));
    req.setTimeout(PROBE_TIMEOUT_MS, () => req.destroy(new Error('timeout')));
  });
}

function network(address: string): string {
  const ip = address.replace(/^::ffff:/, '');
  if (/^172\.30\.3[23]\./.test(ip)) return ADDON_NETWORK;
  return `${ip}/${ip.includes(':') ? 128 : 32}`;
}
