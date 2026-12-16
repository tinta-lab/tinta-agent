import type { HAWebSocketClient } from '../../websocket-ha';

// Home Assistant as far as support access needs it: users, logins, the switch.
// `down` = not connected: every request is rejected.
export class FakeHA {
  users: any[] = [{ id: 'owner', name: 'Owner', group_ids: ['system-admin'], credentials: [{ id: 'c1' }] }];
  logins = new Map<string, { userId: string; password: string }>([['owner', { userId: 'owner', password: 'x' }]]);
  services: string[] = [];
  toggle: 'on' | 'off' = 'off';
  notices = new Map<string, string>();
  down = false;
  fail: string | null = null; // this command is refused
  private nextId = 1;

  readonly client = {
    isConnected: () => !this.down,
    sendCommand: (p: any) => this.command(p),
    callService: (d: string, s: string, data: any) => this.service(d, s, data),
    getStates: async () => [],
  } as unknown as HAWebSocketClient;

  support() { return this.users.filter(u => u.name === 'Tinta Support'); }
  addAdmin(id: string) { this.users.push({ id, name: id, group_ids: ['system-admin'], credentials: [] }); }

  private async command(p: any): Promise<any> {
    await Promise.resolve();
    if (this.down) throw new Error('Home Assistant is not connected');
    if (this.fail === p.type) throw new Error(`${p.type} refused`);
    switch (p.type) {
      case 'config/auth/list': return structuredClone(this.users);
      case 'config/auth/create': {
        const user = { id: `u${this.nextId++}`, name: p.name, group_ids: p.group_ids, credentials: [] };
        this.users.push(user);
        return { user };
      }
      case 'config/auth/delete':
        this.users = this.users.filter(u => u.id !== p.user_id);
        return null;
      case 'config/auth_provider/homeassistant/list':
        return [...this.logins.keys()].map(username => ({ username }));
      case 'config/auth_provider/homeassistant/create':
        if (this.logins.has(p.username)) throw new Error('username_already_exists');
        this.logins.set(p.username, { userId: p.user_id, password: p.password });
        return null;
      case 'config/auth_provider/homeassistant/delete':
        if (!this.logins.delete(p.username)) throw new Error('credentials_not_found');
        return null;
      case 'person/list': return { storage: [], config: [] };
      case 'get_config': return { language: 'de' };
      default: return null;
    }
  }

  private async service(domain: string, service: string, data: any): Promise<void> {
    if (this.down) throw new Error('Home Assistant is not connected');
    this.services.push(`${domain}.${service}`);
    if (domain === 'input_boolean') this.toggle = service === 'turn_on' ? 'on' : 'off';
    if (domain === 'persistent_notification') {
      if (service === 'create') this.notices.set(data.notification_id, data.message);
      else this.notices.delete(data.notification_id);
    }
  }
}
