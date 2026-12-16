import * as fs from 'fs';
import type { HAWebSocketClient } from './websocket-ha';
import { createSupportUser, getSupportUserId, removeSupportUsers } from './ha-support-user';
import {
  diffAuthState, packAuthSnapshot, remediateAuthAnomalies, snapshotAuthState, unpackAuthSnapshot,
  type AuthAnomaly, type PackedAuthSnapshot,
} from './ha-security-audit';
import { setAccessToggle } from './ha-access-toggle';
import { dismissBanner, showAccessOpenBanner, showUnreachableBanner } from './ha-banner';

export interface SupportGrant {
  password: string;
  accessLogId: string;
  grantedAt?: string;
  expiresAt?: string;
}

export interface SessionReport {
  accessLogId: string;
  activityCount: number | null;
  anomalies: AuthAnomaly[];
}

interface OpenSession {
  accessLogId: string;
  grantedAt: string;
  expiresAt: string;
  // Who could log in before support came: what is new at the end is reported.
  baseline: PackedAuthSnapshot | null;
  userId: string | null; // null until the support user is completely set up
  closing: boolean;
}

interface Stored {
  open: OpenSession | null;
  refused: string | null; // session the client ended here in Home Assistant
  reports: SessionReport[]; // not yet delivered to Core
}

export interface SupportSessionDeps {
  haClient: HAWebSocketClient;
  file: string;
  countActivity: (userId: string, from: string) => Promise<number | null>;
  // Both return false if Core is not connected.
  sendReport: (report: SessionReport) => boolean;
  sendToggle: (enabled: boolean) => boolean;
  log: (msg: string) => void;
}

const RETRY_MS = 30_000;
const DEFAULT_DURATION_MS = 60 * 60 * 1000;
const MAX_REPORTS = 20;
// Closed later than this after the agreed end (agent was off), a new
// administrator may well be the client's own: report it, don't delete it.
const REMEDIATE_WITHIN_MS = 10 * 60 * 1000;

// The support user in Home Assistant, from "client opened access" to "user
// verifiably gone". Core, the client's switch, the clock and reconnects only
// say what should be; reconcile() brings Home Assistant there and, if it can't
// be reached, tries again until it is. The session is kept on disk (without
// the password), so a restart doesn't lose track of an open one.
export class SupportSession {
  private state: Stored;
  private wanted: SupportGrant | null = null;
  private sweep = true;
  private toggle: 'on' | 'off' | null = null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private again = false;

  constructor(private readonly deps: SupportSessionDeps) {
    this.state = this.load();
  }

  // Core: the client opened access (sent again after every reconnect).
  open(grant: SupportGrant): Promise<void> {
    if (!grant?.password || !grant.accessLogId) return Promise.resolve();
    if (grant.accessLogId === this.state.refused) {
      this.deps.log('Access was already ended in Home Assistant — telling Core again');
      this.deps.sendToggle(false);
      return Promise.resolve();
    }
    this.wanted = grant;
    return this.reconcile();
  }

  // Core: access is closed.
  close(): Promise<void> {
    this.wanted = null;
    this.sweep = true;
    if (this.state.open) {
      this.state.open.closing = true;
      this.save();
    }
    return this.reconcile();
  }

  // The switch in Home Assistant. `restored`: it appeared (Home Assistant
  // started) rather than being flipped by someone — never a grant.
  async switched(state: string, restored: boolean): Promise<void> {
    if (state !== 'on' && state !== 'off') return; // unavailable, unknown
    if (restored) {
      this.toggle = null;
      return this.reconcile();
    }
    if (state === this.toggle) return; // our own change coming back
    this.toggle = state;
    if (state === 'off') {
      // Ends here and now, whether or not Core can be reached.
      this.state.refused = this.wanted?.accessLogId ?? this.state.open?.accessLogId ?? this.state.refused;
      this.deps.log('Access switched off in Home Assistant');
      this.deps.sendToggle(false);
      return this.close();
    }
    if (this.deps.sendToggle(true)) {
      this.deps.log('Access switched on in Home Assistant — asked Core');
      this.schedule(RETRY_MS); // back to off if Core doesn't open it
      return;
    }
    this.toggle = null;
    await this.reconcile();
    await showUnreachableBanner(this.deps.haClient);
  }

  // After every connect to Home Assistant.
  haReady(): Promise<void> {
    this.sweep = true;
    this.toggle = null;
    return this.reconcile();
  }

  // After every successful registration with Core.
  coreReady(): void {
    this.flushReports();
  }

  isOpen(): boolean {
    return !!this.state.open && !this.state.open.closing;
  }

  private reconcile(): Promise<void> {
    this.again = true;
    this.running ??= (async () => {
      while (this.again) {
        this.again = false;
        await this.step();
      }
    })().finally(() => { this.running = null; });
    return this.running;
  }

  private async step(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const { haClient, log } = this.deps;
    try {
      const open = this.state.open;
      if (open) {
        const replaced = !!this.wanted && this.wanted.accessLogId !== open.accessLogId;
        if (!open.closing && (replaced || isPast(open.expiresAt))) {
          if (!replaced) log('Support access expired — revoking');
          open.closing = true;
          this.save();
        }
        if (open.closing) await this.end(open);
      }
      if (this.wanted?.expiresAt && isPast(this.wanted.expiresAt)) this.wanted = null;
      if (this.wanted) await this.begin(this.wanted);
      if (this.sweep) {
        // Left behind by an earlier version or a lost session file.
        if (!this.state.open && !this.wanted) await removeSupportUsers(haClient);
        this.sweep = false;
      }
      const toggle = this.isOpen() ? 'on' : 'off';
      if (toggle !== this.toggle) {
        this.toggle = toggle;
        await setAccessToggle(haClient, toggle === 'on');
      }
    } catch (e: any) {
      log(`Support access: ${e.message} — trying again`);
      this.schedule(RETRY_MS);
      return;
    }
    if (this.state.open) this.schedule(Date.parse(this.state.open.expiresAt) - Date.now());
  }

  private async begin(grant: SupportGrant): Promise<void> {
    const { haClient } = this.deps;
    const expiresAt = grant.expiresAt ?? new Date(Date.now() + DEFAULT_DURATION_MS).toISOString();
    let session = this.state.open;
    if (!session) {
      const baseline = packAuthSnapshot(await snapshotAuthState(haClient));
      if (this.wanted !== grant) return; // closed in the meantime
      session = {
        accessLogId: grant.accessLogId,
        grantedAt: grant.grantedAt ?? new Date().toISOString(),
        expiresAt, baseline, userId: null, closing: false,
      };
      this.state.open = session;
      this.state.refused = null;
    } else {
      // The same session again: keep the first baseline, and the user if it
      // is still there — support may be logged in.
      session.expiresAt = expiresAt;
      if (session.userId && (await getSupportUserId(haClient)) === session.userId) {
        if (this.wanted === grant) this.wanted = null;
        this.save();
        return;
      }
    }
    // On disk before the user exists, so that it is always cleaned up.
    session.userId = null;
    this.save();
    session.userId = await createSupportUser(haClient, grant.password);
    if (this.wanted === grant) this.wanted = null;
    this.save();
    await showAccessOpenBanner(haClient, expiresAt);
  }

  // The user goes first; what it did is looked up afterwards.
  private async end(session: OpenSession): Promise<void> {
    const { haClient, log } = this.deps;
    const userId = session.userId ?? (await getSupportUserId(haClient));
    await removeSupportUsers(haClient);

    let anomalies: AuthAnomaly[] = [];
    if (session.baseline) {
      anomalies = diffAuthState(unpackAuthSnapshot(session.baseline), await snapshotAuthState(haClient));
      const late = Date.now() - Date.parse(session.expiresAt) > REMEDIATE_WITHIN_MS;
      log(`Security audit: ${anomalies.length} finding(s)`);
      if (anomalies.length && !late) await remediateAuthAnomalies(haClient, anomalies);
    }
    const activityCount = userId ? await this.deps.countActivity(userId, session.grantedAt) : null;
    this.state.reports.push({ accessLogId: session.accessLogId, activityCount, anomalies });
    this.state.reports = this.state.reports.slice(-MAX_REPORTS);
    this.state.open = null;
    this.save();
    this.flushReports();
    await dismissBanner(haClient);
  }

  private flushReports(): void {
    const before = this.state.reports.length;
    while (this.state.reports.length && this.deps.sendReport(this.state.reports[0])) {
      this.state.reports.shift();
    }
    if (this.state.reports.length !== before) this.save();
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { void this.reconcile(); }, Math.max(0, ms));
  }

  private load(): Stored {
    try {
      const s = JSON.parse(fs.readFileSync(this.deps.file, 'utf8')) as Partial<Stored>;
      return { open: s.open ?? null, refused: s.refused ?? null, reports: s.reports ?? [] };
    } catch { return { open: null, refused: null, reports: [] }; } // none yet
  }

  private save(): void {
    try {
      fs.writeFileSync(this.deps.file, JSON.stringify(this.state), { mode: 0o600 });
    } catch (e: any) {
      this.deps.log(`Could not save the support session: ${e.message}`);
    }
  }
}

// An unreadable date counts as past: access never outlives what we can check.
function isPast(iso: string): boolean {
  return !(Date.parse(iso) > Date.now());
}
