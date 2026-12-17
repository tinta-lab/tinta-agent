// The agent as it ships (Docker image) against a real Home Assistant and a
// stand-in for Tinta Core. Covers what fakes can't: whether Home Assistant
// really accepts what the agent asks for.
//
//   docker build -t tinta-agent:it . && npm run test:integration
//
// Uses host networking and ports 8124/3100: run it in CI or on a development
// machine.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { Server, type Socket } from 'socket.io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { HAWebSocketClient } from '../src/websocket-ha';
import templates from './templates.json';

const AGENT_IMAGE = process.env.AGENT_IMAGE ?? 'tinta-agent:it';
const HA_IMAGE = process.env.HA_IMAGE ?? 'ghcr.io/home-assistant/home-assistant:stable';
const PORT = 8124; // not the default: the agent has to find out
const HA = `http://127.0.0.1:${PORT}`;
const ORIGIN = `${HA}/`;
const INSTALL_CODE = '00000000-0000-4000-8000-000000000001';
const CLIENT_ID = '00000000-0000-4000-8000-000000000002';
const SWITCH = 'input_boolean.tinta_support_access';

const docker = (...args: string[]) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const until = <T>(fn: () => T | Promise<T>, timeout = 30_000) =>
  vi.waitFor(fn, { timeout, interval: 500 });

async function post(url: string, body: unknown, token?: string) {
  const form = body instanceof URLSearchParams;
  const res = await fetch(HA + url, {
    method: 'POST',
    headers: {
      ...(form ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: form ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any };
}
const status = async (token: string) =>
  (await fetch(`${HA}/api/config`, { headers: { Authorization: `Bearer ${token}` } })).status;

const throughTunnel = async () =>
  (await fetch(`${HA}/manifest.json`, { headers: { 'X-Forwarded-For': '203.0.113.7' } })).status;

async function tokenFor(code: string): Promise<string> {
  const res = await post('/auth/token', new URLSearchParams({
    grant_type: 'authorization_code', code, client_id: ORIGIN,
  }));
  return res.body.access_token;
}

// The way a person logs in; null = wrong name or password.
async function login(username: string, password: string): Promise<string | null> {
  const flow = await post('/auth/login_flow', {
    client_id: ORIGIN, handler: ['homeassistant', null], redirect_uri: ORIGIN,
  });
  const done = await post(`/auth/login_flow/${flow.body.flow_id}`, { client_id: ORIGIN, username, password });
  return done.body?.type === 'create_entry' ? tokenFor(done.body.result) : null;
}

describe('agent and Home Assistant', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tinta-it-'));
  const heard: [string, any][] = [];
  const of = (event: string) => heard.filter(([e]) => e === event).map(([, p]) => p);
  let http: HttpServer;
  let core: Server;
  let agent: Socket | undefined;
  let home: HAWebSocketClient; // the household, an administrator

  const states = async () => new Map((await home.getStates()).map(s => [s.entity_id as string, s]));
  const homeState = async (id: string) => (await states()).get(id)?.state;
  const grant = (accessLogId: string, password: string, ms = 60 * 60_000) =>
    agent!.emit('set_support_access', {
      enabled: true, password, accessLogId,
      grantedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + ms).toISOString(),
    });
  const supportUsers = async () =>
    (await home.sendCommand<any[]>({ type: 'config/auth/list' })).filter(u => u.name === 'Tinta Support');
  const supportLogin = (password: string) =>
    until(async () => {
      const token = await login('tinta-support', password);
      if (!token) throw new Error('support can not log in');
      return token;
    }, 60_000);

  beforeAll(async () => {
    const config = path.join(dir, 'config');
    const data = path.join(dir, 'data');
    fs.mkdirSync(config);
    fs.mkdirSync(data);
    docker('run', '-d', '--name', 'tinta-it-ha', '--network', 'host', '-e', `SETUP_PORT=${PORT}`, '-v', `${config}:/config`, HA_IMAGE);
    await until(async () => {
      if ((await fetch(`${HA}/api/onboarding`)).status !== 200) throw new Error('Home Assistant is starting');
    }, 300_000);
    const owner = await post('/api/onboarding/users', {
      client_id: ORIGIN, name: 'Owner', username: 'owner', password: 'owner-password', language: 'de',
    });
    home = new HAWebSocketClient({ host: '127.0.0.1', port: PORT, token: await tokenFor(owner.body.auth_code) });
    await home.connect();
    const agentToken = await home.sendCommand<string>({
      type: 'auth/long_lived_access_token', client_name: 'agent', lifespan: 1,
    });

    let port = 0;
    http = createServer((req, res) => {
      if (req.url !== `/install/${INSTALL_CODE}`) return; // socket.io
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        clientId: CLIENT_ID, agentToken: 'agent-token', externalUrl: 'https://hub.example.test', tunnelToken: null,
      }));
    });
    core = new Server(http);
    core.of('/tinta/ws').on('connection', socket => {
      agent = socket;
      socket.on('register', (_p, ack) => ack({ success: true, tunnelToken: null }));
      socket.onAny((event, payload) => heard.push([event, payload]));
    });
    await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
    port = (http.address() as AddressInfo).port;

    // As an earlier version left them: the first test is an update.
    fs.writeFileSync(path.join(data, 'tinta_credentials.json'), JSON.stringify({
      clientId: CLIENT_ID, agentToken: 'agent-token', externalUrl: 'https://hub.example.test', tunnelToken: null,
    }));
    docker(
      'run', '-d', '--name', 'tinta-it-agent', '--network', 'host',
      '-v', `${config}:/config`, '-v', `${data}:/data`,
      '-e', `TINTA_INSTALL_TOKEN=${INSTALL_CODE}`,
      '-e', `TINTA_CORE_WS=ws://127.0.0.1:${port}/tinta/ws`,
      '-e', 'HA_HOST=127.0.0.1', '-e', `HA_PORT=${PORT}`,
      '-e', `SUPERVISOR_TOKEN=${agentToken}`,
      '--entrypoint', 'node', AGENT_IMAGE, '/app/dist/agent.js',
    );
    await until(() => { if (!of('register').length) throw new Error('agent has not registered'); }, 60_000);
  });

  afterAll(async () => {
    for (const name of ['tinta-it-agent', 'tinta-it-ha']) {
      try {
        console.log(`--- ${name}\n${execFileSync('docker', ['logs', '--tail', '150', name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })}`);
        docker('rm', '-f', name);
      } catch { /* was not started */ }
    }
    home?.disconnect();
    await core?.close();
  });

  it('leaves the network settings of an existing installation alone', async () => {
    await until(async () => expect(await homeState(SWITCH)).toBe('off'));
    await new Promise(r => setTimeout(r, 15_000));
    expect(await throughTunnel()).toBe(400); // refused, and it stays that way
    expect(await home.sendCommand({ type: 'http/config' })).toMatchObject({ pending: null });
    expect(home.isConnected()).toBe(true); // not restarted
    expect(of('ha_address')).toEqual([]);

    docker('stop', 'tinta-it-agent');
    fs.rmSync(path.join(dir, 'data', 'tinta_credentials.json'));
    heard.length = 0;
    docker('start', 'tinta-it-agent');
    await until(() => expect(of('register').length).toBe(1), 60_000);
  });

  it('enrolls and creates the switch, switched off', async () => {
    expect(of('register')[0]).toMatchObject({ clientId: CLIENT_ID, jwt: 'agent-token' });
    expect(of('register')[0].haVersion).toMatch(/^20\d\d\.\d+/);
    await until(async () => expect(await homeState(SWITCH)).toBe('off'));
    expect((await home.sendCommand({ type: 'get_config' })).external_url).toBe('https://hub.example.test');
  });

  it('makes Home Assistant accept the tunnel, for good, and says where it listens', async () => {
    const settings = await until(async () => {
      const s = await home.sendCommand<any>({ type: 'http/config' });
      if (s.pending || !s.stable.use_x_forwarded_for) throw new Error('not confirmed yet');
      return s;
    }, 150_000);
    expect(settings).toMatchObject({ active_config_type: 'stable', revert_at: null });
    expect(settings.stable).toMatchObject({ server_port: PORT, trusted_proxies: ['127.0.0.1/32'] });
    expect(await throughTunnel()).toBe(200);
    await home.started(); // it was restarted for this
    await until(async () => expect(await homeState(SWITCH)).toBe('off'));
    expect(of('ha_address').at(-1)).toEqual({ port: PORT, ssl: false });
    expect(fs.readFileSync(path.join(dir, 'config', 'configuration.yaml'), 'utf8')).not.toContain('http:');
  });

  it('lets support in, and out again with everything it left behind', async () => {
    await home.sendCommand({ type: 'input_boolean/create', name: 'Bedroom lamp' });
    grant('session-1', 'first-password');
    const support = await supportLogin('first-password');
    expect(await status(support)).toBe(200);
    await until(async () => expect(await homeState(SWITCH)).toBe('on'));

    const turnOn = await post('/api/services/input_boolean/turn_on', { entity_id: 'input_boolean.bedroom_lamp' }, support);
    expect(turnOn.status).toBe(200);
    const ws = new HAWebSocketClient({ host: '127.0.0.1', port: PORT, token: support });
    await ws.connect();
    await ws.sendCommand({ type: 'config/auth/create', name: 'Helper', group_ids: ['system-admin'] });
    ws.disconnect();
    await new Promise(r => setTimeout(r, 8_000)); // the logbook writes every few seconds

    agent!.emit('set_support_access', { enabled: false });
    await until(async () => expect(await status(support)).toBe(401));
    expect(await login('tinta-support', 'first-password')).toBeNull();
    await until(() => expect(of('activity_log').length).toBe(1));
    expect(of('activity_log')[0]).toEqual({ clientId: CLIENT_ID, accessLogId: 'session-1', count: expect.any(Number) });
    expect(of('activity_log')[0].count).toBeGreaterThan(0);
    expect(of('security_alert')[0]).toMatchObject({
      accessLogId: 'session-1', anomalies: [{ type: 'new_admin_user' }],
    });
    const users = await home.sendCommand<any[]>({ type: 'config/auth/list' });
    expect(users.map(u => u.name)).not.toContain('Helper');
    await until(async () => expect(await homeState(SWITCH)).toBe('off'));
  });

  it.each(templates)('creates the template $slug, switched off', async template => {
    const commandId = `template-${template.slug}`;
    agent!.emit('apply_template', { commandId, ...template });
    const result = await until(() => {
      const r = of('template_result').find(x => x.commandId === commandId);
      if (!r) throw new Error('no answer yet');
      return r;
    }, 60_000);
    expect(result).toEqual({ commandId, slug: template.slug, success: true });
    const entity = [...(await states()).values()]
      .find(s => s.attributes.id === `tinta_${template.slug.replaceAll('-', '_')}`);
    expect(entity).toMatchObject({ state: 'off', attributes: { friendly_name: template.automation.alias } });
  });

  it('is back after a restart of Home Assistant, with what was asked meanwhile', async () => {
    const automations = [...(await states()).values()].filter(s => s.entity_id.startsWith('automation.'));
    const [used, unused] = automations.map(a => a.entity_id);
    await home.callService('automation', 'turn_on', { entity_id: used });

    home.callService('homeassistant', 'restart', {}).catch(() => {});
    await until(() => { if (home.isConnected()) throw new Error('still running'); }, 120_000);
    grant('session-2', 'second-password');

    const support = await until(async () => {
      const token = await login('tinta-support', 'second-password').catch(() => null);
      if (!token) throw new Error('support can not log in');
      return token;
    }, 180_000);
    await until(async () => {
      expect(await homeState(used)).toBe('on'); // the household's choice
      expect(await homeState(unused)).toBe('off');
    }, 120_000);
    expect(await throughTunnel()).toBe(200);

    // Asked while Home Assistant was still starting, and shown all the same.
    // The household ends it here: that counts at once, and Core is told.
    await until(async () => expect(await homeState(SWITCH)).toBe('on'));
    await home.callService('input_boolean', 'turn_off', { entity_id: SWITCH });
    await until(async () => expect(await status(support)).toBe(401));
    await until(() => expect(of('access_toggle')).toContainEqual({ enabled: false }));
    expect(await supportUsers()).toEqual([]);
  });

  it('ends at the agreed time by itself, also after a crash of the agent', async () => {
    grant('session-3', 'third-password', 40_000);
    const support = await supportLogin('third-password');
    docker('kill', 'tinta-it-agent');
    const registrations = of('register').length;
    docker('start', 'tinta-it-agent');
    await until(() => expect(of('register').length).toBeGreaterThan(registrations), 60_000);
    expect(await status(support)).toBe(200); // not thrown out by the restart
    await until(async () => expect(await status(support)).toBe(401), 60_000);
    await until(() => expect(of('activity_log').map(a => a.accessLogId)).toContain('session-3'));
    expect(await supportUsers()).toEqual([]);
  });

  it('never told Core what is in the home', () => {
    expect([...new Set(heard.map(([event]) => event))].sort()).toEqual(expect.arrayContaining(['register']));
    for (const [event] of heard) {
      expect(['register', 'ha_address', 'heartbeat', 'metrics', 'access_toggle', 'activity_log', 'security_alert', 'template_result'])
        .toContain(event);
    }
    expect(JSON.stringify(heard)).not.toMatch(/lamp|bedroom/i);
  });
});
