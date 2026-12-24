# Decisions

Taken from the code, the FAQ, the [audit records](audits/) and the commit history. Each entry gives the context,
the decision and what follows from it.

| # | Decision | Date |
|---|---|---|
| 1 | [Send raw TSPL](#1-send-raw-tspl) | Aug 2026 |
| 2 | [Print editor labels as one bitmap](#2-print-editor-labels-as-one-bitmap) | Aug 2026 |
| 3 | [The agent pulls jobs](#3-the-agent-pulls-jobs) | 26 Oct 2026 |
| 4 | [An event log as the source of truth](#4-an-event-log-as-the-source-of-truth) | 26 Oct 2026 |
| 5 | [Report a doubtful print as failed](#5-report-a-doubtful-print-as-failed) | 26 Oct 2026 |
| 6 | [A server with no packages](#6-a-server-with-no-packages) | 26 Oct 2026 |
| 7 | [Google sign-in with server-side sessions](#7-google-sign-in-with-server-side-sessions) | 26 Oct 2026 |
| 8 | [One-way calendar sync](#8-one-way-calendar-sync) | 27 Oct 2026 |

## 1. Send raw TSPL

**Context.** The Windows driver scales and paginates labels using its own paper settings.

**Decision.** Generate the printer's own commands and send them through the spooler with the `RAW` datatype.
Include the size, gap, density and speed in every job.

**Consequences.** The label prints as designed, whatever the driver is set to. The app depends on TSPL, so
printers that use another language will not work.

## 2. Print editor labels as one bitmap

**Context.** TSPL's text and bar commands cannot express rotation at any angle, and imported fonts exist only
in the editor.

**Decision.** Draw the whole label on a canvas at 203 dpi and send one `BITMAP`. Labels for task cards are built
by the agent from native text commands instead.

**Consequences.** The preview and the print match. A 40 × 30 mm label takes 9,600 bytes of image data; the
captured task label takes 288 bytes in all.

## 3. The agent pulls jobs

**Context.** The printer sits on a home network with no inbound ports, while the sites have public addresses.

**Decision.** The agent makes outbound HTTPS requests every 3 seconds. Each one carries its state and results
and brings back any work.

**Consequences.** The printer never faces the internet. A job can wait up to 3 seconds, and the polling keeps
the hosted app awake.

## 4. An event log as the source of truth

**Context.** Several open boards, the editor and the agent need to see the same changes in the same order.

**Decision.** Append each change to a log, then apply it in memory, then send it to subscribers, one at a time.
Board state is rebuilt from the log at start.

**Consequences.** A failed write changes nothing, and live updates follow from the same events. The broker lives
in one process, so there can be only one server. A snapshot will be needed at around 100,000 events.

## 5. Report a doubtful print as failed

**Context.** The first audit found that restarting the agent before it reported a result printed the label
again.

**Decision.** Save "printing" to disk before the first byte. After a crash, report that job as failed. Remember
the last 200 finished jobs and repeat their stored result if they are handed out again.

**Consequences.** Labels with serial numbers are not duplicated. Someone has to check the label after a crash,
because the software cannot tell whether it came out.

## 6. A server with no packages

**Context.** The server handles sign-in, stores data and passes jobs to a printer at home.

**Decision.** Use only the Node.js standard library, including for tests. The agent likewise uses only Python's.

**Consequences.** There are no third-party runtime packages to update on the server or the agent. Cookies, OAuth
and routing are written here, so they need their own tests and [audits](audits/).

## 7. Google sign-in with server-side sessions

**Context.** The board first used a shared passcode. The first audit then found that signing out did not end a
signed-cookie session.

**Decision.** Use Google's code flow with PKCE and a list of allowed accounts. Keep sessions on the server for
7 days.

**Consequences.** There are no passwords to store, and sign-out takes effect at once. Every request checks the
allowed list again. Hosting the server needs a Google OAuth client.

## 8. One-way calendar sync

**Context.** Tasks have due dates, and a calendar already shows dates alongside everything else.

**Decision.** Copy open tasks with a due date to a calendar the app creates, asking only for access to calendars
it made. Changes in Google are not read back.

**Consequences.** There are no conflicts to resolve, and other calendars are never touched. An edit made in
Google is overwritten the next time that task is sent.
