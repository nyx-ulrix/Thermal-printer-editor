# Architecture

Three programs share one label printer: a Windows desktop editor, a Node server with two websites, and a
Python agent beside the printer.

- [Overview](#overview)
- [Label pipeline in the editor](#label-pipeline-in-the-editor)
- [How printing works](#how-printing-works)
- [Events, storage and calendar](#events-storage-and-calendar)
- [Security](#security)
- [Where the code lives](#where-the-code-lives)

## Overview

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

## Label pipeline in the editor

The desktop and web editors are the same React app. Only the last step, sending bytes, differs.

```mermaid
flowchart LR
  T["Template<br/>media, elements, input fields"] --> F["fields.ts<br/>fill in values"]
  F --> L["groupLayout.ts<br/>place grouped elements"]
  L --> R["jobRaster.ts<br/>draw the whole label at 203 dpi"]
  R --> M["imageMono.ts<br/>convert to 1 bit"]
  M --> S["tspl.ts<br/>header, BITMAP, PRINT"]
  S -- "desktop" --> W["rawPrint.ts<br/>Windows spooler, RAW"]
  S -- "web" --> B["bridge.ts<br/>POST /api/editor/print"]
```

- **One bitmap.** The finished label is drawn on a canvas and sent as a single TSPL `BITMAP`. Any font, angle
  or image therefore prints as previewed. The Settings test print is the exception: it uses the printer's
  own `TEXT` and `BAR` commands.
- **Images.** Each image is turned to greyscale and cut at a threshold, or dithered with Floyd–Steinberg using
  the same threshold as its pivot. The error of each pixel spreads 7/16 right, 3/16 below-left, 5/16 below
  and 1/16 below-right, in one pass over the pixels.
- **Packing.** Eight dots make one byte, highest bit first. TSPL prints a 0 bit, so every byte is inverted just
  before sending.
- **Snapping.** While dragging, the moving box is compared with the label's edges and centre lines and with
  other elements. The closest match within the tolerance wins on each axis and is shown as a guide.
- **Undo.** The history keeps up to 80 snapshots of the design. A whole drag counts as one step.
- **Raw printing on Windows.** The main process runs a PowerShell script that calls the Winspool API with
  the `RAW` datatype, so the driver passes the bytes through untouched.

## How printing works

There are two kinds of print job, and both go through the same queue:

| Kind | Comes from | What the agent receives | How the label is built |
|---|---|---|---|
| `task` | Print on a kanban card | the task (title, notes, column, urgency, due date) | The agent builds the TSPL itself from the label settings in its env file: urgency and column on the top line, the due date in the footer |
| `raw` | Print in the web editor | base64 TSPL bytes | Sent to the printer unchanged; the editor's TSPL already sets size, gap, density and speed |

A job moves through `queued` → `sent` → `printed` or `failed`:

1. The server records `print.requested` in the event log. A raw job's bytes go to a separate store first and are deleted once the job finishes; they never reach the event log or any browser.
2. The agent polls `POST /api/agent/poll` every 3 seconds with its printer state, system stats and the results of finished jobs. Jobs are handed out only while the agent reports the printer ready, at most 10 per poll.
3. A handed-out job becomes `sent`. If no result arrives within 60 s it is handed out again; the agent remembers the last 200 finished job ids, so a lost acknowledgement never reprints.
4. The agent marks a job "printing" on disk before writing any byte. If it dies mid-write it reports that job failed on restart ("check the label and print again") instead of printing it twice.
5. If sending fails before anything reached the printer (printer off, connection refused), the job is not acknowledged and is redelivered later. If it fails part-way, the job is reported failed, since something may have printed.

Expiry rules:
- Task jobs never expire.
- A raw job still `queued` 1 hour after it was requested fails as expired.
- A raw job stuck as `sent` for over an hour is handed out flagged `expired`, and the agent fails it unless it already printed it. The server gives up on it after a further day. A late "printed" report always wins over an expiry.
- At most 50 raw jobs wait at once; the 51st is refused with a clear message.

### Job states

```mermaid
stateDiagram-v2
  [*] --> queued: print.requested
  queued --> sent: handed to the agent
  sent --> sent: no result after 60 s, handed out again
  sent --> printed: agent reports success
  sent --> failed: agent reports an error
  queued --> failed: raw job waited 1 hour
  failed --> printed: late success replaces an expiry
  printed --> [*]
  failed --> [*]
```

### One print, end to end

```mermaid
sequenceDiagram
  participant E as Editor or board
  participant S as Server
  participant L as Event log
  participant A as Print agent
  participant P as Printer
  E->>S: Print
  S->>L: Append print.requested
  S-->>E: Job queued
  A->>S: Poll: printer ready, stats, results
  S->>L: Append print.sent
  S-->>A: Up to 10 jobs
  A->>A: Save "printing" to disk
  A->>P: TSPL bytes
  A->>A: Save the result to disk
  A->>S: Next poll carries the result
  S->>L: Append print.finished
  S-->>E: Status by live stream or job lookup
```

Saving to disk before and after the write is what makes a restart safe. A job found in the "printing" state
is reported as failed, and a finished job that is handed out again only has its stored result repeated.

## Events, storage and calendar

- **Event log.** Every change is an event (`task.created`, `task.updated`, `task.deleted`, `print.requested`, `print.sent`, `print.finished`) with a unique id. The broker appends it to the log first, then applies it to in-memory state, then fans it out to subscribers, one event at a time, so log order is apply order. If the append fails, the request fails and nothing changes. Board state is the fold of the log, replayed on boot (duplicate ids are skipped; a torn last line in the file log is cut off).
- **Topics.** `tasks` and `print` are persisted. `printer` and `resources` (agent reports) are ephemeral.
- **Storage.** Deployed, everything lives in the Deployer project's MariaDB through Deployer's data API: `kanban_events` (the log), `editor_kv` (editor settings and templates), `kanban_sessions`, `print_payloads` and `kanban_calendar` (the Google Calendar link; its refresh token is encrypted with a key derived from `SESSION_SECRET`). Locally it is files under `kanban/data/` (`events.jsonl`, `editor/`, `sessions/`, `payloads/`, `calendar/`; directories `0700`, files `0600`).
- **Calendar sync** (`kanban/calendar.mjs`) follows the `tasks` topic: each change queues the task, and changes in quick succession go out as one request. Event ids are `kb` + the task's UUID, so a re-added date reuses its event. Every 6 hours, on boot and on *Sync now* it reconciles: it removes its own events whose task is gone, done or undated. Failures retry with backoff up to 5 minutes; a revoked Google grant stops the sync until you connect again.
- **One instance.** The broker is in-process, so the server runs as a single instance.

## Security

- **Sign-in:** Google OAuth code flow with PKCE (S256), `state` and `nonce`, run on the server. The ID token is checked for issuer, audience, expiry, nonce and a verified email in `ALLOWED_EMAILS`, which is checked again on every request.
- **Sessions:** server-side, 7 days, extended while you use the site. The cookie is `__Host-sid` (`HttpOnly; Secure; SameSite=Lax`), per site; Sign out ends the session on the server.
- **Cross-site requests:** every state-changing API call must carry `X-Requested-With: kanban`. The live stream only answers same-origin requests.
- **Browser hardening:** a strict Content Security Policy on both sites (the board allows only its own inline script, by hash; the editor allows only its own scripts), HSTS on https, and no framing.
- **Rate limits:** 20 failed sign-ins per IP per 15 minutes, and a separate limit of 20 bad agent tokens per IP. Requests without a token don't count, so other web pages can't lock the agent out.
- **Agent:** a Bearer token of at least 32 characters, and https only (plain http only for localhost). It runs as an unprivileged user under a hardened systemd unit. Its token lives in a root-only env file and is removed from the process environment after start-up.
- **Label safety:** task text is escaped inside TSPL strings, so a title can't inject printer commands. Raw editor jobs are passed through unchanged; only allowed accounts can send them.
- **Limits:** request bodies are capped at 64 KB (8 MB for editor storage, 2 MB per raw label). There are at most 5 live streams per account and 50 in all. Editor storage is capped at 200 keys and 64 MB.

The audits that shaped these rules are in [audits/](audits/). The full contract is in [WEB.md](WEB.md).

## Where the code lives

| Path | Responsibility |
|---|---|
| [`src/App.tsx`](../src/App.tsx) | Editor state, views and printing |
| [`src/components/`](../src/components) | Canvas, panels, toolbar, Home, Print and Settings views |
| [`src/hooks/useDesignHistory.ts`](../src/hooks/useDesignHistory.ts) | Undo and redo |
| [`src/lib/`](../src/lib) | TSPL, rasterising, snapping, groups, fields, fonts, storage |
| [`src/web/bridge.ts`](../src/web/bridge.ts) | Stands in for the desktop app's printer and storage access |
| [`electron/`](../electron) | Window, printer list, raw printing, templates on disk |
| [`kanban/server.mjs`](../kanban/server.mjs) | Both sites, sign-in, broker, storage and print queue |
| [`kanban/calendar.mjs`](../kanban/calendar.mjs) | Google Calendar sync |
| [`kanban/public/index.html`](../kanban/public/index.html) | The board, in one file |
| [`agent/printer_agent.py`](../agent/printer_agent.py) | Polling, label building, printing and job state |
