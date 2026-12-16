import type { HAWebSocketClient } from './websocket-ha';
import { haRequest, type HaHttpConfig } from './ha-http';

const POLL_MS = 500;
const LOAD_TIMEOUT_MS = 10_000;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// Creates the automation the way Home Assistant's own editor does, so the
// household can open, change and delete it there. (There is no
// `automation.create` service; earlier versions called one.)
//
// It starts switched off: a template uses generic entity ids that have to be
// matched to this home first. One that already exists is left alone — it may
// have been adjusted since.
export async function applyTemplate(
  haClient: HAWebSocketClient,
  http: HaHttpConfig,
  template: { slug: string; automation: Record<string, any> },
): Promise<'created' | 'exists'> {
  const slug = String(template?.slug ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  if (!slug || !template.automation) throw new Error('Template is incomplete');
  if (!(await haClient.isStarted())) throw new Error('Home Assistant is still starting, try again in a minute');
  const id = `tinta_${slug}`;
  const path = `/api/config/automation/config/${id}`;

  const existing = await haRequest(http, 'GET', path);
  if (existing.status === 200) return 'exists';
  if (existing.status !== 404) throw new Error(`Home Assistant answered ${existing.status}`);

  const a = template.automation;
  const config = {
    alias: a.alias ?? a.name ?? `Tinta: ${template.slug}`,
    description: a.description ?? 'Tinta Lab',
    triggers: a.triggers ?? a.trigger ?? [],
    conditions: a.conditions ?? a.condition ?? [],
    actions: a.actions ?? a.action ?? [],
    mode: a.mode ?? 'single',
  };
  const save = async (body: Record<string, unknown>) => {
    const res = await haRequest(http, 'POST', path, body);
    if (res.status !== 200) {
      let reason = '';
      try { reason = JSON.parse(res.body).message ?? ''; } catch { /* no details */ }
      throw new Error(`Home Assistant rejected the automation (${res.status}) ${reason}`.trim());
    }
  };
  const find = async () =>
    (await haClient.getStates()).find(
      s => s.entity_id?.startsWith('automation.') && s.attributes?.id === id,
    );

  // `initial_state: false` makes it start switched off, but left in place it
  // would switch it off again at every restart of Home Assistant. So it is
  // taken out once the automation is there; its state is then remembered.
  await save({ ...config, initial_state: false });
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  let entity = await find();
  while (!entity && Date.now() < deadline) {
    await sleep(POLL_MS);
    entity = await find();
  }
  if (!entity) {
    throw new Error('Home Assistant saved the automation but did not load it (automations.yaml not included?)');
  }
  await save(config);
  for (let i = 0; i < 6; i++) {
    await sleep(POLL_MS);
    if ((await find())?.state === 'on') {
      await haClient.callService('automation', 'turn_off', { entity_id: entity.entity_id });
    }
  }
  return 'created';
}
