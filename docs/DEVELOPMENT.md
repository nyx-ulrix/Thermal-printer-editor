# Development

Needs Node.js 20 or later. The print agent needs Python 3.8 or later on Linux or macOS; on Windows, run it
in WSL.

## Run locally

### Desktop editor

```bash
npm install
npm run dev          # Electron app with hot reload
npm run dist         # Windows installer: release/Receipt Printer Editor Setup <version>.exe
```

### Board and web editor

```bash
npm install
npm run build:web                    # builds the web editor into web-dist/
ALLOW_OPEN_BOARD=1 AGENT_TOKEN=dev-token npm run start:web
```

Then open http://kanban.localhost:4173 and http://printer-editor.localhost:4173 (browsers send `*.localhost` to your own machine). `ALLOW_OPEN_BOARD=1` skips sign-in and is refused with https origins or `NODE_ENV=production`. Data goes to `kanban/data/`.

The board alone, without building the editor: `cd kanban && ALLOW_OPEN_BOARD=1 AGENT_TOKEN=dev-token npm start`.

To try printing without a printer, point a local agent at a file:

```bash
SERVER_URL=http://localhost:4173 AGENT_TOKEN=dev-token PRINTER=/tmp/label.prn STATE_DIR=/tmp/agent-state \
  python3 agent/printer_agent.py
```

[Tutorial 4](TUTORIALS.md#4-run-everything-locally-without-a-printer) walks through the same setup, printing
to a file instead of a printer. On Windows PowerShell, set variables first:
`$env:ALLOW_OPEN_BOARD='1'; $env:AGENT_TOKEN='dev-token'; npm run start:web`.

## Tests and checks

```bash
cd kanban && npm test                       # server tests (Node's built-in runner)
python3 -I agent/printer_agent.py --self-test
npm run typecheck                           # TypeScript, desktop and web
npm run build:web                           # web editor build
npm run build                               # desktop build
```

| Check | Covers |
|---|---|
| `npm test` in `kanban/` | 38 tests: events and replay, storage, sign-in, sessions, limits, job hand-out and expiry, calendar sync. Google and the database are stand-ins |
| Agent `--self-test` | Label layout, TSPL escaping, job state across restarts, printer errors. Linux or macOS only |
| `npm run typecheck` | The editor, desktop and web |

The editor's canvas and views have no automated tests. Check them by hand in the web build.

## Making a change

- **Board interface:** follow [`STYLE_GUIDE.md`](../STYLE_GUIDE.md).
- **API or limits:** update [`WEB.md`](WEB.md) and `server.test.mjs` in the same change.
- **Label output:** compare with the captured samples in [`TSPL.md`](TSPL.md).
- **Agent and server:** deploy both together, since an older agent ignores newer job flags.
- **Current state and next steps:** [`HANDOVER.md`](../HANDOVER.md).
