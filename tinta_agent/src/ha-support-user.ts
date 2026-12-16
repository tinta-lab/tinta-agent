import * as fs from 'fs';
import { HAWebSocketClient } from './websocket-ha';

const SUPPORT_USERNAME = 'tinta-support';
const SUPPORT_NAME     = 'Tinta Support';
const AVATAR_SRC       = '/app/assets/tinta_support.png';
const AVATAR_WWW       = '/config/www/tinta_support.png';
const AVATAR_HA_URL    = '/local/tinta_support.png';

const log = (m: string) => console.log(`[HA Support User] ${m}`);

// Once at startup: the picture of the person entity.
export function copyAvatar(): void {
  try {
    if (!fs.existsSync(AVATAR_SRC)) return;
    fs.mkdirSync('/config/www', { recursive: true });
    fs.copyFileSync(AVATAR_SRC, AVATAR_WWW);
    log('Avatar copied ✓');
  } catch { /* optional */ }
}

// Returns every matching user, not just one — repeated failed grant cycles
// (e.g. the username_already_exists bug fixed alongside this) each left
// behind an orphan "Tinta Support" user with no credential attached, and a
// single .find() only ever cleaned up the most recent one.
async function findSupportUsers(haClient: HAWebSocketClient): Promise<any[]> {
  const users = await haClient.sendCommand<any[]>({ type: 'config/auth/list' });
  return users.filter(u => u.name === SUPPORT_NAME && !u.system_generated);
}

// Throws when Home Assistant can't be asked: "not there" and "don't know" are
// different answers for whoever wants the account gone.
export async function getSupportUserId(haClient: HAWebSocketClient): Promise<string | null> {
  return (await findSupportUsers(haClient))[0]?.id ?? null;
}

async function ensurePersonLinked(haClient: HAWebSocketClient, userId: string): Promise<void> {
  try {
    const result = await haClient.sendCommand<any>({ type: 'person/list' });
    // HA returns { storage: [...], config: [...] } or just an array
    const all: any[] = result?.storage ?? result?.persons ?? (Array.isArray(result) ? result : []);
    const existing = all.find((p: any) => p.name === SUPPORT_NAME);

    if (existing) {
      await haClient.sendCommand({
        type: 'person/update',
        person_id: existing.id,
        name: SUPPORT_NAME,
        user_id: userId,
        picture: AVATAR_HA_URL,
        device_trackers: existing.device_trackers ?? [],
      });
      log('Person entity re-linked ✓');
    } else {
      await haClient.sendCommand({
        type: 'person/create',
        name: SUPPORT_NAME,
        user_id: userId,
        picture: AVATAR_HA_URL,
      });
      log('Person entity created ✓');
    }
  } catch (e: any) {
    log(`Person entity: ${e.message}`);
  }
}

// `config/auth/delete` removes the User but does NOT free the
// username/password credential in the homeassistant auth provider's own
// storage: creating it again would fail with "username_already_exists".
async function freeUsername(haClient: HAWebSocketClient): Promise<void> {
  try {
    await haClient.sendCommand({
      type: 'config/auth_provider/homeassistant/delete',
      username: SUPPORT_USERNAME,
    });
  } catch { /* no such credential — nothing to clean up */ }
}

// Deletes every Tinta Support user, which ends all their sessions at once.
// Resolves only when Home Assistant confirms that none is left; otherwise it
// throws, and the caller tries again (support-session.ts).
export async function removeSupportUsers(haClient: HAWebSocketClient): Promise<number> {
  const users = await findSupportUsers(haClient);
  for (const u of users) {
    await haClient.sendCommand({ type: 'config/auth/delete', user_id: u.id });
  }
  if (!users.length) return 0;
  await freeUsername(haClient);
  if ((await findSupportUsers(haClient)).length) {
    throw new Error(`"${SUPPORT_NAME}" is still there after deleting it`);
  }
  log(`"${SUPPORT_NAME}" DELETED (${users.length}) — all sessions invalidated ✓`);
  return users.length;
}

// A fresh user for one session; throws if it could not be set up completely.
//
// Deliberately system-admin, not system-users: support needs to actually fix
// things (edit automations/integrations, restart add-ons), not just view
// dashboards. Tradeoff accepted by the client owner — the account is
// short-lived (deleted on revoke/TTL expiry) and every session is logged in
// AccessLog with a fresh password each time.
export async function createSupportUser(
  haClient: HAWebSocketClient,
  password: string,
): Promise<string> {
  await removeSupportUsers(haClient);
  await freeUsername(haClient);
  const result = await haClient.sendCommand<{ user: { id: string } }>({
    type: 'config/auth/create',
    name: SUPPORT_NAME,
    group_ids: ['system-admin'],
  });
  const userId = result.user.id;
  await haClient.sendCommand({
    type: 'config/auth_provider/homeassistant/create',
    user_id: userId,
    username: SUPPORT_USERNAME,
    password,
  });
  await ensurePersonLinked(haClient, userId);
  log(`"${SUPPORT_NAME}" ACTIVATED with fresh credentials ✓`);
  return userId;
}
