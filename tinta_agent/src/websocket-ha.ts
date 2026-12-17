import { WebSocket } from 'ws';

interface HAConfig {
  host: string;
  port: number;
  token: string;
  ssl?: boolean;
  supervisorProxy?: boolean;
}

type HAEventCallback = (event: Record<string, any>) => void;
type ReadyCallback = () => void | Promise<void>;

interface Pending {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

const CONNECT_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 20_000;
const PING_INTERVAL_MS = 30_000;
const RECONNECT_MS = 5_000;
const START_POLL_MS = 2_000;

// Minimal Home Assistant WebSocket client (home-assistant-js-websocket is ESM
// only). What callers can rely on:
//   - every request is answered, or rejected: when the connection drops, when
//     it isn't there, or after a timeout — never left hanging (issue #6);
//   - there is one connection at a time, reconnected until disconnect();
//   - event subscriptions survive a reconnect, and onReady() runs after every
//     successful connect, so state can be brought in line again.
export class HAWebSocketClient {
  private ws: WebSocket | null = null;
  private connecting: Promise<void> | null = null;
  private connected = false;
  private stopped = false;
  private msgId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly subscriptions = new Set<string>();
  private readonly eventCallbacks: HAEventCallback[] = [];
  private readonly readyCallbacks: ReadyCallback[] = [];
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;

  constructor(private readonly config: HAConfig) {}

  connect(): Promise<void> {
    this.stopped = false;
    if (this.connected) return Promise.resolve();
    this.connecting ??= this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  private url(): string {
    const { host, port, ssl, supervisorProxy } = this.config;
    return supervisorProxy
      ? `ws://${host}:${port}/core/websocket`
      : `${ssl ? 'wss' : 'ws'}://${host}:${port}/api/websocket`;
  }

  private open(): Promise<void> {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url());
      this.ws = ws;
      const timeout = setTimeout(() => ws.terminate(), CONNECT_TIMEOUT_MS);
      let failure = 'Home Assistant connection closed';

      ws.on('message', (data: Buffer) => {
        let msg: Record<string, any>;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === 'auth_required') {
          ws.send(JSON.stringify({ type: 'auth', access_token: this.config.token }));
        } else if (msg.type === 'auth_invalid') {
          failure = 'HA auth invalid';
          ws.close();
        } else if (msg.type === 'auth_ok') {
          clearTimeout(timeout);
          this.connected = true;
          this.startPing(ws);
          for (const type of this.subscriptions) this.subscribe(type).catch(warn);
          resolve();
          for (const cb of this.readyCallbacks) void this.runReady(cb);
        } else {
          this.handleMessage(msg);
        }
      });

      // 'close' always follows, that's where the state is cleaned up.
      ws.on('error', (err: Error) => { failure = err.message; });

      ws.on('close', () => {
        clearTimeout(timeout);
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.connected = false;
        const err = new Error(failure);
        for (const p of this.pending.values()) p.reject(err);
        this.pending.clear();
        reject(err);
        if (this.stopped) return;
        console.warn(`[HA WS] Disconnected (${failure}). Reconnecting in ${RECONNECT_MS / 1000}s...`);
        this.reconnectTimer = setTimeout(() => { this.connect().catch(() => {}); }, RECONNECT_MS);
      });
    });
  }

  // A connection can die without a word (Core frozen, proxy restarted).
  private startPing(ws: WebSocket) {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      this.sendCommand({ type: 'ping' }).catch(() => ws.terminate());
    }, PING_INTERVAL_MS);
  }

  private async runReady(cb: ReadyCallback) {
    try { await cb(); } catch (e) { warn(e); }
  }

  private handleMessage(msg: Record<string, any>) {
    if (msg.type === 'event') {
      if (msg.event?.event_type === 'state_changed') {
        this.eventCallbacks.forEach(cb => cb(msg.event));
      }
      return;
    }
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    if (msg.type === 'pong') pending.resolve(null);
    else if (msg.type === 'result') {
      if (msg.success) pending.resolve(msg.result);
      else pending.reject(Object.assign(new Error(msg.error?.message ?? 'HA error'), { code: msg.error?.code }));
    }
  }

  sendCommand<T = any>(payload: Record<string, any>): Promise<T> {
    const ws = this.ws;
    if (!ws || !this.connected) {
      return Promise.reject(new Error('Home Assistant is not connected'));
    }
    const id = this.msgId++;
    return new Promise<T>((resolve, reject) => {
      const done = () => { clearTimeout(timer); this.pending.delete(id); };
      const pending: Pending = {
        resolve: value => { done(); resolve(value); },
        reject: err => { done(); reject(err); },
      };
      const timer = setTimeout(
        () => pending.reject(new Error(`Home Assistant did not answer (${payload.type})`)),
        REQUEST_TIMEOUT_MS,
      );
      this.pending.set(id, pending);
      ws.send(JSON.stringify({ ...payload, id }), err => { if (err) pending.reject(err); });
    });
  }

  async getStates(): Promise<Record<string, any>[]> {
    return this.sendCommand({ type: 'get_states' });
  }

  // Home Assistant answers long before it has loaded everything; until then
  // commands and services of its integrations don't exist.
  async isStarted(): Promise<boolean> {
    const { state } = await this.sendCommand({ type: 'get_config' });
    return state === undefined || state === 'RUNNING';
  }

  // Rejects if the connection drops meanwhile; onReady() then runs again.
  async started(): Promise<void> {
    while (!(await this.isStarted())) await new Promise(r => setTimeout(r, START_POLL_MS));
  }

  async callService(domain: string, service: string, serviceData: Record<string, any>): Promise<any> {
    return this.sendCommand({
      type: 'call_service',
      domain,
      service,
      service_data: serviceData,
    });
  }

  private subscribe(eventType: string): Promise<void> {
    return this.sendCommand({ type: 'subscribe_events', event_type: eventType });
  }

  // Stays subscribed across reconnects; may be called before the first one.
  async subscribeEvents(eventType = 'state_changed'): Promise<void> {
    if (this.subscriptions.has(eventType)) return;
    this.subscriptions.add(eventType);
    if (this.connected) await this.subscribe(eventType);
  }

  onEvent(cb: HAEventCallback) {
    this.eventCallbacks.push(cb);
  }

  // After every successful connect — right away if there already is one.
  onReady(cb: ReadyCallback) {
    this.readyCallbacks.push(cb);
    if (this.connected) void this.runReady(cb);
  }

  isConnected() {
    return this.connected;
  }

  disconnect() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.ws?.close();
  }
}

function warn(e: unknown) {
  console.warn(`[HA WS] ${e instanceof Error ? e.message : String(e)}`);
}
