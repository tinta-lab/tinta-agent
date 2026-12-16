// Tinta Core command → Home Assistant service call

export function buildHACommand(
  haEntityId: string,
  action: string,
  data: Record<string, any> = {},
): { domain: string; service: string; serviceData: Record<string, any> } {
  const domain = haEntityId.split('.')[0];

  switch (domain) {
    case 'light': {
      const service = action === 'on' ? 'turn_on' : action === 'off' ? 'turn_off' : action;
      return { domain: 'light', service, serviceData: { entity_id: haEntityId, ...data } };
    }
    case 'switch': {
      const service = action === 'on' ? 'turn_on' : action === 'off' ? 'turn_off' : action;
      return { domain: 'switch', service, serviceData: { entity_id: haEntityId } };
    }
    case 'climate': {
      return { domain: 'climate', service: action, serviceData: { entity_id: haEntityId, ...data } };
    }
    case 'cover': {
      const serviceMap: Record<string, string> = {
        open: 'open_cover', close: 'close_cover', stop: 'stop_cover', set_position: 'set_cover_position',
      };
      return { domain: 'cover', service: serviceMap[action] ?? action, serviceData: { entity_id: haEntityId, ...data } };
    }
    case 'alarm_control_panel': {
      return { domain: 'alarm_control_panel', service: action, serviceData: { entity_id: haEntityId, ...data } };
    }
    default:
      throw new Error(`Unknown entity type: ${domain}`);
  }
}
