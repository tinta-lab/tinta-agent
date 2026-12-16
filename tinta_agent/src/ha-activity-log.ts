import { haRequest, type HaHttpConfig } from './ha-http';

// How many changes the support user made, from Home Assistant's logbook. Only
// this number goes to Tinta Core: the entries name devices and rooms and stay
// in the home. null = the logbook can't tell (not loaded, no answer), which is
// not the same as zero.
export async function countSupportActivity(
  cfg: HaHttpConfig,
  supportUserId: string,
  from: string,
): Promise<number | null> {
  try {
    const to = new Date().toISOString();
    const res = await haRequest(
      cfg, 'GET',
      `/api/logbook/${encodeURIComponent(from)}?end_time=${encodeURIComponent(to)}`,
    );
    const entries = res.status === 200 ? JSON.parse(res.body) : null;
    if (!Array.isArray(entries)) return null;
    return entries.filter(e => e?.context_user_id === supportUserId).length;
  } catch { return null; }
}
