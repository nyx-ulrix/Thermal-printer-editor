# User guide

Everything the editor and the board can do. For step-by-step recipes see [Tutorials](TUTORIALS.md).

- [Desktop editor](#desktop-editor)
- [Web editor](#web-editor)
- [Kanban board](#kanban-board)

## Desktop editor

You lay out the label on a live preview, save it as a template, then fill in values and print a run, without changing the paper size in Windows printer preferences.

### Design
- Live label canvas with rulers, snap guides and a floating toolbar
- Add **text**, **lines**, **images**, **input fields** and **groups**
- Drag to move, resize from handles, align, bring forward or send back, rotate in quarter turns
- Click text on the label to retype it; the box grows with what you type
- Drop an image onto the label to place it, then adjust threshold, dither and invert for thermal output
- Group elements into rows or columns, with padding and gap
- Reorder layers by dragging, with the arrow keys on a focused grip, or with Move up / Move down on touch screens; click a group's arrow to hide its children
- Undo and redo while you design

### Media
- Width, height, gap, density, speed and print direction, set from the app
- Die-cut labels with a rounded-corner preview, or continuous stock
- Keep-out padding inside the label edge
- Size presets you can add and edit in Settings
- Warns when content sits past the 76 mm print width or off the label

### Fonts
- Built-in thermal and Roman faces, plus a starter set of common desktop fonts
- Import TTF or OTF files and reuse them on any text or input field
- Point sizes you can type or nudge

### Templates
- Save the full design: media, every element and every input field
- Open a template later and keep editing it
- Group templates on Home; click a group name to hide its cards
- Duplicate, move or delete from the Home preview cards

### Print
- Fill in text or image inputs without changing the design
- Drag input fields to choose the order they appear on the Print page
- Count-up fields bump serial numbers after each successful print, keeping zero padding
- Reuse values from the last run, or pick a saved fill
- Choose printer and copies; the job goes out as raw TSPL so the driver does not rewrite the label
- Ctrl+Enter prints from anywhere on the Print page
- Test print from Settings to check the connection

### Workspace
- Home, Design, Print and Settings
- Light, dark, or follow the system; the label preview stays white stock with black ink
- Remembers the last media size, copies, printer and theme

### Install

Install the Gprinter GP-3120TL driver so the printer appears in Windows, then run the setup exe from [Releases](https://github.com/nyx-ulrix/Thermal-printer-editor/releases). Templates stay on that computer as editable design files in the app data folder.

![Editor design view](media/editor-design.webp)

## Web editor

https://printer-editor.liewjiaen.com is the same React app as the desktop editor, built for the browser (`npm run build:web` → `web-dist/`). A small bridge (`src/web/bridge.ts`) stands in for the desktop app's file and printer access:

- **Settings and templates** are stored on the server (table `editor_kv`), so they follow your account across browsers and devices. A failed save rolls back to the last value the server confirmed.
- **Printing** sends the label as raw TSPL to the server, which queues it for the print agent. There is one printer, "GP-3120TL via print agent", shown ready or not ready from the agent's last report.
- After pressing Print the editor waits up to 60 s for the agent to confirm. If the printer is busy or offline the label stays queued and prints when the printer is back. A queued editor label that has not printed within **1 hour** is dropped as expired, so an old label never comes out unexpectedly.
- Each print carries its own job id, and a retry reuses it, so a retry after a lost reply never prints twice.
- **Phones** (up to 820 px wide) get a stacked layout, a canvas zoomed to fit the width, touch-sized controls and tap wording.

![Editor on a phone](media/editor-phone.webp)

## Kanban board

https://kanban.liewjiaen.com is a three-column board (**To do**, **Doing**, **Done**) whose cards can be printed as labels.

- **Cards** have a title (up to 140 characters), optional notes (up to 1000), an urgency (low, medium or high) and an optional due date and time. Add them with the New task form; edit or delete them on the card (delete asks to confirm).
- **Colours:** a band across the top of each card shows its urgency (low teal, medium yellow, high red) and its due date: "Due today", "Due tomorrow", the date, or **OVERDUE** once it has passed (not in Done). The card itself takes its column's colour: To do pale red, Doing pale yellow, Done pale blue.
- **Moving cards:** drag them to another column or use the arrow buttons. On a phone, hold a card for a moment (or press its dotted handle) to pick it up; the page scrolls when your finger nears the top or bottom edge.
- **Order:** within a column, cards sort by due date (soonest first, no date last), then by urgency (high first).
- **Folding columns:** tap a column's name to fold it away; Done starts folded. Each browser remembers your choice.
- **Due dates** are picked from a calendar in the board's own style, usable by keyboard (arrows move by day and week, Page Up/Down by month, Enter picks, Escape closes). The optional **due time** is typed beside it: `15:00`, `1500`, `9:30`, `3pm` and `3:30 pm` all work. A task with a time is overdue once that time passes.
- **Google Calendar sync** (Settings → Google Calendar → Connect): every open task with a due date becomes an event in a calendar called *Kanban* that the app creates in your Google account. It is all-day, or 30 minutes at the due time, coloured by urgency. Editing, moving or deleting the task updates the event within seconds; marking it done or clearing its date removes the event. The sync is one way (changes made in Google Calendar are not read back) and only ever touches events it made itself. *Sync now* and *Disconnect* are in Settings.
- **Install as an app:** in Chrome, use the install icon in the address bar (or Settings → Install app). The board and the label editor install separately, each with its own icon. The board's icon is a riso-printed to-do checkbox.
- **Print** on a card queues a label for it. One label per task waits at a time: pressing Print again while one is queued returns the same job instead of queuing another.
- **Live updates:** every open board sees changes instantly over Server-Sent Events; the board reconnects by itself after a drop.
- **Printer dot:** next to LIVE in the header, PRINTER has a teal dot when the printer is ready and a red one when it is down. Clicking it opens the details. Print buttons read *Queue print* while it is down; the label waits and prints when the printer is back.
- **Settings** (header button): your account (the signed-in email and Sign out), and a *Printer and resources* dropdown with the printer state and its reason, plus the resource monitor: the print agent's machine reports CPU, memory, disk, load, temperature and uptime with every poll (a NO AGENT stamp when it has stopped reporting).
- **Label editor link** in the header signs you in to the editor with the same Google account.

![Kanban board](media/board.webp)
