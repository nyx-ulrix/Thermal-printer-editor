# Deployment and configuration

- [Server configuration](#server-configuration)
- [Deploy (Deployer)](#deploy-deployer)
- [Print agent](#print-agent)

## Server configuration

| Variable | Required | Meaning |
|---|---|---|
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | yes | Google OAuth web client. Authorized redirect URIs: `<KANBAN_ORIGIN>/auth/callback` and `<EDITOR_ORIGIN>/auth/callback`. |
| `ALLOWED_EMAILS` | yes | Comma-separated Google accounts allowed in (case-insensitive). |
| `PRINT_EMAILS` | no | Comma-separated Google accounts that may print, from the board and from the label editor. Others can still use the board, but get no Print button and the server refuses their print requests (403). Unset means everyone in `ALLOWED_EMAILS` may print. |
| `SESSION_SECRET` | yes | At least 32 characters (`openssl rand -hex 32`). Signs the short-lived sign-in cookie. |
| `AGENT_TOKEN` | yes | The print agent's token, at least 32 characters. The same value goes in the agent's env file. |
| `KANBAN_ORIGIN`, `EDITOR_ORIGIN` | in production | Public origins, e.g. `https://kanban.liewjiaen.com`. Default `http://kanban.localhost:$PORT` and `http://printer-editor.localhost:$PORT`. |
| `PORT` | no | Listen port, default 4173 (Deployer sets it). |
| `DEPLOYER_URL`, `DEPLOYER_PROJECT_ID`, `DEPLOYER_API_KEY` | no | Injected by Deployer when an API key is attached; storage then moves to the project's MariaDB. The key needs the `service` role. |
| `DEPLOYER_SOURCE_ID` | no | Picks the SQL data source; by default the project's first SQL source is used. It must be MariaDB. |
| `DATA_DIR` | no | File storage root when not on Deployer. Default `kanban/data/`. |
| `WEB_DIST` | no | Built web editor directory. Default `web-dist/`. |
| `CALENDAR_AT_SIGNIN=1` | no | Signing in with Google also links Google Calendar. Off by default; switch it on only after the calendar settings below are done. |
| `ALLOW_OPEN_BOARD=1` | no | Local development only: no sign-in (and no calendar sync). |
| `GOOGLE_TOKEN_URL`, `GOOGLE_CALENDAR_URL` | no | Local testing only: stand-ins for Google's token endpoint and Calendar API. Refused with https origins or `NODE_ENV=production`. |

The server refuses to start without the Google settings, `ALLOWED_EMAILS` and `SESSION_SECRET` (unless `ALLOW_OPEN_BOARD=1`), so a misconfigured deploy never comes up unprotected.

## Deploy (Deployer)

Live on the Deployer instance at https://deployer.liewjiaen.com, project **Thermal Kanban**, app `thermal-kanban/thermal-kanban`:

| Setting | Value |
|---|---|
| Repository | `https://github.com/nyx-ulrix/Thermal-printer-editor`, branch `main`, root `.` |
| Preset | `node` (Node 22) |
| Install | `ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci` |
| Build | `npm run build:web` |
| Start | `npm run start:web` |
| API key | `kanban-app` (role `service`), attached to the app |
| Domains | `kanban.liewjiaen.com`, `printer-editor.liewjiaen.com` |
| Environment | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `ALLOWED_EMAILS`, `SESSION_SECRET`, `AGENT_TOKEN`, `KANBAN_ORIGIN`, `EDITOR_ORIGIN` |

Every push to `main` deploys automatically. [`deploy/deployer.json`](../deploy/deployer.json) describes the same settings in machine-readable form (build, start, port variable, health path, required variables) so on-demand rules (start on visit, idle shutdown) can be applied to this existing app. The app makes no AI or other paid API calls, so it needs no visitor keys. From the Deployer CLI:

```bash
deployer app show thermal-kanban/thermal-kanban        # status, addresses, variable names
deployer app logs thermal-kanban/thermal-kanban        # runtime logs
deployer deploy thermal-kanban/thermal-kanban --wait   # deploy now and follow the build
deployer env set thermal-kanban/thermal-kanban NAME    # set a variable (asks for the value, hidden)
deployer google-oauth thermal-kanban/thermal-kanban    # Google client: shows the redirect URIs, saves ID and secret
```

Health check: `GET /healthz` → 200 on either host.

**Google Calendar sync** needs two one-time settings in [Google Cloud Console](https://console.cloud.google.com/), on the project that holds the sign-in client:

1. *APIs & Services → Library*: enable **Google Calendar API**.
2. *Google Auth Platform → Data access → Add or remove scopes*: add `https://www.googleapis.com/auth/calendar.app.created` (lets the app create its own calendar and manage events in it, nothing else). Save.
   You can skip this step: Google then shows an "unverified app" warning while you link the calendar; tap *Advanced → Go to …* to continue. While the consent screen is in *Testing* mode, Google lets the calendar access lapse after 7 days; the board then shows **Reconnect** under Settings → Google, and one tap links it again.

Then connect from the board: Settings → Google Calendar → Connect. Google may show a "Google hasn't verified this app" screen, because the app is unverified; choose *Advanced → Go to …* to continue. No new environment variables are needed: the existing Google client and redirect URI are reused.

## Print agent

The agent (`agent/`) is one Python 3.8+ script using only the standard library, run by systemd on the machine the printer is plugged into. Install:

```bash
git clone https://github.com/nyx-ulrix/Thermal-printer-editor && cd Thermal-printer-editor
sudo sh agent/install.sh
sudo nano /etc/kanban-print-agent.env      # SERVER_URL=https://kanban.liewjiaen.com, AGENT_TOKEN=<same as the server>
sudo systemctl restart kanban-print-agent
journalctl -u kanban-print-agent -f        # logs
```

Re-run `install.sh` after `git pull` to upgrade; the env file is never overwritten. Upgrade the agent together with the server, since older agents ignore the `expired` flag on stale editor labels.

Main settings in `/etc/kanban-print-agent.env` (all documented in `agent/agent.env.example`):

| Setting | Default | Meaning |
|---|---|---|
| `SERVER_URL` | | The board's URL; https only (http only for localhost) |
| `AGENT_TOKEN` | | Same value as the server's `AGENT_TOKEN` |
| `PRINTER` | `/dev/usb/lp0` | Or `tcp://HOST:9100`, or `cups:QUEUE` for a raw CUPS queue |
| `LABEL_WIDTH_MM`, `LABEL_HEIGHT_MM`, `LABEL_GAP_MM` | 40, 30, 2 | Task label stock; gap 0 = continuous |
| `DENSITY`, `SPEED`, `DIRECTION` | 8, 4, 1 | Darkness 0-15, inches per second, 0/1 flips 180° |
| `OFFSET_X_DOTS`, `OFFSET_Y_DOTS` | 0, 0 | Calibration shift (8 dots = 1 mm) |
| `POLL_SECONDS` | 3 | Time between polls |

The label settings apply to task labels only; editor labels carry their own.

Useful commands:

```bash
sudo sh -c 'set -a; . /etc/kanban-print-agent.env; python3 /opt/kanban-print-agent/printer_agent.py --test-print'   # calibration label
python3 agent/printer_agent.py --dump-label "Some title"   # show the TSPL without printing
python3 -I agent/printer_agent.py --self-test               # built-in checks
sudo sh agent/install.sh --uninstall                         # remove (keeps the env file and job state)
```

Full details and troubleshooting: [agent/README.md](../agent/README.md).
