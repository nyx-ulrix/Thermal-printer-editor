# Troubleshooting, limits and FAQ

## Troubleshooting

- **Board says NO AGENT:** the agent isn't polling. Check `systemctl status kanban-print-agent` and its logs; `bad AGENT_TOKEN (HTTP 401)` means the token differs from the server's.
- **Board says the printer isn't ready:** the agent runs but can't reach the printer. Check `ls -l /dev/usb/lp0` (load the module with `sudo modprobe usblp`), that the `kanban-print` user is in group `lp`, and that CUPS or `ipp-usb` hasn't claimed the printer.
- **"Not allowed" after Google sign-in:** that account isn't in `ALLOWED_EMAILS`; use "Use a different Google account".
- **"Too many failed attempts":** the IP is locked out for 15 minutes after 20 failed sign-ins.
- **Editor print says it's queued but nothing prints:** it waits for the printer, and expires after an hour if the printer doesn't come back.
- **Deploy fails at "Starting":** read `deployer app logs thermal-kanban/thermal-kanban`. The server names any missing setting.
- **Labels shifted, faint or skipping:** adjust `OFFSET_*_DOTS` or `DENSITY`, and check `LABEL_GAP_MM` matches the stock (run the printer's gap calibration by holding FEED at power-on).

More printer and agent problems: [agent/README.md](../agent/README.md#troubleshooting).

## Known limits

- Boot replays the whole event log; a snapshot would be needed around 100k events.
- One server instance only (the broker is in-process).
- A jammed USB printer can block the agent's write; `sudo systemctl restart kanban-print-agent` clears it.
- The sign-in rate limit trusts the `cf-connecting-ip` header, which is only reliable behind the Cloudflare tunnel.
- `cups:` printer targets are untested under the service's strict filesystem protection.
- The agent does not run on Windows; it relies on Linux and macOS file features.
- The editor's canvas and views have no automated tests.

## FAQ

- **Does it need a printer to try?** No. Run the server with `ALLOW_OPEN_BOARD=1` and point a local agent at a file (`PRINTER=/tmp/label.prn`, see [Run locally](DEVELOPMENT.md#run-locally)); every label lands in that file as TSPL. [docs/TSPL.md](TSPL.md) shows how to read it.
- **Why raw TSPL instead of the Windows driver?** The driver re-scales and re-pages labels to its own paper settings. Raw TSPL carries the label's size, gap, density and speed itself, so what you design is what prints.
- **Why does the agent pull jobs instead of the server pushing them?** The printer sits on a home network with no inbound ports. The agent makes outbound HTTPS requests only, so the printer never faces the internet.
- **Can the same label print twice?** Every job has an id; a retry reuses it, the agent remembers the last 200 finished ids, and a job interrupted mid-write is reported failed instead of reprinted.
- **Other printers?** Any TSPL printer should work (most Gprinter, TSC and Xprinter label models). Change the DPI in Settings if it is not 203 dpi.
- **Does it use AI or need an API key?** No.
- **Running the server tests on Windows?** They pass; POSIX permission checks are skipped there because Windows has no mode bits.
