// What a person looking at a terminal would see: xterm.js without its window. The program's output
// goes in; out come the rows on the screen, the cursor, the lines that scrolled away, and what is
// new since an earlier look.
import { Terminal, type IBuffer, type IBufferCell, type IMarker } from "@xterm/headless";
import { WINDOWS_BUILD } from "./conpty";
import type { Redactor } from "./redactor";

export const SCROLLBACK = 5000;
/** Past this much output still to be worked through, reading waits. */
const BEHIND = 1_000_000;

interface Row {
  text: string;
  /** Goes on from the row above: one long line, broken by the width of the screen. */
  wrapped: boolean;
  /** A secret was taken out of it, so its columns are no longer the screen's. */
  hidden?: boolean;
}

/** A place in the output to compare with later: where the screen began, and what was on it. */
export interface Mark {
  marker?: IMarker;
  lines: string[];
  scrolled: number;
  /** The screen under a full-screen program. */
  full?: string[];
  /** What stood out then: in a menu that may be all that a key press changes. */
  lit: string[];
}

export interface Since {
  lines: string[];
  /** The screen was wiped or a full-screen program has it, so this is the screen, not an addition to it. */
  whole: boolean;
  /** More was printed in between than is kept. */
  missed: boolean;
}

const bare = (lines: string[]) => {
  const out = [...lines];
  while (out.length && !out.at(-1)!.trim()) out.pop();
  return out;
};

export class Screen {
  readonly term: Terminal;
  title = "";
  private waiting = 0;
  private scrolled = 0;

  /** `answer` types what the terminal itself replies, for programs that ask it what it can do or where the cursor is. */
  constructor(cols: number, rows: number, private readonly redactor: Redactor, answer: (text: string) => void) {
    this.term = new Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true, ...(WINDOWS_BUILD ? { windowsPty: { backend: "conpty" as const, buildNumber: WINDOWS_BUILD } } : {}) });
    this.term.onData(answer);
    this.term.onTitleChange((title) => (this.title = title));
    this.term.onScroll(() => void this.scrolled++);
  }

  get cols(): number {
    return this.term.cols;
  }

  get rows(): number {
    return this.term.rows;
  }

  /** A full-screen program (an editor, a pager) has the screen; it keeps no scrollback. */
  get fullScreen(): boolean {
    return this.term.buffer.active.type === "alternate";
  }

  get behind(): boolean {
    return this.waiting > BEHIND;
  }

  write(bytes: Uint8Array | string): void {
    this.waiting += bytes.length;
    this.term.write(bytes, () => void (this.waiting -= bytes.length));
  }

  /** Resolves when everything written so far is on the screen. */
  settled(): Promise<void> {
    return new Promise((done) => this.term.write("", done));
  }

  resize(cols: number, rows: number): void {
    this.term.resize(cols, rows);
  }

  /** The cursor's place on the screen, counted from 1. */
  cursor(): { row: number; col: number } {
    const buffer = this.term.buffer.active;
    return { row: buffer.cursorY + 1, col: Math.min(buffer.cursorX + 1, this.cols) };
  }

  /**
   * Rows `from` up to (not including) `to`, with secrets taken out, also where the width of the screen
   * broke one in two. `hide` is run as well, over whole lines put together again, so a secret it
   * looks for by its shape is found even when the edge of the screen cut it.
   */
  private read(buffer: IBuffer, from: number, to: number, hide?: (text: string) => string): Row[] {
    const one = (y: number): Row => {
      const line = buffer.getLine(y);
      return { text: line?.translateToString(false) ?? "", wrapped: line?.isWrapped ?? false };
    };
    const rows: Row[] = [];
    for (let y = from; y < to; y++) rows.push(one(y));
    const clean = hide ? (text: string) => hide(this.redactor.clean(text)) : this.redactor.active ? (text: string) => this.redactor.clean(text) : undefined;
    if (clean && rows.length) {
      // A row that is full to its last column may go on in the next, whether or not the terminal says so.
      const joined = (above: Row, below: Row) => below.wrapped || /\S$/.test(above.text);
      let first = from;
      while (first > 0 && from - first < 50) {
        const above = one(first - 1);
        if (!joined(above, rows[0]!)) break;
        rows.unshift(above);
        first--;
      }
      for (let start = 0; start < rows.length; ) {
        let end = start + 1;
        while (end < rows.length && joined(rows[end - 1]!, rows[end]!)) end++;
        const whole = rows.slice(start, end).map((row) => row.text).join("");
        const kept = clean(whole);
        if (kept !== whole) {
          // Cut again at the width of the screen; only a line that grew keeps the rest on its last row.
          for (let index = start; index < end; index++) {
            const at = (index - start) * this.cols;
            rows[index]!.hidden = true;
            rows[index]!.text = index === end - 1 ? kept.slice(at) : kept.slice(at, at + this.cols);
          }
        }
        start = end;
      }
      rows.splice(0, from - first);
    }
    // A prompt's last space matters to whoever waits for it: the cursor's row keeps what is before the cursor.
    const cursor = buffer.baseY + buffer.cursorY - from;
    return rows.map((row, index) => ({ ...row, text: index === cursor && !row.hidden ? row.text.slice(0, buffer.cursorX) + row.text.slice(buffer.cursorX).trimEnd() : rows[index + 1]?.wrapped && !row.hidden ? row.text : row.text.trimEnd() }));
  }

  /**
   * The visible rows, as they stand. With `hide`, it is run over each whole line before the line is
   * cut into rows: run over the rows one by one, it would miss a secret the edge of the screen broke.
   */
  screen(hide?: (text: string) => string): string[] {
    const buffer = this.term.buffer.active;
    return bare(this.read(buffer, buffer.baseY, buffer.baseY + this.rows, hide).map((row) => row.text));
  }

  /** Whole lines from a row to the end of what was printed, those broken by the width of the screen put together again. */
  private lines(buffer: IBuffer, from: number): string[] {
    const out: string[] = [];
    for (const row of this.read(buffer, from, buffer.length)) {
      if (row.wrapped && out.length) out[out.length - 1] += row.text;
      else out.push(row.text);
    }
    return bare(out);
  }

  /** The last lines, scrolled away or not. */
  scrollback(count: number): { lines: string[]; total: number } {
    const all = this.lines(this.term.buffer.normal, 0);
    return { lines: all.slice(-count), total: all.length };
  }

  /** Remembers how things look now. `previous` is the mark it replaces. */
  mark(previous?: Mark): Mark {
    const normal = this.term.buffer.normal;
    if (this.fullScreen) {
      // What is under a full-screen program does not change while it runs.
      return { marker: previous?.marker, lines: previous?.lines ?? [], scrolled: previous?.scrolled ?? 0, full: this.screen(), lit: this.highlighted() };
    }
    if (previous?.marker) previous.marker.dispose();
    return { marker: this.term.registerMarker(-normal.cursorY), lines: this.lines(normal, normal.baseY), scrolled: this.scrolled, lit: this.highlighted() };
  }

  /** What is different from an earlier look: from the first line that changed to the end. */
  since(mark: Mark | undefined): Since {
    const normal = this.term.buffer.normal;
    if (this.fullScreen) {
      const now = this.screen();
      const same = mark?.full && now.join("\n") === mark.full.join("\n") && !this.relit(mark);
      return same ? { lines: [], whole: false, missed: false } : { lines: now, whole: true, missed: false };
    }
    if (!mark) return { lines: this.lines(normal, 0), whole: false, missed: false };
    const gone = mark.marker ? mark.marker.isDisposed || mark.marker.line < 0 : false;
    if (gone && this.scrolled - mark.scrolled >= SCROLLBACK) return { lines: this.lines(normal, 0), whole: false, missed: true };
    if (gone) return { lines: this.lines(normal, normal.baseY), whole: true, missed: false };
    const now = this.lines(normal, mark.marker?.line ?? 0);
    let first = 0;
    while (first < now.length && first < mark.lines.length && now[first]!.trimEnd() === mark.lines[first]!.trimEnd()) first++;
    if (first < now.length) return { lines: now.slice(first), whole: false, missed: false };
    if (now.length < mark.lines.length || this.relit(mark)) return { lines: this.lines(normal, normal.baseY), whole: true, missed: false };
    return { lines: [], whole: false, missed: false };
  }

  private relit = (mark: Mark) => this.highlighted().join() !== mark.lit.join();

  /**
   * Text that stands out by its background, as a menu shows which entry is chosen. A person sees it
   * at a glance; the plain text of the screen does not say it. Nothing when half the screen does.
   */
  highlighted(): string[] {
    const buffer = this.term.buffer.active;
    const out: string[] = [];
    let cell: IBufferCell | undefined;
    const rows = this.read(buffer, buffer.baseY, buffer.baseY + this.rows);
    for (let y = 0; y < this.rows; y++) {
      const line = buffer.getLine(buffer.baseY + y);
      if (!line) continue;
      let from = -1;
      for (let x = 0; x <= this.cols; x++) {
        cell = x < this.cols ? line.getCell(x, cell) : undefined;
        const lit = Boolean(cell && x < this.cols && (cell.isInverse() || !cell.isBgDefault()));
        if (lit && from < 0) from = x;
        if (!lit && from >= 0) {
          const text = this.redactor.active ? rows[y]!.text.slice(from, x).trim() : line.translateToString(true, from, x).trim();
          if (text) out.push(`row ${y + 1} "${text.slice(0, 80)}"`);
          from = -1;
        }
      }
    }
    return out.length <= 6 ? out : [];
  }

  dispose(): void {
    this.term.dispose();
  }
}
