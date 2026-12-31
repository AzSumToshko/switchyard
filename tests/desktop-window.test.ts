// The desktop tools against a real window: the helper is compiled and started, and works a form of
// the test's own through UI Automation. The form stays behind every other window and is never
// activated; the helper runs without cursors, without the hotkey and with borrowing switched off,
// so the pointer, the keyboard and the user's windows are not touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import "./home";
import { openTestWindow, type TestWindow } from "./desktop-form";
import { HelperBackend, helperDir } from "../src/toolbox/desktop/helper";
import { DesktopService } from "../src/toolbox/desktop/service";
import type { Caller } from "../src/toolbox/outputs";

/** What a call was refused with. Not expect().rejects: that waits without letting the helper's answers in. */
const refusal = (call: Promise<unknown>) => call.then(() => "it was not refused", (err: Error) => err.message);

const onWindows = process.platform === "win32" ? describe : describe.skip;

onWindows("a real window", () => {
  const logs: string[] = [];
  const helper = new HelperBackend({ overlay: false, hotkey: false, borrow: false, log: (text) => logs.push(text), onHotkey: () => {} });
  const realUser = helper.user;
  // Whoever sits at the computer may well have the pointer there; that is tested with made-up users.
  helper.user = async () => ({ pointer: [-9999, -9999], over: [], foreground: [], idleMs: 1e6, buttons: false });
  const attached: string[] = [];
  const service = new DesktopService({ log: () => {}, attach: (task, path, caption) => (attached.push(`${task}:${caption}:${existsSync(path)}`), "Added."), frozen: () => undefined });
  service.provide("shared", () => helper);
  const caller: Caller = { key: "task-d1", taskId: "d1", label: "Form", roots: [], client: "claude" };
  let form: TestWindow;

  beforeAll(async () => {
    [form] = await Promise.all([openTestWindow(), helper.screens()]);
    await service.snapshot(caller, { window: form.title });
  }, 90_000);
  afterAll(async () => {
    helper.close();
    await form?.close();
  });
  const slow = 60_000;

  test("the helper is compiled once and kept, and says where the user is without touching anything", async () => {
    expect(existsSync(join(helperDir(), "helper.dll"))).toBe(true);
    const user = await realUser();
    expect(user.pointer).toHaveLength(2);
    expect(user.idleMs).toBeGreaterThanOrEqual(0);
    expect((await service.windows(caller)).text).toMatch(/Screen 1 \(primary\): \d+x\d+/);
  }, slow);

  test("its controls are read with names, values and states, and a password is not", async () => {
    const { text } = await service.snapshot(caller, { window: form.title });
    expect(text).toMatch(/textbox "Name" = "Ann"/);
    expect(text).toMatch(/button "Delete" \[disabled\]/);
    expect(text).toMatch(/combobox "Plan" = "Free"/);
    expect(text).toMatch(/more listitems like these/);
    expect(text).toMatch(/textbox "Password" \[password\]/);
    expect(text).not.toContain("hunter2");
    expect((await service.snapshot(caller, { find: "city 2" })).text).toContain('listitem "City 2"');
    expect((await service.snapshot(caller, { scope: "Notes" })).text).toContain("First line");
    // Text fields that were read, the password's too (it is not read out on purpose), are not said
    // to be unreadable: that flag makes an Excel dialog be cancelled.
    const fields = (await helper.snapshot(form.hwnd)).items.filter((one) => one.role === "textbox" || one.role === "document");
    expect(fields.length).toBeGreaterThan(1);
    expect(fields.filter((one) => one.unread).map((one) => one.name)).toEqual([]);
  }, slow);

  test("typing, pressing and choosing work in the background, and each answer says what changed", async () => {
    expect((await service.type(caller, { target: "Name", text: "Боби" })).text).toContain('"Ann" -> "Боби"');
    expect((await service.click(caller, { target: 'button "Save"' })).text).toContain('"Saved Боби"');
    expect((await service.click(caller, { target: "id=newsBox" })).text).toContain("now checked");
    expect((await service.action(caller, { action: "set_value", target: "Newsletter", value: "on" })).text).toContain("on already");
    expect((await service.action(caller, { action: "set_value", target: "Plan", value: "pro" })).text).toContain('"Free" -> "Pro"');
    expect(await refusal(service.action(caller, { action: "set_value", target: "Plan", value: "Gold" }))).toContain("It has: Free, Pro, Team.");
    expect((await service.action(caller, { action: "set_value", target: "Volume", value: "40" })).text).toContain('"10" -> "40"');
    expect((await service.action(caller, { action: "select", target: "City 3" })).text).toContain("now selected");
    expect((await service.action(caller, { action: "scroll", target: "Cities", direction: "down" })).text).toContain('+ d');
    expect(await refusal(service.click(caller, { target: "Delete" }))).toContain("disabled");
    // The caret stands at its start: a document is added to where the caret is.
    expect((await service.type(caller, { target: "Notes", text: "More\n" })).text).toContain('"More First line"');
  }, slow);

  test("menus are gone through by name and leave the keyboard free", async () => {
    expect((await service.action(caller, { action: "menu", menu: "File > Save As" })).text).toContain('"Menu: save as"');
    expect((await service.action(caller, { action: "menu", menu: "File > Export > PDF" })).text).toContain('"Menu: export pdf"');
    expect(await refusal(service.action(caller, { action: "menu", menu: "File > Print" }))).toContain('has no "Print". It has: Save As..., Export');
    await service.type(caller, { target: "Name", text: "Ann" });
    expect((await service.press(caller, { keys: ["home", "delete"], target: "Name" })).text).toContain('"Ann" -> "nn"');
  }, slow);

  test("a dialog that opens is reported, read and answered", async () => {
    const asked = await service.click(caller, { target: "Ask" });
    expect(asked.text).toMatch(/Opened: w[0-9a-f]+ "Sure\?"/);
    expect(await refusal(service.click(caller, { target: "Save" }))).toContain("Answer that first");
    expect((await service.click(caller, { target: "Yes" })).text).toContain('"Answer Yes"');
    expect((await service.waitUntil(caller, { for: "gone", window: "Sure?", timeout: 5 })).text).toContain("gone");
    expect((await service.waitUntil(caller, { for: "text", text: "answer yes", timeout: 5 })).text).toContain("There");
    expect(await refusal(service.waitUntil(caller, { for: "element", target: 'button "Nope"', timeout: 0 }))).toContain("Not there");
  }, slow);

  test("it is pictured and read from behind other windows", async () => {
    const shot = await service.screenshot(caller, { marks: true, caption: "The form" });
    expect(shot.text).toMatch(/\d+ controls are marked/);
    expect(existsSync(shot.images![0]!.path)).toBe(true);
    expect(shot.images![0]!.data!.length).toBeGreaterThan(5000);
    expect(attached).toEqual(["d1:The form:true"]);
    const { text } = await service.ocr(caller, { find: "Newsletter" });
    expect(text).toMatch(/\d+,\d+,\d+,\d+ {2}Newsletter/);
  }, slow);

  test("real input stays off here, and a real click says so instead of happening", async () => {
    expect(await refusal(service.click(caller, { target: "Pad" }))).toContain("borrowing is switched off");
  }, slow);

  test("the kill switch reaches the helper", async () => {
    await helper.freeze(true);
    expect(await refusal(service.click(caller, { target: 'button "Save"' }))).toContain("Stopped");
    await helper.freeze(false);
    expect((await service.click(caller, { target: 'button "Save"' })).text).toContain("Pressed");
  }, slow);

  test("a helper that dies is started again by the next call", async () => {
    const pid = helper.pid!;
    process.kill(pid);
    for (let i = 0; i < 100 && helper.pid === pid; i++) await Bun.sleep(20);
    expect(await helper.screens()).not.toBeEmpty();
    expect(helper.pid).not.toBe(pid);
    expect(logs.join("\n")).toContain("the next call starts it again");
    // Refs from before are explained, not acted on blindly.
    expect((await service.snapshot(caller, {})).text).toContain("Save");
  }, slow);

  test("windows are moved and closed, and the agent is told the window is gone", async () => {
    // Where Windows really put it: with display scaling a window can land a pixel or two off.
    const moved = (await service.manage(caller, { action: "move", x: 240, y: 220 })).text.match(/ at (-?\d+),(-?\d+) /);
    expect(moved).not.toBeNull();
    expect(Math.abs(Number(moved![1]) - 240)).toBeLessThanOrEqual(2);
    expect(Math.abs(Number(moved![2]) - 220)).toBeLessThanOrEqual(2);
    expect((await service.press(caller, { keys: "alt+f4" })).text).toMatch(/window "Switchyard test .*" closed/);
    expect(await refusal(service.snapshot(caller, {}))).toMatch(/Say which window|is closed/);
  }, slow);
});
