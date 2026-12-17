import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SupportSession, type SessionReport } from '../support-session';
import { FakeHA } from './helpers/fake-ha';

const MIN = 60_000;

describe('support session', () => {
  let dir: string;
  let ha: FakeHA;
  let core: { up: boolean; toggles: boolean[]; reports: SessionReport[] };
  let session: SupportSession;

  const start = () =>
    new SupportSession({
      haClient: ha.client,
      file: join(dir, 'session.json'),
      countActivity: async () => 7,
      sendToggle: on => { if (core.up) core.toggles.push(on); return core.up; },
      sendReport: r => { if (core.up) core.reports.push(r); return core.up; },
      log: () => {},
    });
  const grant = (accessLogId = 'a1', minutes = 30) => ({
    password: 'one-time-secret',
    accessLogId,
    grantedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + minutes * MIN).toISOString(),
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    dir = mkdtempSync(join(tmpdir(), 'tinta-session-'));
    ha = new FakeHA();
    core = { up: true, toggles: [], reports: [] };
    session = start();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('opens and closes: a fresh admin with a login, then nobody, and a report', async () => {
    await session.open(grant());
    expect(ha.support()).toHaveLength(1);
    expect(ha.support()[0].group_ids).toEqual(['system-admin']);
    expect(ha.logins.get('tinta-support')?.password).toBe('one-time-secret');
    expect(ha.toggle).toBe('on');
    expect(ha.notices.size).toBe(1);

    await session.close();
    expect(ha.support()).toHaveLength(0);
    expect(ha.logins.has('tinta-support')).toBe(false);
    expect(ha.toggle).toBe('off');
    expect(ha.notices.size).toBe(0);
    expect(core.reports).toEqual([{ accessLogId: 'a1', activityCount: 7, anomalies: [] }]);
  });

  it('closed while Home Assistant is away: done as soon as it is back', async () => {
    await session.open(grant());
    ha.down = true;
    await session.close();
    expect(ha.support()).toHaveLength(1);
    ha.down = false;
    await session.haReady();
    expect(ha.support()).toHaveLength(0);
    expect(core.reports).toHaveLength(1);
  });

  it('a refused deletion is repeated until the user is gone', async () => {
    await session.open(grant());
    ha.fail = 'config/auth/delete';
    await session.close();
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(ha.support()).toHaveLength(1);
    ha.fail = null;
    await vi.advanceTimersByTimeAsync(MIN);
    expect(ha.support()).toHaveLength(0);
    expect(core.reports).toHaveLength(1);
  });

  it('expires by itself without Core; the report follows later', async () => {
    await session.open(grant('a1', 15));
    core.up = false;
    await vi.advanceTimersByTimeAsync(14 * MIN);
    expect(ha.support()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(ha.support()).toHaveLength(0);
    expect(core.reports).toHaveLength(0);
    core.up = true;
    session.coreReady();
    session.coreReady();
    expect(core.reports).toHaveLength(1);
  });

  it('a restart of the agent neither forgets an expired session nor ends a running one', async () => {
    await session.open(grant('a1', 30));
    const user = ha.support()[0].id;
    vi.setSystemTime(Date.now() + 10 * MIN);
    session = start();
    await session.haReady();
    expect(ha.support().map(u => u.id)).toEqual([user]);

    vi.setSystemTime(Date.now() + 60 * MIN);
    session = start();
    await session.haReady();
    expect(ha.support()).toHaveLength(0);
    expect(core.reports).toHaveLength(1);
  });

  it('the same session sent again: logins stay, and the first baseline still counts', async () => {
    const g = grant();
    await session.open(g);
    const user = ha.support()[0].id;
    ha.addAdmin('backdoor');
    await session.open({ ...g });
    expect(ha.support().map(u => u.id)).toEqual([user]);
    await session.close();
    expect(core.reports[0].anomalies).toMatchObject([{ type: 'new_admin_user', userId: 'backdoor' }]);
    expect(ha.users.map(u => u.id)).toEqual(['owner']);
  });

  it('closed long after its end: a new administrator is reported, not deleted', async () => {
    await session.open(grant('a1', 15));
    ha.addAdmin('flatmate');
    vi.setSystemTime(Date.now() + 24 * 60 * MIN);
    session = start();
    await session.haReady();
    expect(ha.users.map(u => u.id)).toEqual(['owner', 'flatmate']);
    expect(core.reports[0].anomalies).toHaveLength(1);
  });

  it('switched off at home without a connection: ended at once, and Core cannot reopen it', async () => {
    const g = grant();
    await session.open(g);
    core.up = false;
    await session.switched('off', false);
    expect(ha.support()).toHaveLength(0);
    core.up = true;
    session = start();
    await session.open(g);
    expect(ha.support()).toHaveLength(0);
    expect(core.toggles).toEqual([false]);
    await session.open(grant('a2'));
    expect(ha.support()).toHaveLength(1);
  });

  it('only a person flipping the switch asks for access', async () => {
    await session.haReady();
    await session.switched('on', true); // Home Assistant restored its last state
    await session.switched('unavailable', false);
    await session.switched('off', false); // echo of our own change
    expect(core.toggles).toEqual([]);
    expect(ha.toggle).toBe('off');
    await session.switched('on', false);
    expect(core.toggles).toEqual([true]);
  });

  it('switched on, but nothing opens it: the switch goes back', async () => {
    await session.haReady();
    ha.toggle = 'on';
    await session.switched('on', false);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(ha.toggle).toBe('off');

    core.up = false;
    ha.toggle = 'on';
    await session.switched('on', false);
    expect(ha.toggle).toBe('off');
    expect([...ha.notices.values()][0]).toContain('nicht erreichbar');
  });

  it('removes users an earlier version left behind', async () => {
    ha.users.push(
      { id: 's1', name: 'Tinta Support', group_ids: ['system-admin'] },
      { id: 's2', name: 'Tinta Support', group_ids: ['system-admin'] },
    );
    await session.haReady();
    expect(ha.support()).toHaveLength(0);
  });

  it('closed while still opening: stays closed', async () => {
    const opening = session.open(grant());
    await session.close();
    await opening;
    expect(ha.support()).toHaveLength(0);
    expect(ha.toggle).toBe('off');
  });

  it('opened while Home Assistant is away: opens later, but not after the end', async () => {
    ha.down = true;
    await session.open(grant('a1', 15));
    ha.down = false;
    await session.haReady();
    expect(ha.support()).toHaveLength(1);
    await session.close();

    ha.down = true;
    await session.open(grant('a2', 15));
    vi.setSystemTime(Date.now() + 20 * MIN);
    ha.down = false;
    await session.haReady();
    expect(ha.support()).toHaveLength(0);
  });

  it('never writes the password to disk', async () => {
    await session.open(grant());
    expect(readFileSync(join(dir, 'session.json'), 'utf8')).not.toContain('one-time-secret');
  });
});
