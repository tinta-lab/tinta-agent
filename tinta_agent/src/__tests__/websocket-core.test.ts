import { createServer, type Server as HttpServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { Server, type Socket } from 'socket.io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TintaCoreSocket } from '../websocket-core';

describe('TintaCoreSocket', () => {
  let http: HttpServer;
  let io: Server;
  let core: TintaCoreSocket;
  let agents: Socket[];
  let heard: [string, any][];
  let onRegister: (socket: Socket, ack: (r: unknown) => void) => void;

  const until = (cond: () => boolean) => vi.waitFor(() => { if (!cond()) throw new Error('not yet'); }, 5000);
  const of = (event: string) => heard.filter(([e]) => e === event).map(([, p]) => p);

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...a: any[]) =>
      real(fn, ms === 60_000 || ms === 30_000 ? ms / 200 : ms, ...a)) as any);
    agents = []; heard = [];
    onRegister = (_s, ack) => ack({ success: true, tunnelToken: 't' });
    http = createServer();
    io = new Server(http);
    io.on('connection', s => {
      agents.push(s);
      s.on('register', (_p, ack) => onRegister(s, ack));
      s.onAny((event, payload) => heard.push([event, payload]));
    });
    await new Promise<void>(r => http.listen(0, r));
    core = new TintaCoreSocket(
      `http://127.0.0.1:${(http.address() as AddressInfo).port}`, 'client', 'jwt', '1', () => '2026.12',
    );
  });
  afterEach(async () => {
    core.disconnect();
    await io.close();
    vi.restoreAllMocks();
  });

  it('is usable only once Core has accepted the registration', async () => {
    let accept = (_: unknown) => {};
    onRegister = (_s, ack) => { accept = ack; };
    const registered = vi.fn();
    core.onRegistered(registered);
    core.connect();
    await until(() => of('register').length === 1);
    expect(core.sendAccessToggle(true)).toBe(false);
    expect(core.sendSessionReport({ accessLogId: 'a', activityCount: 1, anomalies: [] })).toBe(false);
    accept({ success: true, tunnelToken: 't' });
    await until(() => registered.mock.calls.length === 1);
    expect(registered).toHaveBeenCalledWith('t');
    expect(core.sendAccessToggle(true)).toBe(true);
    await until(() => of('access_toggle').length === 1);
  });

  it('answers with the id of the command, also on failure', async () => {
    core.onCommand(async () => { throw new Error('no such light'); });
    core.onApplyTemplate(async () => {});
    core.connect();
    await until(() => core.isRegistered());
    agents[0].emit('command', { commandId: 'c1', entityType: 'light', haEntityId: 'light.x', action: 'on' });
    agents[0].emit('apply_template', { commandId: 'c2', slug: 's', automation: {} });
    await until(() => of('result').length === 1 && of('template_result').length === 1);
    expect(of('result')).toEqual([{ commandId: 'c1', success: false, error: 'no such light' }]);
    expect(of('template_result')).toEqual([{ commandId: 'c2', slug: 's', success: true }]);
  });

  it('reports a number, never what was changed', async () => {
    core.connect();
    await until(() => core.isRegistered());
    core.sendSessionReport({ accessLogId: 'a', activityCount: 3, anomalies: [] });
    core.sendSessionReport({ accessLogId: 'b', activityCount: null, anomalies: [] });
    await until(() => of('activity_log').length === 1);
    expect(of('activity_log')).toEqual([{ clientId: 'client', accessLogId: 'a', count: 3 }]);
    expect(of('security_alert')).toEqual([]);
  });

  it('comes back after Core closed the connection, and after silence', async () => {
    onRegister = s => s.disconnect();
    core.connect();
    await until(() => agents.length === 1);
    onRegister = () => {}; // no answer
    await until(() => agents.length === 2);
    onRegister = (_s, ack) => ack({ success: true });
    await until(() => agents.length >= 3 && core.isRegistered());
  });
});
