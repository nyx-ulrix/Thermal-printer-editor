# TSPL output reference

The GP-3120TL speaks **TSPL** (TSC Printer Language): plain-text commands ending in CRLF, with raw bitmap bytes spliced in where needed. Everything in this project ends up as TSPL, so this page shows exactly what goes over the wire. The samples are real captures: the local print agent was pointed at a file instead of the USB printer (`PRINTER=~/label.prn`) and the jobs below were printed from the web editor and the board.

Units: the printer is 203 dpi, so **8 dots = 1 mm**. Coordinates are in dots from the top-left corner of the label.

## Label settings header

Every job starts the same way, built from the label's media settings (`tsplMediaHeader` in [`src/lib/tspl.ts`](../src/lib/tspl.ts), `build_label` in [`agent/printer_agent.py`](../agent/printer_agent.py)):

| Command | Example | Meaning |
|---|---|---|
| `SIZE w mm,h mm` | `SIZE 40 mm,30 mm` | Label width and height |
| `GAP g mm,0` | `GAP 2 mm,0` | Gap between die-cut labels; `GAP 0 mm,0` for continuous stock |
| `DENSITY n` | `DENSITY 8` | Darkness, 0 (light) to 15 (dark) |
| `SPEED n` | `SPEED 4` | Inches per second |
| `DIRECTION n` | `DIRECTION 1` | 0 or 1; 1 flips the label 180° |
| `REFERENCE x,y` | `REFERENCE 0,0` | Origin offset (the agent's `OFFSET_*_DOTS` calibration) |
| `CLS` | | Clear the image buffer before drawing |
| `PRINT sets,copies` | `PRINT 1,1` | Print the buffer; the editor's copies count goes in the second number |

## Editor labels: one rasterised bitmap

The editor renders the whole label in the browser (or the Electron renderer) at 203 dpi, thresholds or dithers it to 1 bit, and sends it as a single `BITMAP`. That is why any font (including imported TTF/OTF), any rotation and any image prints exactly as previewed: the printer never lays out text itself.

Captured from the web editor ([full file](media/sample-editor-label.tspl), bitmap bytes summarised):

```
SIZE 40 mm,30 mm
GAP 2 mm,0
DENSITY 8
SPEED 4
DIRECTION 1
REFERENCE 0,0
CLS
BITMAP 0,0,40,240,0,<9600 bytes of 1-bit raster>
PRINT 1,1
```

`BITMAP x,y,widthBytes,heightDots,mode,data`: 40 bytes per row × 8 = 320 dots = 40 mm wide, 240 rows = 30 mm tall, mode 0 (overwrite). In TSPL a **0 bit is a printed (black) dot**, the inverse of most image formats, so `toWirePolarity` flips the bits before sending.

Decoding those 9600 bytes back into an image gives the label as the printer saw it:

![Decoded bitmap: FILAMENT / PETG black / 0042](media/sample-editor-label.png)

The design behind it is three elements: a text element (`FILAMENT`, 16 pt) and two input fields, *Material* and *Serial* (counts up after each print). See [Tutorials → your first template](TUTORIALS.md#1-design-your-first-template).

The editor's **TSPL** panel (Design view, left side) shows the same commands live as you edit, with bitmap data summarised.

## Task labels from the board: native text commands

A kanban card's label is built by the print agent on the Linux machine from the task's fields and the label settings in its env file. It uses the printer's built-in fonts, so the job is tiny (288 bytes here). Captured output ([file](media/sample-task-label.tspl)):

```
SIZE 40 mm,30 mm
GAP 2 mm,0
DENSITY 8
SPEED 4
DIRECTION 1
REFERENCE 0,0
CLS
TEXT 16,16,"1",0,1,1,"MEDIUM  TODO  #0988ef"
BAR 16,30,288,3
TEXT 16,37,"3",0,1,1,"Print shelf labels"
TEXT 16,63,"2",0,1,1,"Pantry, 40x30 die-cut"
TEXT 16,212,"1",0,1,1,"2026-12-18 07:48"
PRINT 1,1
```

| Command | Meaning |
|---|---|
| `TEXT x,y,"font",rotation,xMul,yMul,"content"` | Built-in font `"1"` (8×12), `"2"` (12×20), `"3"` (16×24); rotation 0/90/180/270 |
| `BAR x,y,width,height` | Solid rectangle; used for rules (here a 3-dot line under the header) |

Layout: urgency, column and a short task id on the top line, a rule, the title (wrapped), the notes, and the created/due date in the footer.

**Escaping.** A task title is untrusted text. Line breaks are folded to spaces (a newline would end the command and let the rest run as a new command), and `"` is written as `\["]`, the manual's escape for a literal quote. Characters the printer fonts cannot draw are replaced. The agent's `--self-test` checks this, including a title that tries to inject `PRINT`.

## Try it yourself

```bash
python3 agent/printer_agent.py --dump-label "Some title"   # a task label's TSPL, no printer needed
```

Or run the whole stack locally with a file as the printer ([Tutorials → no printer](TUTORIALS.md#4-run-everything-locally-without-a-printer)) and open the file after printing.

## Sending TSPL by hand

| Where | How |
|---|---|
| Linux, USB | `cat label.prn > /dev/usb/lp0` (module `usblp`) |
| Network printer | `nc printer-host 9100 < label.prn` |
| Windows | The desktop editor sends through the spooler with the `RAW` datatype ([`electron/rawPrint.ts`](../electron/rawPrint.ts)), so the driver passes the bytes untouched |

Calibrate the gap sensor once per stock: hold FEED while powering on until the printer feeds a few labels.
