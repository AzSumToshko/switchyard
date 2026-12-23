// The Office tools on real Excel, Word and PowerPoint: hidden ones the test starts itself, with
// documents it makes in a temporary folder and closes again. The user's own are never asked for,
// except to see that they are found by attaching, and then only the test's own are running.
// Skipped where Office is not installed. Outlook: one draft, made and deleted, only with SWITCHYARD_LIVE_OFFICE=1.
import "./home";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Office, OfficeHelper, detectOffice } from "../src/toolbox/extras/office";
import { processNames } from "../src/toolbox/extras/winlist";
import type { Caller } from "../src/toolbox/outputs";

setDefaultTimeout(90_000);
/**
 * That a call fails, and with which words. Not expect().rejects: Bun waits for that one inside the
 * callback that read the last answer, so the next answer from another process never gets read.
 */
async function refused(call: Promise<unknown>, words: RegExp) {
  const said = await call.then((value) => `it did not fail: ${JSON.stringify(value)}`, (err) => (err as Error).message);
  expect(said).toMatch(words);
}
const work = mkdtempSync(join(tmpdir(), "switchyard-office-"));
const caller: Caller = { key: "task-office", label: "Office test", cwd: work, roots: [work] };
const installed = await detectOffice();
const running = processNames().map((name) => name.toLowerCase());
const excelFree = !running.includes("excel.exe");
// PowerPoint only ever runs once, so a test of it would be in the user's own.
const powerpointFree = Boolean(installed.powerpoint) && !running.includes("powerpnt.exe");

/** An Office whose programs are the test's own. One per program, so they start side by side. */
const make = () => Object.assign(new Office(), { helper: new OfficeHelper(true) });
const [excel, word, show] = [make(), make(), make()];

beforeAll(async () => {
  await Promise.all([installed.excel && excel.helper.call("excel", "open"), installed.word && word.helper.call("word", "open")]);
});
afterAll(async () => {
  await Promise.all([excel, word, show].map((one) => one.helper.finish()));
});

describe.if(Boolean(installed.excel))("Excel", () => {
  test("writes values and formulas, and reads them back", async () => {
    const wrote = await excel.excel(caller, { action: "write_range", range: "A1", values: [["Име", "Total", "When"], ["Ana", 12.5, "2026-12-24"], ["Bo", null, true], ["Sum", "=SUM(B2:B3)", "=1/0"]] });
    expect(wrote.text).toContain("Wrote 12 cells at A1:C4");
    const read = await excel.excel(caller, { action: "read_range" });
    expect(read.text).toEndWith("Име\tTotal\tWhen\nAna\t12.5\t2026-12-24\nBo\t\ttrue\nSum\t12.5\t#DIV/0!");
    expect((await excel.excel(caller, { action: "read_range", range: "B4", formulas: true })).text).toEndWith("=SUM(B2:B3)");
    const part = await excel.excel(caller, { action: "read_range", range: "A:C", max_cells: 6 });
    expect(part.text).toContain("the first part of 4 rows by 3 columns");
    expect(part.text).toEndWith("Ana\t12.5\t2026-12-24");
  });

  test("mistakes come back in words, and change nothing", async () => {
    await refused(excel.excel(caller, { action: "read_range", sheet: "Nope" }), /no sheet "Nope"/);
    await refused(excel.excel(caller, { action: "read_range", range: "hello there" }), /not a range/);
    await refused(excel.excel(caller, { action: "write_range", range: "A1:B2", values: [[1, 2, 3], [4, 5, 6]] }), /2 rows by 3 columns/);
    await refused(excel.excel(caller, { action: "read_range", workbook: "budget.xlsx" }), /No open workbook/);
    await refused(excel.excel(caller, { action: "save" }), /never saved/);
    await refused(excel.excel(caller, { action: "save", path: join(tmpdir(), "..", "elsewhere.xlsx") }), /outside your project/);
    await refused(excel.excel(caller, { action: "open", path: "missing.xlsx" }), /no file/);
  });

  test("adds a sheet, saves into the project, and is found by attaching to it", async () => {
    expect((await excel.excel(caller, { action: "add_sheet", sheet: "Extra" })).text).toContain("Extra");
    await refused(excel.excel(caller, { action: "add_sheet", sheet: "a/b" }), /cannot be called/);
    const saved = await excel.excel(caller, { action: "save", path: "книга" });
    const path = join(work, "книга.xlsx");
    expect(saved.text).toContain(path);
    expect(existsSync(path)).toBe(true);
    const open = await excel.excel(caller, { action: "list_open" });
    expect(open.text).toContain("книга.xlsx (in front): ");
    expect(open.text).toMatch(/Extra/);
    expect(open.text.match(/Лист|Sheet/g)!.length).toBeGreaterThan(0);
    if (excelFree) {
      // The way the tools work for real: a helper that starts nothing and finds the Excel that runs.
      const attached = new Office();
      try {
        // The first sheet, by the name this Excel gives it in its own language: the new one is in front now.
        const first = open.text.match(/Sheets: ([^(;]+?) \(/)![1]!;
        const got = await attached.excel(caller, { action: "read_range", workbook: path, sheet: first, range: "A2:B2" });
        expect(got.text).toEndWith("Ana\t12.5");
      } finally {
        attached.helper.stop();
      }
    }
  });
});

describe.if(Boolean(installed.word))("Word", () => {
  test("inserts, replaces, reads, saves and exports", async () => {
    await word.word(caller, { action: "insert", text: "Dear customer,\nWe owe you 100^2 euro. Поздрави" });
    await word.word(caller, { action: "insert", text: "Invoice\n", at: "start", style: "Heading 1" });
    await word.word(caller, { action: "insert", text: " (final)", after: "Invoice" });
    expect((await word.word(caller, { action: "replace", find: "100^2", text: "250" })).text).toContain("Replaced it 1 time");
    expect(await word.word(caller, { action: "replace", find: "nowhere", text: "x" })).toMatchObject({ isError: true });
    await refused(word.word(caller, { action: "insert", text: "x", style: "No Such Style" }), /Nothing was inserted/);
    const read = await word.word(caller, { action: "read" });
    expect(read.text).toEndWith("Invoice (final)\nDear customer,\nWe owe you 250 euro. Поздрави");
    expect((await word.word(caller, { action: "save", path: "letter.docx" })).text).toContain(join(work, "letter.docx"));
    const pdf = await word.word(caller, { action: "export_pdf", save_to: "letter.pdf" });
    expect(pdf.text).toContain("Copy: ");
    expect(readFileSync(join(work, "letter.pdf")).subarray(0, 5).toString()).toBe("%PDF-");
    // Saved once, it has its place; it is not moved elsewhere.
    await refused(word.word(caller, { action: "save", path: "other.docx" }), /already kept/);
  });
});

describe.if(powerpointFree)("PowerPoint", () => {
  test("reads the slides and their notes, and exports them", async () => {
    const path = join(work, "talk.pptx");
    const script = "$a = New-Object -ComObject PowerPoint.Application; $p = $a.Presentations.Add(0); $s = $p.Slides.Add(1, 2); $s.Shapes(1).TextFrame.TextRange.Text = 'Hello'; $s.Shapes(2).TextFrame.TextRange.Text = 'First point'; $s.NotesPage.Shapes.Placeholders(2).TextFrame.TextRange.Text = 'Say hi'; $p.SaveAs($env:SY_OUT); $p.Close(); if ($a.Presentations.Count -eq 0) { $a.Quit() }";
    const child = Bun.spawn(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, SY_OUT: path }, stdout: "ignore", stderr: "pipe", windowsHide: true });
    await child.exited;
    expect(existsSync(path)).toBe(true);
    for (let i = 0; i < 60 && processNames().some((name) => /^powerpnt\.exe$/i.test(name)); i++) await Bun.sleep(250);
    await show.helper.call("powerpoint", "open", { path });
    const read = await show.powerpoint(caller, { action: "read", presentation: "talk" });
    expect(read.text).toContain("## Slide 1\nHello\nFirst point\nNotes: Say hi");
    expect((await show.powerpoint(caller, { action: "list_open" })).text).toContain("1 slides");
    await show.powerpoint(caller, { action: "export_pdf", presentation: "talk", save_to: "talk.pdf" });
    expect(readFileSync(join(work, "talk.pdf")).subarray(0, 5).toString()).toBe("%PDF-");
  });
});

test("a program that is not installed is said so, and nothing is started", async () => {
  const none = new Office();
  none.detect = async () => (none.found = { word: "C:\\word.exe" });
  await refused(none.excel(caller, { action: "list_open" }), process.platform === "win32" ? /Excel is not installed.*installed: Word/ : /only be used on Windows/);
});

test.if(process.env.SWITCHYARD_LIVE_OFFICE === "1" && Boolean(installed.outlook) && !running.includes("outlook.exe"))("live: a draft in Outlook is made and deleted again", async () => {
  const mail = make();
  writeFileSync(join(work, "attached.txt"), "hello");
  try {
    const folders = await mail.outlook(caller, { action: "list_folders" });
    expect(folders.isError).toBeFalsy();
    const made = await mail.helper.call<{ entry: string; store: string }>("outlook", "draft", { subject: "Switchyard test draft", body: "Made by a test; deleted again.", files: [join(work, "attached.txt")] }, 80_000);
    expect(made.entry.length).toBeGreaterThan(10);
    expect(await mail.helper.call<boolean>("outlook", "delete_draft", { ...made }, 80_000)).toBe(true);
    const calendar = await mail.outlook(caller, { action: "calendar_list" });
    expect(calendar.isError).toBeFalsy();
    const search = await mail.outlook(caller, { action: "search", max: 2 });
    expect(search.isError).toBeFalsy();
  } finally {
    await mail.helper.finish();
  }
});
