import * as http from 'http';
import * as https from 'https';

export interface HaHttpConfig {
  host: string;
  port: number;
  token: string;
  ssl: boolean;
  supervisorProxy: boolean;
}

const TIMEOUT_MS = 15_000;

// Home Assistant's REST API, for what its WebSocket API does not offer.
// `path` starts with /api. Resolves with any HTTP status; rejects only if
// there was no answer.
export function haRequest(
  cfg: HaHttpConfig,
  method: 'GET' | 'POST',
  path: string,
  body?: unknown,
): Promise<{ status: number; body: string }> {
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = (cfg.ssl && !cfg.supervisorProxy ? https : http).request(
      {
        host: cfg.host,
        port: cfg.port,
        method,
        path: (cfg.supervisorProxy ? '/core' : '') + path,
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          ...(data === undefined
            ? {}
            : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }),
        },
      },
      res => {
        let text = '';
        res.on('data', d => (text += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text }));
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`No answer from Home Assistant (${path.split('?')[0]})`)));
    req.end(data);
  });
}
