// The parts of the desktop tools that use the real screen, pointer and keyboard: the drawn cursors,
// borrowing the pointer for a real click, a context menu, real typing, and waiting for the user as
// the real pointer and keyboard say. They move the mouse for a moment, so they run only with
// SWITCHYARD_LIVE_DESKTOP=1, against a form of the test's own, while nobody uses the computer.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import "./home";
import { openTestWindow, type TestWindow } from "./desktop-form";
import { HelperBackend } from "../src/toolbox/desktop/helper";
import { DesktopService } from "../src/toolbox/desktop/service";
import type { Caller } from "../src/toolbox/outputs";

const live = process.platform === "win32" && process.env.SWITCHYARD_LIVE_DESKTOP === "1" ? describe : describe.skip;

live("the real desktop", () => {
  // The hotkey stays with the user's own Switchyard.
  const helper = new HelperBackend({ overlay: true, hotkey: false, borrow: true, log: () => {}, onHotkey: () => {} });
  const service = new DesktopService({ log: () => {}, attach: () => undefined, frozen: () => undefined });
  service.provide("shared", () => helper);
  const caller: Caller = { key: "task-live", label: "Live", roots: [], client: "claude" };
  let form: TestWindow;
  const slow = 120_000;

  beforeAll(async () => {
    [form] = await Promise.all([openTestWindow({ live: true }), helper.screens()]);
    await service.snapshot(caller, { window: form.title });
  }, slow);
  afterAll(async () => {
    service.end(caller.key);
    await Bun.sleep(100);
    helper.close();
    await form?.close();
  });

  test("a real click borrows the pointer and gives it back where it was, with the front window", async () => {
    const before = await helper.user();
    const front = (await helper.windows()).find((window) => window.foreground);
    const { text } = await service.click(caller, { target: "Pad", wait_seconds: 60 });
    expect(text).toMatch(/borrowed the pointer and keyboard for \d+ ms\)/);
    expect(text).toContain('"Pad Left');
    const after = await helper.user();
    expect(after.pointer).toEqual(before.pointer);
    if (front) expect((await helper.windows()).find((window) => window.foreground)?.hwnd).toBe(front.hwnd);
  }, slow);

  test("a context menu is opened, read and chosen from", async () => {
    const read = await service.click(caller, { target: "Cities", button: "right" });
    expect(read.text).toContain("Rename");
    expect((await service.click(caller, { target: "Cities", choose: "Rename" })).text).toContain('"Context: rename"');
  }, slow);

  test("real typing goes into the field and the keyboard is given back", async () => {
    expect((await service.type(caller, { target: "Name", text: "Live", real: true })).text).toContain('-> "Live"');
  }, slow);

  test("the drawn cursor is shown, says what it waits for, and goes when the task ends", async () => {
    const { bounds } = (await helper.windows()).find((window) => window.title === form.title)!;
    await helper.cursor({ key: caller.key, label: "Claude", color: "#d97757" }, [bounds[0] + 60, bounds[1] + 60], { window: form.hwnd, ripple: true });
    await helper.bubble(caller.key, "Waiting for you to move away…");
    expect(service.view().cursors[0]).toMatchObject({ label: "Claude", visible: true });
    // Click-through: the window under it still gets what is pointed at it.
    const shot = await helper.screenshot({ region: [bounds[0], bounds[1], 400, 200], path: `${process.env.SWITCHYARD_HOME}/cursor.jpg` });
    expect(shot.size).toEqual([400, 200]);
    service.end(caller.key);
    expect(service.view().cursors).toEqual([]);
  }, slow);

  test("while the real pointer is over the window, an action waits for it", async () => {
    const user = await helper.user();
    const { bounds } = (await helper.windows()).find((window) => window.title === form.title)!;
    const inside = user.pointer[0] >= bounds[0] && user.pointer[0] < bounds[0] + bounds[2] && user.pointer[1] >= bounds[1] && user.pointer[1] < bounds[1] + bounds[3];
    // Only says something when someone has left the pointer on the form; nobody is made to.
    if (inside) expect((await service.click(caller, { target: "Save", wait_seconds: 1 }).catch((err: Error) => ({ text: err.message }))).text).toContain("pointer is over the window");
  }, slow);
});
