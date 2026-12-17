import { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { HAWebSocketClient } from '../websocket-ha';

// Issue #6: a request that was under way when Home Assistant restarted never
// came back, and after the reconnect the agent heard no more events.
describe('HAWebSocketClient', () => {
  let server: WebSocketServer;
  let port: number;
  let sockets: WebSocket[];
  let received: any[];
  let client: HAWebSocketClient;
  let silent: boolean;
  let states: string[]; // what get_config reports, RUNNING after that

  async function listen(p = 0) {
    server = new WebSocketServer({ port: p });
    await new Promise(r => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
    server.on('connection', ws => {
      sockets.push(ws);
      ws.send('{"type":"auth_required"}');
      ws.on('message', data => {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'auth') {
          ws.send(JSON.stringify({ type: msg.access_token === 'good' ? 'auth_ok' : 'auth_invalid' }));
          return;
        }
        received.push(msg);
        const result = msg.type === 'get_config' ? { state: states.shift() ?? 'RUNNING' } : msg.type;
        if (!silent) ws.send(JSON.stringify({ id: msg.id, type: 'result', success: true, result }));
      });
    });
  }
  const until = (cond: () => boolean) => vi.waitFor(() => { if (!cond()) throw new Error('not yet'); }, 3000);

  beforeEach(async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Only the client's own long waits are shortened; sockets stay real.
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: any, ms?: number, ...a: any[]) =>
      real(fn, ms && ms >= 5000 ? ms / 50 : ms, ...a)) as any);
    sockets = []; received = []; silent = false; states = [];
    await listen();
    client = new HAWebSocketClient({ host: '127.0.0.1', port, token: 'good' });
  });
  afterEach(() => {
    client.disconnect();
    sockets.forEach(s => s.terminate());
    server.close();
    vi.restoreAllMocks();
  });

  it('answers requests', async () => {
    await client.connect();
    expect(await client.sendCommand({ type: 'get_states' })).toBe('get_states');
  });

  it('rejects at once when not connected', async () => {
    await expect(client.sendCommand({ type: 'x' })).rejects.toThrow('not connected');
  });

  it('rejects what was under way when the connection drops', async () => {
    await client.connect();
    silent = true;
    const request = client.sendCommand({ type: 'x' });
    const outcome = expect(request).rejects.toThrow();
    await until(() => received.length === 1);
    sockets[0].terminate();
    await outcome;
  });

  it('rejects a request that is never answered', async () => {
    await client.connect();
    silent = true;
    await expect(client.sendCommand({ type: 'x' })).rejects.toThrow('did not answer');
  });

  it('a wrong token rejects the connect', async () => {
    client = new HAWebSocketClient({ host: '127.0.0.1', port, token: 'bad' });
    await expect(client.connect()).rejects.toThrow('auth invalid');
  });

  it('after a restart of Home Assistant: one connection, subscribed, ready called again', async () => {
    const ready = vi.fn();
    const onEvent = vi.fn();
    client.onReady(ready);
    client.onEvent(onEvent);
    await client.subscribeEvents('state_changed');
    await client.connect();
    await until(() => received.length === 1);

    sockets[0].terminate();
    await new Promise(r => server.close(r));
    await listen(port);
    // Whoever asks meanwhile shares the one attempt.
    await Promise.allSettled([client.connect(), client.connect(), client.connect()]);
    await until(() => client.isConnected() && received.length === 2);
    expect(sockets).toHaveLength(2);
    expect(server.clients.size).toBe(1);
    expect(received.map(m => m.type)).toEqual(['subscribe_events', 'subscribe_events']);
    expect(ready).toHaveBeenCalledTimes(2);

    sockets[1].send(JSON.stringify({ type: 'event', event: { event_type: 'state_changed', data: 1 } }));
    await until(() => onEvent.mock.calls.length === 1);
  });

  it('disconnect() is final', async () => {
    await client.connect();
    client.disconnect();
    await until(() => !client.isConnected());
    await new Promise(r => setTimeout(r, 300));
    expect(sockets).toHaveLength(1);
  });

  it('waits until Home Assistant has loaded everything, but not for a dead connection', async () => {
    await client.connect();
    states = ['STARTING', 'STARTING'];
    expect(await client.isStarted()).toBe(false);
    await client.started();
    expect(received.filter(m => m.type === 'get_config')).toHaveLength(3);

    states = Array(100).fill('STARTING');
    const waiting = client.started();
    sockets.at(-1)!.terminate();
    await expect(waiting).rejects.toThrow();
  });
});
