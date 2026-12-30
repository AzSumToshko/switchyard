// The cell being edited in a spreadsheet, judged by its real text just before a key could enter it.
// Three rounds tried to predict from a list of keys what Excel would end up with, and each left a
// route (Find & Replace, ctrl+', Edit mode carried from one call to the next, autocomplete). So in
// Excel a key list runs in pieces: before every key that may enter or finish a cell's text, and at
// the end of every call, the helper looks at what has the keyboard (a "look" step of a borrow, while
// Excel is in front) and reads the text being edited, and that text is judged as the excel tool
// judges a formula. What reaches outside the workbook is cancelled with Esc and refused; what cannot
// be read while Excel may be editing is cancelled and refused too.
import { editReaches } from "../extras/office";
import type { Look, WindowInfo } from "./protocol";

/**
 * Excel's own windows, by class: the sheet's grid (EXCEL7, which has the keyboard when no cell is
 * being edited), the editor inside a cell (EXCEL6) and the formula bar (EXCEL<), where a cell's text
 * is edited, and the program's main window (XLMAIN). The formula bar shows the text of the cell
 * being edited wherever it is edited.
 */
export const EXCEL = { main: "XLMAIN", grid: "EXCEL7", editors: ["EXCEL6", "EXCEL<"], bar: "EXCEL<" } as const;

/** Excel's main window, or a dialog it opened. Other spreadsheets are judged by their keys (keys.ts). */
export const isExcel = (window: Pick<WindowInfo, "process">) => window.process.toLowerCase().replace(/\.exe$/, "") === "excel";

/**
 * The Excel main window a window belongs to: itself, or the owner its dialog hangs from. Undefined
 * for a window of another program, or one whose main window is not open.
 */
export function excelMain(window: WindowInfo, all: WindowInfo[]): WindowInfo | undefined {
  if (!isExcel(window)) return undefined;
  let at: WindowInfo | undefined = window;
  for (let step = 0; at && step < 6; step++) {
    if (at.cls === EXCEL.main) return at;
    at = at.owner ? all.find((one) => one.hwnd === at!.owner) : undefined;
  }
  return undefined;
}

/**
 * What a look tells of a spreadsheet's cell:
 * - ready: no cell is being edited (the grid has the keyboard);
 * - editing: a cell is, or may be, and `text` is what it holds now;
 * - dialog: another window of Excel has the keyboard, so keys meant for the sheet would land there;
 *   with `text` when it keeps the sheet from taking input, as a cell may be edited under it
 *   (Insert Function's arguments are typed while the cell is edited, and its OK enters it);
 * - unknown: it could not be read, and Excel may be editing.
 */
export type CellState = { kind: "ready" } | { kind: "editing"; text: string } | { kind: "dialog"; hwnd: number; text?: string } | { kind: "unknown"; why: string };

/** The text a look read from a control, or undefined when it was not read whole. */
const whole = (part: { text?: string; length?: number } | undefined): string | undefined =>
  part?.text !== undefined && (part.length === undefined || part.length <= part.text.length) ? part.text : undefined;

/**
 * What a look says of Excel's cell editing. The grid having the keyboard is the only sure sign that
 * nothing is being edited. The cell's editor or the formula bar having it (or the caret) means a
 * cell is edited, with the editor's text (or the formula bar's, which shows the same). Anything else
 * inside Excel's window (the ribbon, a pane, no focus) may come with a cell being edited, and so may
 * a dialog that keeps Excel's window from taking input: there the formula bar is judged.
 */
export function cellState(look: Look | undefined): CellState {
  if (!look) return { kind: "unknown", why: "the program's keyboard could not be looked at" };
  if (look.why) return { kind: "unknown", why: look.why };
  const editor = (cls: string | undefined) => cls !== undefined && (EXCEL.editors as readonly string[]).includes(cls);
  const bar = whole(look.bar);
  const unread = { kind: "unknown", why: "the cell being edited could not be read" } as const;
  if (look.hwnd && editor(look.cls)) {
    const text = whole(look) ?? bar;
    return text === undefined ? unread : { kind: "editing", text };
  }
  if (look.caret && editor(look.caretCls)) return bar === undefined ? unread : { kind: "editing", text: bar };
  const inMain = look.main === undefined || look.root === look.main;
  if (look.hwnd && look.cls === EXCEL.grid && inMain) return { kind: "ready" };
  if (look.hwnd && look.root !== undefined && !inMain) {
    if (look.mainEnabled) return { kind: "dialog", hwnd: look.root };
    return bar === undefined ? { kind: "unknown", why: "a dialog keeps the sheet from taking input, and the formula bar could not be read" } : { kind: "dialog", hwnd: look.root, text: bar };
  }
  return bar === undefined ? { kind: "unknown", why: "what has the keyboard is not the sheet, and the formula bar could not be read" } : { kind: "editing", text: bar };
}

/** Whether a cell's text, as read, may not be entered: it reaches outside the workbook (editReaches). */
export function cellReaches(state: CellState, completing: boolean): boolean {
  if (state.kind === "unknown") return true;
  const text = state.kind === "editing" ? state.text : state.kind === "dialog" ? state.text : undefined;
  return text !== undefined && editReaches(text, completing);
}

const [ENTER, TAB, ESC, BACKSPACE, DELETE] = [0x0d, 0x09, 0x1b, 0x08, 0x2e];
const MODIFIER = new Set([0x10, 0x11, 0x12]);
/** Keys that move between cells when none is being edited: arrows, home, end and the page keys. */
const MOVING = new Set([0x25, 0x26, 0x27, 0x28, 0x24, 0x23, 0x21, 0x22]);

/** A key that types a character into the cell (a letter, digit or sign, with shift or not), which never enters it. */
function types(codes: number[]): boolean {
  if (codes.includes(0x11) || codes.includes(0x12)) return false;
  const rest = codes.filter((key) => !MODIFIER.has(key));
  if (rest.length !== 1) return false;
  const key = rest[0]!;
  return (key >= 0x30 && key <= 0x39) || (key >= 0x41 && key <= 0x5a) || key === 0x20 || (key >= 0xba && key <= 0xc0) || (key >= 0xdb && key <= 0xde);
}

/**
 * Whether a key may enter a cell's text or finish it: anything but typing a character, backspace,
 * delete and Esc. That is enter and tab with any of shift, ctrl and alt, the arrows and the other
 * keys that move, f9 (which works out the selected part of a formula), and every shortcut, as one
 * may open a dialog that enters the cell or run a command with it.
 */
export function mayEnter(codes: number[]): boolean {
  if (types(codes)) return false;
  const rest = codes.filter((key) => !MODIFIER.has(key));
  return !(rest.length === 1 && (rest[0] === BACKSPACE || rest[0] === DELETE || rest[0] === ESC) && !codes.includes(0x11) && !codes.includes(0x12));
}

/** Tab alone, which with Formula AutoComplete's list open puts the chosen name into the formula. */
export const completes = (codes: number[]) => codes.length === 1 && codes[0] === TAB;

/**
 * Whether, with no cell being edited, a key leaves it so: enter, tab and the keys that move (with
 * shift or ctrl), and Esc. They select another cell and open none, so a list of them needs no look
 * between its keys.
 */
export function keepsReady(codes: number[]): boolean {
  if (codes.includes(0x12)) return false;
  const rest = codes.filter((key) => !MODIFIER.has(key));
  return rest.length === 1 && (rest[0] === ENTER || rest[0] === TAB || rest[0] === ESC || MOVING.has(rest[0]!));
}

// ---- features that change cells without editing one ----

/**
 * Words of Replace in Office's languages, as a button, tab or menu entry names it (Replace, Replace
 * All, Find and Replace…). Replace rewrites the text of cells and of formulas across a sheet without
 * a cell being edited, so what it would make cannot be read before it does it.
 */
export const REPLACE_WORDS = /(?<![\p{L}\p{N}_])(?:replace|replace\s+all|ersetzen|alle\s+ersetzen|remplacer|reemplazar|substituir|sostituisci|vervangen|zamień|nahradit|ersätt|erstat|erstatt|değiştir|csere|korvaa|înlocuire|înlocuiește|nahradiť|zamijeni|zamenjaj|αντικατάσταση|заменить|замінити|замени|замяна|החלף|استبدال|thay\s+thế)(?![\p{L}\p{N}_])|置換|替换|取代|바꾸기/iu;

/**
 * Text to Columns, by the names of its button and wizard: it enters each piece of a cell as if typed,
 * so text that starts with "=" becomes a formula without a cell being edited. Flash Fill writes
 * values, and Fill copies formulas the sheet already holds, so they are left as they are.
 */
export const COLUMNS_WORDS = /(?<![\p{L}\p{N}_])(?:text\s+to\s+columns|text\s+in\s+spalten|textkonvertierungs-assistent|texte\s+en\s+colonnes|texto\s+en\s+columnas|texto\s+para\s+colunas|testo\s+in\s+colonne|tekst\s+naar\s+kolommen|tekst\s+jako\s+kolumny|text\s+do\s+sloupců|text\s+till\s+kolumner|текст\s+по\s+столбцам)(?![\p{L}\p{N}_])|区切り位置|分列|資料剖析|텍스트\s*나누기/iu;

/**
 * AutoCorrect, by the names of its button and window in Office's languages: an entry of its own
 * changes text as a cell is entered, after it was judged. Its list is shared by Office's programs,
 * so this holds in all of them.
 */
export const AUTOCORRECT_WORDS = /(?<![\p{L}\p{N}_])(?:autocorrect|autokorrektur|correction\s+automatique|autocorrección|correzione\s+automatica|autocorrectie|autokorekta|autokorrigering|автозамена)(?![\p{L}\p{N}_])|オートコレクト|自动更正|自動校正|자동\s*고침/iu;

/** Words of a button that closes or cancels a dialog, the one thing done in a dialog refused otherwise. */
export const CLOSE_WORDS = /^(?:close|cancel|schließen|abbrechen|fermer|annuler|cerrar|cancelar|fechar|chiudi|annulla|sluiten|annuleren|zamknij|anuluj|zavřít|stornovat|stäng|avbryt|luk|annuller|lukk|kapat|iptal|bezárás|mégse|sulje|peruuta|закрыть|отмена|затвори|отказ|閉じる|キャンセル|关闭|取消|關閉|닫기|취소)$/iu;

/** ctrl+h: Find and Replace. */
export const opensReplace = (codes: number[]) => codes.length === 2 && codes.includes(0x11) && codes.includes(0x48);
