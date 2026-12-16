import { io, Socket } from 'socket.io-client';
import type { HaAddress } from './ha-remote-access';
import type { SessionReport } from './support-session';

export interface TintaCommand {
  commandId?: string; // sent back with the result, so Core knows what it answers
  entityType: string;
  haEntityId: string;
  action: string;
  data?: Record<string, any>;
}

export interface GoldenTemplate {
  commandId?: string;
  slug: string;
  name: string;
  automation: Record<string, any>;
}

export interface DiagnosticsReport {
  clientId: string;
  agentVersion: string;
  haVersion: string;
  haConnected: boolean;
  uptimeSeconds: number;
  nodeVersion: string;
  platform: string;
  cpuPercent: number;
  memPercent: number;
  diskPercent: number;
  timestamp: string;
}

type CommandHandler = (cmd: TintaCommand) => Promise<void>;
type TemplateHandler = (template: GoldenTemplate) => Promise<void>;
type DiagnosticsProvider = () => DiagnosticsReport;
export interface SupportAccessMessage {
  enabled: boolean;
  password?: string;
  grantedAt?: string;
  accessLogId?: string;
  expiresAt?: string;
}
type SupportAccessHandler = (message: SupportAccessMessage) => Promise<void>;
type SupportConnectedHandler = (accessedByName: string, expiresAt?: string) => Promise<void>;
type SelfUpdateHandler = (targetVersion: string) => Promise<void>;
type RegisteredHandler = (tunnelToken: string | null) => void;

const REGISTER_TIMEOUT_MS = 30_000;
// Core closed the connection on purpose (token revoked or replaced, client
// unknown). socket.io does not come back from that by itself; ask again at a
// calm pace, the reason may be gone (new token, Core restarted).
const REFUSED_RETRY_MS = 60_000;

export class TintaCoreSocket {
  private socket!: Socket;
  private commandHandler: CommandHandler | null = null;
  private templateHandler: TemplateHandler | null = null;
  private diagnosticsProvider: DiagnosticsProvider | null = null;
  private supportAccessHandler: SupportAccessHandler | null = null;
  private supportConnectedHandler: SupportConnectedHandler | null = null;
  private selfUpdateHandler: SelfUpdateHandler | null = null;
  private registeredHandler: RegisteredHandler | null = null;
  private heartbeatInterval: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private registered = false;
  private stopped = false;

  constructor(
    private readonly coreWsUrl: string,
    private readonly clientId: string,
    private readonly agentToken: string,
    private readonly agentVersion: string,
    private readonly haVersion: () => string,
  ) {}

  connect() {
    log('Connecting to', this.coreWsUrl);

    this.socket = io(this.coreWsUrl, {
      auth: { token: this.agentToken, clientId: this.clientId },
      reconnection: true,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 30000,
      timeout: 10000,
    });

    this.socket.on('connect', () => {
      log('Connected');
      this.register();
      this.startHeartbeat();
    });

    this.socket.on('disconnect', (reason: string) => {
      log('Disconnected:', reason);
      this.registered = false;
      this.stopHeartbeat();
      if (reason === 'io server disconnect' && !this.stopped) {
        this.retryTimer = setTimeout(() => this.socket.connect(), REFUSED_RETRY_MS);
      }
    });

    this.socket.on('connect_error', (err: Error) => {
      log('Connection error:', err.message);
    });

    this.socket.on('command', async (cmd: TintaCommand) => {
      log(`Command: ${cmd.entityType}.${cmd.action} → ${cmd.haEntityId}`);
      const result = await attempt(() => this.commandHandler?.(cmd));
      this.socket.emit('result', { commandId: cmd.commandId, ...result });
    });

    this.socket.on('apply_template', async (template: GoldenTemplate) => {
      log('Apply template:', template.slug);
      const result = await attempt(() => this.templateHandler?.(template));
      this.socket.emit('template_result', { commandId: template.commandId, slug: template.slug, ...result });
    });

    // Remote diagnostics request from Core
    this.socket.on('diagnostics_request', () => {
      log('Diagnostics requested by Core');
      if (this.diagnosticsProvider) {
        const report = this.diagnosticsProvider();
        this.socket.emit('diagnostics_report', report);
        log('Diagnostics sent');
      }
    });

    // Support access toggle from Tinta Core
    this.socket.on('set_support_access', async (message: SupportAccessMessage) => {
      log(`Support access: ${message?.enabled ? 'ENABLE' : 'DISABLE'}`);
      if (message && this.supportAccessHandler) {
        try { await this.supportAccessHandler(message); }
        catch (e: any) { log('Support access handler error:', e.message); }
      }
    });

    // A specific support employee connected — update the in-HA banner
    this.socket.on('support_connected', async (payload: { accessedByName: string; expiresAt?: string }) => {
      log(`Support connected: ${payload.accessedByName}`);
      if (this.supportConnectedHandler) {
        try { await this.supportConnectedHandler(payload.accessedByName, payload.expiresAt); }
        catch (e: any) { log('Support connected handler error:', e.message); }
      }
    });

    // Self-update: Core instructs agent to trigger HA Supervisor add-on update
    this.socket.on('self_update', async (payload: { targetVersion?: string }) => {
      const version = payload?.targetVersion ?? '';
      log(`Self-update requested${version ? ` to v${version}` : ''}`);
      if (this.selfUpdateHandler) {
        try { await this.selfUpdateHandler(version); }
        catch (e: any) { log('Self-update handler error:', e.message); }
      }
    });
  }

  // Core accepts nothing before this is answered. No answer: start over.
  private register() {
    const socket = this.socket;
    socket.timeout(REGISTER_TIMEOUT_MS).emit(
      'register',
      {
        clientId: this.clientId,
        jwt: this.agentToken,
        agentVersion: this.agentVersion,
        haVersion: this.haVersion(),
      },
      (err: Error | null, ack?: { success?: boolean; error?: string; tunnelToken?: string | null }) => {
        if (err) {
          if (!socket.connected) return; // dropped meanwhile, reconnecting anyway
          log('No answer to the registration — reconnecting');
          socket.disconnect().connect();
          return;
        }
        if (!ack?.success) {
          log('Registration refused:', ack?.error ?? 'unknown reason');
          return;
        }
        this.registered = true;
        this.registeredHandler?.(ack.tunnelToken ?? null);
      },
    );
  }

  onCommand(handler: CommandHandler) { this.commandHandler = handler; }
  onApplyTemplate(handler: TemplateHandler) { this.templateHandler = handler; }
  onDiagnostics(provider: DiagnosticsProvider) { this.diagnosticsProvider = provider; }
  onSupportAccess(handler: SupportAccessHandler) { this.supportAccessHandler = handler; }
  onSupportConnected(handler: SupportConnectedHandler) { this.supportConnectedHandler = handler; }
  onSelfUpdate(handler: SelfUpdateHandler) { this.selfUpdateHandler = handler; }
  onRegistered(handler: RegisteredHandler) { this.registeredHandler = handler; }

  // What happened in a support session that has ended: the number of changes
  // (not what they were) and the findings of the security audit. False if
  // Core isn't connected — keep it and send it later.
  sendSessionReport({ accessLogId, activityCount, anomalies }: SessionReport): boolean {
    if (!this.isRegistered()) return false;
    if (activityCount !== null) {
      this.socket.emit('activity_log', { clientId: this.clientId, accessLogId, count: activityCount });
    }
    if (anomalies.length) {
      this.socket.emit('security_alert', { clientId: this.clientId, accessLogId, anomalies });
    }
    return true;
  }

  sendAccessToggle(enabled: boolean): boolean {
    if (!this.isRegistered()) return false;
    this.socket.emit('access_toggle', { enabled });
    return true;
  }

  // Core points the tunnel at it.
  sendHaAddress({ port, ssl }: HaAddress) {
    if (this.isRegistered()) this.socket.emit('ha_address', { port, ssl });
  }

  sendMetrics(metrics: {
    clientId: string;
    cpuPercent: number;
    memPercent: number;
    diskPercent: number;
    deviceCount: number;
    automationCount: number;
    uptimeSeconds: number;
  }) {
    if (this.isRegistered()) this.socket.emit('metrics', metrics);
  }

  isConnected() { return this.socket?.connected ?? false; }
  isRegistered() { return this.registered && this.isConnected(); }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatInterval = setInterval(() => {
      if (!this.isRegistered()) return;
      this.socket.emit('heartbeat', { clientId: this.clientId, ts: Date.now() });
    }, 30_000);
  }

  private stopHeartbeat() {
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  disconnect() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.stopHeartbeat();
    this.socket?.disconnect();
  }
}

async function attempt(
  fn: () => Promise<void> | undefined,
): Promise<{ success: boolean; error?: string }> {
  try {
    await fn();
    return { success: true };
  } catch (err: any) {
    log('Failed:', err.message);
    return { success: false, error: String(err.message).slice(0, 200) };
  }
}

function log(...args: any[]) {
  console.log(`[Tinta Core] ${args.join(' ')}`);
}
