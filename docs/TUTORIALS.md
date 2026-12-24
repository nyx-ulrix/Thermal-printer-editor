# Tutorials and how-to guides

Short, task-shaped guides. For the full feature list see the [user guide](USER_GUIDE.md); for what reaches the printer see [TSPL.md](TSPL.md).

- [1. Design your first template](#1-design-your-first-template)
- [2. Print a run with serial numbers](#2-print-a-run-with-serial-numbers)
- [3. Print a kanban card](#3-print-a-kanban-card)
- [4. Run everything locally without a printer](#4-run-everything-locally-without-a-printer)
- [5. Use your own label stock](#5-use-your-own-label-stock)
- [6. Set up the print agent next to the printer](#6-set-up-the-print-agent-next-to-the-printer)
- [7. Build the Windows installer](#7-build-the-windows-installer)

## 1. Design your first template

Works the same in the desktop app and the web editor.

1. Open **Design** (pencil icon). A new label starts with one text element, *Sample label*.
2. Click the text on the label and type a heading, e.g. `FILAMENT`. In **Properties** on the right, set *Size (pt)* to 16 and *X* / *Y* to 3 and 2 mm.
3. Under **Add**, click **Input field** (the second button). An input field is a box whose text you fill in at print time. Set its *Label* to `Material`, *Default text* to `PLA white`, *Y* to 11 mm and *Box width* to 34 mm.
4. Add another input field: *Label* `Serial`, *Default text* `0001`, *Y* 21 mm, and tick **Count up after print**.
5. Open **Templates** in the right column, type a name (`Filament spool`) and press **Save template**. Confirm the name in the dialog (Enter saves, Esc cancels).

![The finished design](media/editor-design.webp)

Tips: drag elements to move them, drag the handles to resize, Ctrl+Z / Ctrl+Y undo and redo, and the **TSPL** panel on the left shows the printer commands as you work.

## 2. Print a run with serial numbers

1. Open **Print** (printer icon). The template's input fields are listed in the order you choose (drag the grip to reorder).
2. Type `PETG black` for *Material* and `0042` for *Serial*. Enter moves to the next field.
3. Set **Copies** and press the blue print button, or **Ctrl+Enter** from anywhere on the page.
4. After a successful print the serial becomes `0043`, keeping its zero padding. The values are saved under **Saved values**, so the next run can reuse them.

![Print page](media/editor-print.webp)

In the web editor the label goes to the print agent; the status line says "1 label sent to agent." once the agent confirms. If the printer is offline the label waits in the queue and prints when it is back, or is dropped after an hour so an old label never surprises you.

## 3. Print a kanban card

1. On the board, fill in **New task** (title, optional notes, column, urgency, optional due date and time) and press **Add**.
2. Press the printer button on the card. The label is queued; pressing it again while it waits returns the same job instead of queuing a second one.
3. The dot next to the printer icon in the header shows the printer state. Click it for the agent's report: CPU, memory, disk, temperature and uptime of the machine the printer is on.
4. The receipt icon in the header switches to **Print view**, which redraws every card as the black-and-white label it would print.

![Board print view](media/board-print-view.webp)

## 4. Run everything locally without a printer

Needs Node.js 20+ and Python 3.8+ (the agent is Linux/macOS only; on Windows run it in WSL, which reaches `localhost` on the host).

```bash
npm install
npm run build:web
ALLOW_OPEN_BOARD=1 AGENT_TOKEN=devtoken-devtoken-devtoken-devtoken npm run start:web
```

In a second terminal (WSL on Windows):

```bash
touch /tmp/label.prn                      # the agent reports "not ready" until the target exists
SERVER_URL=http://localhost:4173 AGENT_TOKEN=devtoken-devtoken-devtoken-devtoken \
  PRINTER=/tmp/label.prn STATE_DIR=/tmp/agent-state python3 agent/printer_agent.py
```

Open http://kanban.localhost:4173 and http://printer-editor.localhost:4173. The printer dot turns teal within a few seconds. Every label you print overwrites `/tmp/label.prn` with its TSPL. `ALLOW_OPEN_BOARD=1` skips Google sign-in and only works on http origins outside production.

## 5. Use your own label stock

- **Editor:** Design → **Media**: width, height, gap (0 for continuous rolls), density, speed, direction, die-cut corner radius and keep-out padding. Save frequently used sizes as presets in Settings.
- **Board labels:** set `LABEL_WIDTH_MM`, `LABEL_HEIGHT_MM`, `LABEL_GAP_MM` in `/etc/kanban-print-agent.env`, then `sudo systemctl restart kanban-print-agent`. Run `--test-print` for a calibration label and nudge `OFFSET_X_DOTS` / `OFFSET_Y_DOTS` (8 dots = 1 mm) until it is centred.
- Run the printer's gap calibration whenever you change stock: hold FEED while switching it on.

## 6. Set up the print agent next to the printer

On the Linux machine the printer is plugged into:

```bash
git clone https://github.com/nyx-ulrix/Thermal-printer-editor && cd Thermal-printer-editor
sudo sh agent/install.sh
sudoedit /etc/kanban-print-agent.env       # SERVER_URL and AGENT_TOKEN (same value as the server)
sudo systemctl restart kanban-print-agent
journalctl -u kanban-print-agent -f
```

The agent only makes outbound HTTPS requests, so nothing on that machine is exposed. Details and troubleshooting: [agent/README.md](../agent/README.md).

## 7. Build the Windows installer

```bash
npm install
npm run dist        # release/Receipt Printer Editor Setup <version>.exe
```

Install the Gprinter GP-3120TL Windows driver first so the printer shows up in the editor's printer list; the editor bypasses the driver's layout by sending raw TSPL.
