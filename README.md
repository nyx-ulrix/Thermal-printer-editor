<div align="center">

# Thermal Printer Editor

**Design labels, print them as previewed, and print task cards from a shared board.**

[Download for Windows](https://github.com/nyx-ulrix/Thermal-printer-editor/releases/latest) · [Demo video](docs/media/demo.mp4) · [User guide](docs/USER_GUIDE.md) · [Tutorials](docs/TUTORIALS.md) · [Architecture](docs/ARCHITECTURE.md) · [Decisions](docs/DECISIONS.md)

![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![Electron](https://img.shields.io/badge/Electron-33-47848F?logo=electron&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-20%2B-5FA04E?logo=nodedotjs&logoColor=white)
![Python](https://img.shields.io/badge/Python-3.8%2B-3776AB?logo=python&logoColor=white)
![MariaDB](https://img.shields.io/badge/MariaDB-storage-003545?logo=mariadb&logoColor=white)

</div>

The Windows printer driver rescales labels to its own paper settings, so what you design is not always what prints. This project is for anyone who prints small labels, such as spool tags, shelf labels, serial numbers or task cards. The editor sends the printer its own language directly, so the size and position stay as designed. A web editor and a task board share the same printer without opening the home network.

It is built for the **Gprinter GP-3120TL** (TSPL, 203 dpi).

![Demo: designing a label, printing it through the agent, then printing a kanban card](docs/media/demo.gif)

| Part | What it is | Where it runs |
|---|---|---|
| **Desktop editor** | Windows app for designing labels, saving templates and printing runs as raw TSPL | Windows 10/11, printer on USB |
| **Web editor** | The same editor in a browser, printing through the print agent | https://printer-editor.liewjiaen.com |
| **Kanban board** | A task board that prints a label for any card, with a live printer and server monitor | https://kanban.liewjiaen.com |
| **Print agent** | A small Linux service next to the printer that pulls print jobs from the server | The Linux machine the printer is plugged into |

The web editor and the board are one Node server (`kanban/server.mjs`); the host name decides which site a request gets. Both sites are private: Google sign-in, and only listed email addresses get in.

## Features

- **Label canvas** with rulers, snap guides, groups, layers, undo and redo.
- **Text, lines, images and input fields**, with your own TTF or OTF fonts and dithering for photos.
- **Templates and runs.** Save a design, fill in the values, print. Serial numbers count up after each print.
- **Media control.** Size, gap, density, speed and direction are set in the app, not in Windows.
- **The same editor on the web**, with settings and templates kept on the server.
- **Task board** with urgency, due dates, drag on desktop and phone, and live updates on every open screen.
- **Print any card**, and see every card as the label it would print.
- **A queue that waits.** Jobs hold until the printer is ready, and retries do not print twice.
- **Printer and machine monitor**: printer state, CPU, memory, disk and temperature.
- **Google Calendar sync**, one way, for tasks with a due date.
- **Installable** as separate board and editor apps.

The complete list: [docs/USER_GUIDE.md](docs/USER_GUIDE.md).

## Screenshots

| Label editor (design) | Print page | Kanban board |
|---|---|---|
| ![Editor design view](docs/media/editor-design.webp) | ![Editor print view](docs/media/editor-print.webp) | ![Kanban board](docs/media/board.webp) |
| **Board print view** (every card as its 203 dpi label) | **Printer and resources** (agent stats) | **Phone layouts** |
| ![Board print view](docs/media/board-print-view.webp) | ![Board settings with printer and resource monitor](docs/media/board-resources.webp) | ![Board on a phone](docs/media/board-phone.webp) |

More screens: [Home](docs/media/editor-home.webp) · [TSPL panel](docs/media/editor-tspl.webp) · [Save template](docs/media/editor-save-dialog.webp) · [Editor settings](docs/media/editor-settings.webp) · [Editor on a phone](docs/media/editor-phone.webp) · [Board settings](docs/media/board-settings.webp)

What the printer received for the label above, rendered straight from the TSPL bitmap the agent wrote ([commands](docs/media/sample-editor-label.tspl)):

![The label as printed: FILAMENT / PETG black / 0042](docs/media/sample-editor-label.png)

## Skills demonstrated

| Skill | Where to look |
|---|---|
| Interactive editor in React and TypeScript | [`LabelCanvas.tsx`](src/components/LabelCanvas.tsx), [`snapping.ts`](src/lib/snapping.ts), [`useDesignHistory.ts`](src/hooks/useDesignHistory.ts) |
| Image processing and printer languages | Dithering in [`imageMono.ts`](src/lib/imageMono.ts), TSPL in [`tspl.ts`](src/lib/tspl.ts), [explained here](docs/TSPL.md) |
| Event sourcing and pub/sub | The broker and `apply()` in [`server.mjs`](kanban/server.mjs), [explained here](docs/ARCHITECTURE.md#events-storage-and-calendar) |
| Reliable delivery to hardware | Job ids and on-disk state in [`printer_agent.py`](agent/printer_agent.py): [one print, end to end](docs/ARCHITECTURE.md#one-print-end-to-end) |
| Web security | OAuth with PKCE, server-side sessions, CSP and rate limits: [Security](docs/ARCHITECTURE.md#security) and four [audit rounds](docs/audits/) |
| Third-party API integration | One-way sync with backoff in [`calendar.mjs`](kanban/calendar.mjs) |
| Desktop integration | Raw bytes through the Windows spooler in [`rawPrint.ts`](electron/rawPrint.ts) |
| Linux services | A hardened [systemd unit](agent/kanban-print-agent.service) and [installer](agent/install.sh) |
| Testing without frameworks | 38 server tests on Node's own runner in [`server.test.mjs`](kanban/server.test.mjs) |

## System diagram

```mermaid
flowchart TB
  subgraph Clients
    B["Board (kanban/public/index.html)<br/>PWA, SSE"]
    W["Web editor (src/ + src/web/bridge.ts)<br/>React, PWA"]
    D["Desktop editor (Electron)<br/>electron/main.ts + rawPrint.ts"]
  end
  subgraph Server["kanban/server.mjs (Node 20+, no dependencies)"]
    R["Host routing: kanban.* / printer-editor.*"]
    A["Google sign-in (OAuth + PKCE), sessions, CSRF header, CSP"]
    K["Event-sourced broker<br/>tasks, print (persisted); printer, resources (ephemeral)"]
    Q["Print queue: task + raw jobs, expiry, idempotent job ids"]
    C["calendar.mjs: one-way Google Calendar sync"]
  end
  DB[("Deployer project MariaDB<br/>kanban_events, editor_kv, kanban_sessions,<br/>print_payloads, kanban_calendar")]
  F[("Local files: kanban/data/")]
  AG["agent/printer_agent.py<br/>Linux, systemd, stdlib only"]
  P["Gprinter GP-3120TL<br/>TSPL, 203 dpi"]
  G["Google APIs"]
  B -- "JSON API + Server-Sent Events" --> R
  W -- "JSON API (raw TSPL as base64)" --> R
  R --> A --> K --> Q
  K --> C --> G
  K -- "data API (service key)" --> DB
  K -. "no Deployer key" .-> F
  AG -- "POST /api/agent/poll every 3 s (Bearer token)" --> Q
  AG -- "/dev/usb/lp0, tcp://host:9100 or CUPS raw" --> P
  D -- "Windows spooler, RAW datatype over USB" --> P
```

## Data flow

1. The editor draws the finished label at the printer's resolution, turns it into black and white dots, and wraps it in TSPL.
2. The desktop app hands those bytes to the Windows spooler unchanged. The web editor sends them to the server.
3. The server writes a print request to its event log and tells every open screen.
4. The print agent asks for work every 3 seconds, prints, saves the result to disk and reports it on the next poll.
5. For a task card, the agent builds the label itself from the task's text.

Job states, retries and expiry: [How printing works](docs/ARCHITECTURE.md#how-printing-works).

## Engineering trade-offs

| Choice | Benefit | Cost |
|---|---|---|
| [Raw TSPL, not the Windows driver](docs/DECISIONS.md#1-send-raw-tspl) | Labels print at the designed size | Only works with TSPL printers |
| [One bitmap per editor label](docs/DECISIONS.md#2-print-editor-labels-as-one-bitmap) | Any font, angle or image prints as previewed | 9,600 bytes of image data for a 40 × 30 mm label |
| [The agent pulls jobs](docs/DECISIONS.md#3-the-agent-pulls-jobs) | No open ports on the home network | Up to 3 seconds before a job starts, and constant polling |
| [An event log as the source of truth](docs/DECISIONS.md#4-an-event-log-as-the-source-of-truth) | Replay and live updates from one mechanism | One server instance, and start-up replays the whole log |
| [Report a doubtful print as failed](docs/DECISIONS.md#5-report-a-doubtful-print-as-failed) | No duplicate serial numbers after a crash | Someone has to check the label |
| [A server with no packages](docs/DECISIONS.md#6-a-server-with-no-packages) | No third-party runtime code to update | Routing, cookies and OAuth are written by hand |

## Tech stack

| Part | Built with |
|---|---|
| Editor | TypeScript, React 19, Vite, HTML canvas |
| Desktop app | Electron 33, electron-builder, PowerShell with the Winspool API |
| Server | Node.js standard library, Server-Sent Events |
| Storage | MariaDB through a Deployer data API, or local files |
| Print agent | Python 3 standard library, systemd |
| Sign-in and sync | Google OAuth 2.0 and Calendar API |

## Prerequisites

| To | You need |
|---|---|
| Use the desktop editor | Windows 10 or 11 and the Gprinter GP-3120TL driver |
| Develop or host | Node.js 20 or newer |
| Run the print agent | Linux with Python 3.8 or newer, and the printer on USB or the network |

You do not need a printer to try it.

## Quickstart

**Use it on Windows.** Install the driver, then the setup file from [Releases](https://github.com/nyx-ulrix/Thermal-printer-editor/releases/latest). Follow [Design your first template](docs/TUTORIALS.md#1-design-your-first-template).

**Run the board and web editor locally**

```bash
git clone https://github.com/nyx-ulrix/Thermal-printer-editor
cd Thermal-printer-editor
npm install
npm run build:web
ALLOW_OPEN_BOARD=1 AGENT_TOKEN=dev-token npm run start:web
```

Open <http://kanban.localhost:4173> and <http://printer-editor.localhost:4173>. `ALLOW_OPEN_BOARD=1` skips sign-in and is refused in production.

**Run the desktop editor from source**

```bash
npm install
npm run dev
```

To print to a file instead of a printer, see [Tutorial 4](docs/TUTORIALS.md#4-run-everything-locally-without-a-printer).

## Configuration

The desktop editor is set up in the app. The server and the agent read environment variables: sign-in client, allowed accounts, agent token, site addresses, label size and printer. They are listed in [Deployment and configuration](docs/DEPLOYMENT.md#server-configuration), and the agent has an example file, [`agent/agent.env.example`](agent/agent.env.example). The server refuses to start if sign-in is not configured.

## Testing

```bash
npm run typecheck                               # editor, desktop and web
python3 -I agent/printer_agent.py --self-test   # Linux or macOS
cd kanban && npm test                           # 38 server tests
```

What each one covers: [Development](docs/DEVELOPMENT.md#tests-and-checks).

## Deployment

The live sites run on a self-hosted Deployer instance and deploy on every push to `main`. The print agent installs beside the printer with `sudo sh agent/install.sh`. Full steps, including Google sign-in and calendar setup: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Project structure

```text
electron/             desktop main process: window, storage, raw printing
src/                  the React editor shared by desktop and web
  components/         canvas, panels, toolbar, Home / Print / Settings views
  lib/                TSPL, rasterising, media, fonts, layout, storage
  web/                web entry and the bridge to the server
kanban/
  server.mjs          both sites, sign-in, broker, storage, print queue
  calendar.mjs        Google Calendar sync
  server.test.mjs     server tests
  public/             the board (one HTML file), icons, service worker
agent/                Linux print agent, systemd unit, installer, env example
deploy/deployer.json  hosting manifest for the live app
docs/                 documentation, audits, screenshots and sample labels
STYLE_GUIDE.md        visual rules for the board
HANDOVER.md           current state and next steps
vite.web.config.ts    web editor build
```

## Documentation

| Document | Contents |
|---|---|
| [User guide](docs/USER_GUIDE.md) | Every feature of the editor and the board |
| [Tutorials](docs/TUTORIALS.md) | First label, serial numbers, printing a card, local setup |
| [Architecture](docs/ARCHITECTURE.md) | Label pipeline, print queue, events, storage, security |
| [TSPL reference](docs/TSPL.md) | What reaches the printer, with captured output |
| [Web and API contract](docs/WEB.md) | Routes, status codes, limits, sign-in, sync |
| [Decisions](docs/DECISIONS.md) | What was chosen, why and what it costs |
| [Deployment](docs/DEPLOYMENT.md) | Settings, hosting, Google setup, print agent |
| [Development](docs/DEVELOPMENT.md) | Running from source, tests and rules |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Problems, known limits and FAQ |
| [Print agent](agent/README.md) | Install, calibration and agent problems |
| [Audits](docs/audits/) | Four review rounds and accepted findings |
| [Style guide](STYLE_GUIDE.md) · [Handover](HANDOVER.md) | Design rules; current state |

## Limitations

The server runs as one instance, and the agent does not run on Windows. The full list is in [Known limits](docs/TROUBLESHOOTING.md#known-limits).
