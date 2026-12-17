# Tinta Agent

> Home Assistant add-on that connects a home to [Tinta Lab](https://tinta-lab.de), a managed smart home service.

[![Build & Push](https://github.com/tinta-lab/tinta-agent/actions/workflows/build.yml/badge.svg)](https://github.com/tinta-lab/tinta-agent/actions/workflows/build.yml)
[![CI](https://github.com/tinta-lab/tinta-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/tinta-lab/tinta-agent/actions/workflows/ci.yml)

---

## What it does

```
Home Assistant (in the home)
   └─ Tinta Agent add-on ──── outgoing connections only ────┐
        ├─ wss://api.tinta-lab.de      status, requests     │
        └─ Cloudflare Tunnel           remote access        ▼
                                                        Tinta Lab
```

- **Status**: reports every 30 seconds that it is there, and every 5 minutes a few numbers (see [Privacy](#privacy)).
- **Remote access**: runs its own Cloudflare Tunnel, so no router or port setup is needed. If Home Assistant refuses the tunnel after the installation, the agent adds it to the trusted proxies, which restarts Home Assistant once. Agents installed before 2026.12.0 leave the network settings alone; to let the agent manage them, remove the add-on and install it again with a new code.
- **Support access**: only when the household opens it, for a limited time (see [Support access](#support-access)).
- **Automations**: creates automations from Tinta Lab templates. They start switched off and can be edited like your own.
- **Commands**: carries out a fixed set of actions on lights, switches, covers, climate devices and alarm panels (`src/entities.ts`) when Tinta Lab asks for them.
- **Updates**: installs a newer version of this add-on when Tinta Lab asks for it, never an older one.

## Installation

1. In Home Assistant go to **Settings → Add-ons → Add-on Store**, open the menu (⋮) → **Repositories** and add `https://github.com/tinta-lab/tinta-agent`.
2. Install **Tinta Agent**.
3. Under **Configuration**, enter the **install code** from Tinta Lab. Pasting the whole install link works too.
4. Start the add-on, then open the install link and confirm the start of the service.

Home Assistant shows a notification if something is missing. Details in German and English: [DOCS.md](tinta_agent/DOCS.md).

| Option | Default | |
|---|---|---|
| `tinta_install_token` | — | Install code. Used once; the agent then keeps its own credentials in `/data`. |
| `tinta_external_url` | — | Only if Home Assistant should use another external address than the one from Tinta Lab. |
| `tinta_core_ws` | `wss://api.tinta-lab.de/tinta/ws` | Address of Tinta Lab. |

Runs on `amd64`, `aarch64` and `armv7`.

## Support access

Support can log in only after the household has opened access, in the Tinta Lab portal or with the switch **Tinta Support Access** in Home Assistant.

- The agent then creates the user **Tinta Support** with a new password. It is an administrator: without those rights Home Assistant doesn't allow changing automations or integrations, or restarting.
- The user is deleted, and all its sessions end, when the household closes access or the agreed time is over. The agent does this by itself, also without a connection to Tinta Lab, and repeats it until Home Assistant confirms that the user is gone.
- Turning the switch off in Home Assistant takes effect immediately.
- Before and after each session the agent compares who can log in to Home Assistant. An administrator added in between is deleted; every difference is reported to Tinta Lab and appears in the access history in the portal. What it can't see: a new password for an existing user.

## Privacy

Sent to Tinta Lab:

- that the agent is running, its version and that of Home Assistant,
- CPU, memory and disk usage, uptime, number of devices and of automations,
- the port Home Assistant listens on and whether it uses HTTPS,
- the switch for support access (on/off),
- for each support session, the number of changes made, and the findings of the login check. A finding contains the internal id of a user or a newly created user name,
- whether a command or an automation could be carried out, with Home Assistant's error message if not.

Not sent: names and states of devices, rooms, sensor values, history, pictures, passwords.

With remote access, requests to Home Assistant pass through Cloudflare, which ends the encryption there and starts a new one to the agent.

The privacy policy is at [tinta-lab.de](https://tinta-lab.de/de/datenschutz).

## Security

- Only outgoing, encrypted connections; no open ports on the router.
- Each installation has its own signed token, which Tinta Lab can revoke.
- `cloudflared` is pinned to a version and checked against its SHA-256.
- Each image is scanned with [Trivy](https://trivy.dev) before it is published; results are in the Security tab.

Found a vulnerability? Please write to info@tinta-lab.de instead of opening a public issue.

## Development

```bash
cd tinta_agent
npm ci
npm test                                  # unit tests
docker build -t tinta-agent:it .
npm run test:integration                  # the image against a real Home Assistant (uses ports 8124 and 3100)
```

Outside of Home Assistant OS the agent can be started with `HA_HOST`, `HA_PORT`, `HA_SSL` and a long-lived access token in `SUPERVISOR_TOKEN`; the integration test shows how.

`GET :3100/health` answers `200` while Home Assistant is connected, otherwise `503`.

Releases: [RELEASE.md](RELEASE.md). History: [CHANGELOG.md](tinta_agent/CHANGELOG.md).
