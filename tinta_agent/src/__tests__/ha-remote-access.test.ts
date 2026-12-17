import * as fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureHAForTunnel, removeOwnHttpBlock } from '../ha-configurator';
import { RemoteAccess } from '../ha-remote-access';
import type { HAWebSocketClient } from '../websocket-ha';

const refusal = (code: string) => Object.assign(new Error(code), { code });

// Home Assistant's web server and its settings (homeassistant/components/http).
class FakeWebServer {
  server!: Server;
  stable: any;
  pending: any = null;
  slot = 'stable';
  starting = false;
  restarts = 0;
  commands: string[] = [];
  onRestart = () => {};

  readonly client = {
    isConnected: () => true,
    sendCommand: async (p: any) => {
      this.commands.push(p.type);
      if (p.type === 'http/config') {
        return structuredClone({ stable: this.stable, pending: this.pending, active_config_type: this.slot });
      }
      if (p.type === 'http/config/configure') {
        if (this.starting) throw refusal('not_running');
        if ('created_at' in p.config) throw refusal('invalid_format');
        this.pending = { ...p.config, created_at: 'now', error: null, error_message: null };
        this.restart();
        return { restart: true };
      }
      if (p.type === 'http/config/promote') {
        [this.stable, this.pending, this.slot] = [this.pending, null, 'stable'];
        return null;
      }
      throw refusal('unknown_command');
    },
  } as unknown as HAWebSocketClient;

  restart() {
    this.restarts++;
    this.slot = this.pending && !this.pending.error ? 'pending' : 'stable';
    this.onRestart();
  }
  async start() {
    this.server = createServer((req, res) => {
      const active = this.slot === 'pending' ? this.pending : this.stable;
      const trusted = active.use_x_forwarded_for && active.trusted_proxies.includes('127.0.0.1/32');
      res.statusCode = req.headers['x-forwarded-for'] && !trusted ? 400 : 200;
      res.end();
    });
    await new Promise<void>(r => this.server.listen(0, '127.0.0.1', r));
    this.stable = {
      server_port: (this.server.address() as AddressInfo).port, ip_ban_enabled: true,
      created_at: 'before', error: null, error_message: null,
    };
  }
}

describe('RemoteAccess', () => {
  let ha: FakeWebServer;
  let access: RemoteAccess;
  let logs: string[];
  const onAddress = vi.fn();
  const onTrusted = vi.fn();
  const agent = () => new RemoteAccess({
    haClient: ha.client, host: '127.0.0.1', onAddress, onTrusted, log: m => logs.push(m),
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    logs = [];
    ha = new FakeWebServer();
    await ha.start();
    access = agent();
  });
  afterEach(() => { access.stop(); ha.server.close(); vi.useRealTimers(); });

  it('adds its own address to the settings, keeps the rest, and confirms them', async () => {
    const port = ha.stable.server_port;
    expect(await access.ensure()).toBe(true);
    expect(ha.restarts).toBe(1);
    expect(onTrusted).not.toHaveBeenCalled();
    await access.ensure(); // connected again
    expect(ha.pending).toBeNull();
    expect(ha.stable).toMatchObject({
      server_port: port, ip_ban_enabled: true, use_x_forwarded_for: true, trusted_proxies: ['127.0.0.1/32'],
    });
    expect(onAddress).toHaveBeenLastCalledWith({ port, ssl: false });
    expect(onTrusted).toHaveBeenCalledTimes(1);
    await access.ensure();
    expect(ha.restarts).toBe(1);
  });

  it('touches nothing where the tunnel already gets through', async () => {
    Object.assign(ha.stable, { use_x_forwarded_for: true, trusted_proxies: ['127.0.0.1/32', '10.0.0.0/8'] });
    await access.ensure();
    expect(ha.commands).toEqual(['http/config']);
  });

  it('never confirms or replaces what someone else is trying out', async () => {
    ha.pending = { ...ha.stable, ip_ban_enabled: false, use_x_forwarded_for: true, trusted_proxies: ['127.0.0.1/32'] };
    ha.slot = 'pending';
    await access.ensure();
    ha.pending = { ...ha.stable, ip_ban_enabled: false };
    await access.ensure();
    expect(ha.commands).toEqual(['http/config', 'http/config']);
  });

  it('does not restart Home Assistant over and over', async () => {
    await access.ensure();
    Object.assign(ha.pending, { error: 'not_promoted' }); // Home Assistant went back
    ha.restart();
    await access.ensure();
    await access.ensure();
    expect(ha.commands.filter(c => c === 'http/config/configure')).toHaveLength(1);
    expect(logs.at(-1)).toContain('needs a look');
  });

  it('waits until Home Assistant has started', async () => {
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...a: any[]) =>
      real(fn, ms === 30_000 ? 20 : ms, ...a)) as any);
    ha.starting = true;
    await access.ensure();
    expect(ha.restarts).toBe(0);
    ha.starting = false;
    await vi.waitFor(() => expect(ha.restarts).toBe(1));
    spy.mockRestore();
  });

  it('reports a port that does not answer, without changing anything', async () => {
    await new Promise(r => ha.server.close(r));
    await access.ensure();
    expect(onAddress).toHaveBeenCalledTimes(1);
    expect(ha.commands).toEqual(['http/config']);
    expect(logs.at(-1)).toContain('does not answer');
  });
});

describe('configuration.yaml', () => {
  let dir: string;
  const file = () => path.join(dir, 'configuration.yaml');
  const run = (trustTunnel: () => Promise<boolean>, managesNetwork = true) => configureHAForTunnel({
    haHost: 'x', haPort: 1, token: '', ssl: false, externalUrl: 'https://hub.example.test', managesNetwork, trustTunnel,
  }, undefined);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tinta-'));
    process.env.HA_CONFIG_DIR = dir;
    fs.writeFileSync(file(), 'default_config:\n');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => { delete process.env.HA_CONFIG_DIR; vi.restoreAllMocks(); });

  it('is only written for versions that read it', async () => {
    await run(async () => true);
    expect(fs.readFileSync(file(), 'utf8')).toBe('default_config:\n');
    await run(async () => { throw new Error('connection lost'); });
    expect(fs.readFileSync(file(), 'utf8')).toBe('default_config:\n');
    await run(async () => false);
    expect(fs.readFileSync(file(), 'utf8')).toContain('use_x_forwarded_for: true');
  });

  it('and all other network settings stay as they are where the agent was installed before', async () => {
    const trustTunnel = vi.fn(async () => false);
    await run(trustTunnel, false);
    expect(trustTunnel).not.toHaveBeenCalled();
    expect(fs.readFileSync(file(), 'utf8')).toBe('default_config:\n');
  });

  it('loses our section once it is no longer read, and only ours', async () => {
    await run(async () => false);
    fs.appendFileSync(file(), 'light:\n');
    removeOwnHttpBlock(dir);
    expect(fs.readFileSync(file(), 'utf8')).toBe('default_config:\nlight:\n');

    const own = 'http:\n  use_x_forwarded_for: true\n  trusted_proxies:\n    - 10.0.0.0/8\n';
    fs.writeFileSync(file(), own);
    removeOwnHttpBlock(dir);
    expect(fs.readFileSync(file(), 'utf8')).toBe(own);
  });
});
