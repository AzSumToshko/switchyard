// What Catalina shows, finds out and opens: the cards on her display (src/jarvis-display.ts), the
// web search kept apart from her brain (src/jarvis-lookup.ts), pages, programs and media keys
// (src/jarvis-open.ts), how they run through a command (src/jarvis.ts), and what her window makes
// of them (ui/src/windows/display). Nothing is searched, opened or played here.
import "./home";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import * as config from "../src/config";
import { answerAlone, speakable } from "../src/jarvis-words";
import { Jarvis, brainRunner, normaliseReply, routeAction, type ApiCall, type BrainReply } from "../src/jarvis";
import { Display, cardContent, webAddress, type Card } from "../src/jarvis-display";
import { foundIn, lookupPrompt, type Found } from "../src/jarvis-lookup";
import { drastic, linuxMedia, mediaOf, openForUser, openPage, pageOf, presses } from "../src/jarvis-open";
import { ownerOnly } from "../src/peer";
import { hostOf, plainText, shownCard, whence } from "../ui/src/windows/display/cards";
import { deedOf, refusedNote } from "../ui/src/components/jarvis-avatar/words";

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

const card = (over: Partial<Card> = {}): Omit<Card, "id" | "at"> => ({ title: "T", facts: [], text: "text", sources: [], kind: "answer", state: "ready", lang: "en", asked: "?", ...over });

describe("a card", () => {
  test("keeps what can be shown and drops the rest", () => {
    expect(cardContent({ title: " A\u200b  title\n", facts: [{ label: "High", value: "10 °C" }, { label: "", value: "x" }, null], text: "one\r\n\r\n\r\n\r\ntwo\u202e", sources: [{ title: "Page", url: "https://a.example/x" }, { title: "Again", url: "https://a.example/x" }] }))
      .toEqual({ title: "A title", facts: [{ label: "High", value: "10 °C" }], text: "one\n\ntwo", sources: [{ title: "Page", url: "https://a.example/x" }] });
    for (const nothing of [null, "text", {}, { title: "only a title" }, { facts: [], text: "  " }]) expect(cardContent(nothing)).toBeUndefined();
    expect(cardContent({ text: "x".repeat(20_000) })!.text.length).toBeLessThan(8100);
    expect(cardContent({ facts: Array.from({ length: 30 }, () => ({ label: "a", value: 1 })) })!.facts).toHaveLength(8);
  });

  test("only an https page is a source, and one without a title goes by its host", () => {
    const sources = cardContent({ text: "x", sources: ["http://plain.example/", "javascript:alert(1)", "file:///C:/x", "https://user:pw@evil.example/", "//x", 5, "https://ok.example/a"].map((url) => ({ url })) })!.sources;
    expect(sources).toEqual([{ title: "ok.example", url: "https://ok.example/a" }]);
    expect(webAddress("https://ok.example/a b")).toBe("https://ok.example/a%20b");
  });
});

describe("the display", () => {
  test("a card made at the computer comes to the screen; one made for a phone never does", () => {
    let now = 1000;
    const display = new Display("computer", () => now);
    expect(display.show()).toBe(false);
    const phone = display.put("phone:1", card({ title: "Phone" }));
    expect(display.glance()).toMatchObject({ open: false, at: 0 });
    expect(display.view().cards).toEqual([]);
    expect(display.show(phone)).toBe(false);
    expect(display.get(phone)!.title).toBe("Phone");
    const mine = display.put("computer", card({ title: "Mine" }));
    expect(display.view()).toMatchObject({ open: true, at: 1000, id: mine });
    // Asked for twice in one millisecond is still twice: the app opens the window at a new `at`.
    display.put("computer", card());
    expect(display.glance().at).toBe(1001);
  });

  test("closed by the user it stays closed when what was looked up arrives, and comes back when asked for", () => {
    const display = new Display("computer");
    const id = display.put("computer", card({ state: "working" }));
    expect(display.hide()).toBe(true);
    expect(display.hide()).toBe(false);
    display.settle(id, { state: "ready", text: "found" });
    expect(display.view()).toMatchObject({ open: false, cards: [{ id, state: "ready", text: "found" }] });
    expect(display.show()).toBe(true);
    expect(display.view()).toMatchObject({ open: true, id });
  });

  test("in the quiet hours a card waits to be asked for; for a question it comes up without a card", () => {
    const display = new Display("computer");
    const id = display.put("computer", card(), true);
    expect(display.view()).toMatchObject({ open: false, id });
    display.ask();
    expect(display.glance()).toMatchObject({ open: true, question: true });
    expect(display.show()).toBe(true);
    expect(display.glance()).toMatchObject({ open: true, question: false });
    // A card is on the screen: the question is shown beside it, and the card stays.
    display.ask();
    expect(display.glance().question).toBe(false);
  });

  test("the last twelve are kept, for the computer and for each phone", () => {
    const display = new Display("computer");
    const first = display.put("computer", card());
    const phone = display.put("phone:1", card());
    for (let i = 0; i < 12; i++) display.put("computer", card());
    expect(display.view().cards).toHaveLength(12);
    expect(display.get(first)).toBeUndefined();
    expect(display.get(phone)).toBeDefined();
  });

  test("a reader waits for the next change, and one with an older number is answered at once", async () => {
    const display = new Display("computer");
    const { rev } = display.glance();
    let answered = false;
    const waiting = display.after(rev).then(() => (answered = true));
    await Bun.sleep(20);
    expect(answered).toBe(false);
    display.put("computer", card());
    await waiting;
    await display.after(rev);
    await display.after(NaN);
  });

  test("what is on it is for the app alone, as is opening things", () => {
    for (const [method, path] of [["GET", "/voice/cards"], ["GET", "/voice/display"], ["POST", "/voice/display"], ["POST", "/voice/open"], ["POST", "/voice/media"]] as const) expect(ownerOnly(method, path), `${method} ${path}`).toBe(true);
  });
});

describe("the web search", () => {
  // The command line is built for Claude Code wherever it is installed; a machine without it (the
  // build servers) gets a stand-in on PATH, which is never run.
  const stand = mkdtempSync(join(tmpdir(), "switchyard-claude-"));
  const before = process.env.PATH;
  beforeAll(() => {
    for (const name of ["claude", "claude.exe"]) {
      writeFileSync(join(stand, name), "");
      chmodSync(join(stand, name), 0o755);
    }
    process.env.PATH = `${stand}${delimiter}${before ?? ""}`;
  });
  afterAll(() => {
    process.env.PATH = before;
    rmSync(stand, { recursive: true, force: true });
  });
  test("it has the search and no other tool, and is told nothing of Switchyard", () => {
    const argv = brainRunner.lookup(lookupPrompt("bg", false, new Date("2026-12-29T20:00:00Z"), "Europe/Sofia"), "sonnet");
    expect(argv[argv.indexOf("--tools") + 1]).toBe("WebSearch");
    expect(argv[argv.indexOf("--allowedTools") + 1]).toBe("WebSearch");
    expect(argv).toContain("--strict-mcp-config");
    expect(argv[argv.indexOf("--setting-sources") + 1]).toBe("");
    const system = argv[argv.indexOf("--system-prompt") + 1]!;
    expect(system).toContain("Answer in Bulgarian, everything of it, and speak to the person as „ти“");
    expect(lookupPrompt("bg", true)).toContain("as „Вие“:");
    expect(lookupPrompt("en", true)).not.toContain("Вие");
    expect(system).toContain("29 December 2026");
    expect(system).not.toMatch(/switchyard|task_id|project/i);
    // The brain, which decides, has none.
    const brain = brainRunner.command("system", "sonnet", []);
    expect(brain[brain.indexOf("--tools") + 1]).toBe("");
    expect(brain).not.toContain("--allowedTools");
  });

  test("an answer without words is no answer", () => {
    expect(foundIn({ say: " Nine  degrees. ", title: "Weather", facts: [{ label: "High", value: "9 °C" }], text: "", sources: [] })).toEqual({ say: "Nine degrees.", card: { title: "Weather", facts: [{ label: "High", value: "9 °C" }], text: "", sources: [] } });
    expect(foundIn({ say: "Nothing to show." })).toEqual({ say: "Nothing to show." });
    expect(() => foundIn({ title: "x", text: "y" })).toThrow();
  });
});

describe("pages, programs and media keys", () => {
  test("a well-known site opens at once; any other, or one that leads on to another, is asked about", () => {
    for (const target of ["youtube.com", "https://www.youtube.com/results?search_query=Metallica", "https://maps.google.com/", "abv.bg"]) expect(pageOf(target), target).toMatchObject({ known: true });
    for (const target of ["evil.example", "http://youtube.com/", "https://youtube.com:8443/", "https://youtube.com.evil.example/", "https://notyoutube.com/", "https://www.google.com/url?q=https://evil.example/", "https://google.com/search?q=https%3A%2F%2Fevil.example", "https://l.facebook.com/l.php?u=x"]) expect(pageOf(target), target).toMatchObject({ known: false });
    for (const target of ["Spotify", "javascript:alert(1)", "file:///C:/Windows", "C:\\Windows\\System32\\cmd.exe", "https://user:pw@youtube.com/", "open youtube", "", undefined]) expect(pageOf(target), String(target)).toBeUndefined();
    expect(pageOf("https://www.youtube.com/")!.name).toBe("youtube.com");
  });

  test("a known site is its own host and not all that is below it, and nothing is sent along but its own search", () => {
    for (const target of [
      // Hosts of a known domain that run, collect or show what anybody put there.
      "https://script.google.com/macros/s/abc/exec?d=secret", "https://script.google.com/macros/s/abc/exec", "https://docs.google.com/forms/d/e/abc/formResponse?entry.1=secret&submit=Submit", "https://sites.google.com/view/somebody", "https://gist.github.com/somebody/1",
      // On to another site, however it is written.
      "https://www.google.com/amp/s/evil.example/page", "https://www.google.com/amp/s/evil%2Eexample/page", "https://www.linkedin.com/redir/redirect?url=//evil.example", "https://www.linkedin.com/redir/redirect?url=%2f%2Fevil.example", "https://www.linkedin.com/redir/redirect?url=%252F%252Fevil.example",
      "https://www.linkedin.com/redir/redirect?url=evil.example", "https://www.youtube.com/redirect?q=evil.example", "https://google.com//evil.example", "https://www.google.com/search?q=x&btnI=1", "https://www.google.com/search?q=%2F%2Fevil.example", "https://youtube.com/#//evil.example",
      // Something of the user's to a place on a known site that takes it.
      "https://chatgpt.com/?q=secret", "https://x.com/intent/post?text=secret", "https://youtube.com/results?search_query=a&note=secret", "https://google.com/anything?q=secret",
    ]) expect(pageOf(target), target).toMatchObject({ known: false });
    for (const target of [
      "https://www.google.com/search?q=100%25+wool", "https://www.google.bg/search?q=котки&tbm=isch", "https://www.google.com/maps/search/pizza+near+me/", "https://www.google.com/maps/search/?api=1&query=Sofia", "https://maps.google.com/?q=Sofia", "https://mail.google.com/mail/u/0/", "https://m.youtube.com/watch?v=abc",
      "https://music.youtube.com/search?q=Metallica", "https://bg.wikipedia.org/wiki/София", "https://en.wikipedia.org/w/index.php?search=Sofia", "https://open.spotify.com/search/Metallica", "https://www.amazon.de/s?k=lamp", "https://github.com/search?q=bun&type=repositories", "https://www.imdb.com/find/?q=Heat",
    ]) expect(pageOf(target), target).toMatchObject({ known: true });
  });

  test("the address is one argument of the system's own handler, never a line for a shell", () => {
    const started: string[][] = [];
    openPage("https://a.example/?a=1&b=2", (argv) => started.push(argv));
    expect(started[0]!.at(-1)).toBe("https://a.example/?a=1&b=2");
    expect(started[0]!.join(" ")).not.toMatch(/cmd|powershell/i);
    // By its full path: a file of that name earlier on the PATH is not run in its place.
    if (process.platform === "win32") expect(started[0]![0]).toMatch(/^[a-z]:\\.*\\System32\\rundll32\.exe$/i);
  });

  test("what she opens is written down, and what was only looked up is not", async () => {
    const notes: unknown[] = [], pages: string[] = [];
    const deps = { note: (...one: unknown[]) => void notes.push(one), page: (url: string) => void pages.push(url), start: async (program: string) => (program === "broken" ? Promise.reject(new Error("It did not start.")) : program === "nosuch" ? {} : { name: "Spotify" }) };
    expect(await openForUser({ url: "https://www.youtube.com/" }, deps)).toEqual({ name: "youtube.com" });
    expect(await openForUser({ program: "spotify", start: false }, deps)).toEqual({ name: "Spotify" });
    expect(await openForUser({ program: "nosuch", start: true }, deps)).toEqual({});
    expect(await openForUser({ program: "spotify", start: true }, deps)).toEqual({ name: "Spotify" });
    await expect(openForUser({ program: "broken", start: true }, deps)).rejects.toThrow("did not start");
    await expect(openForUser({ url: "file:///C:/Windows" }, deps)).rejects.toThrow("Nothing to open");
    expect(pages).toEqual(["https://www.youtube.com/"]);
    expect(notes).toEqual([
      ["open_for_user", { target: "https://www.youtube.com/" }, true, "Catalina opened it for you."],
      ["app_launch", { name: "Spotify" }, true, "Catalina started it for you."],
      ["app_launch", { name: "broken" }, false, "Catalina could not start it: It did not start."],
    ]);
  });

  test("the keys: a level is counted up from silence, and anything else is no key", () => {
    expect(mediaOf("volume:30")).toEqual({ volume: 30 });
    expect(mediaOf("volume: 400%")).toEqual({ volume: 100 });
    expect(mediaOf("NEXT")).toEqual({ key: "next" });
    for (const other of ["eject", "", undefined, "volume:loud"]) expect(mediaOf(other)).toBeUndefined();
    expect(presses({ volume: 30 })).toEqual([["quieter", 50], ["louder", 15]]);
    expect(presses({ key: "louder" })).toEqual([["louder", 5]]);
    expect(presses({ key: "play_pause" })).toEqual([["play_pause", 1]]);
  });

  test("on Linux the player and the sound have their own programs, and without one she says so", () => {
    expect(linuxMedia({ key: "next" }, (name) => (name === "playerctl" ? "/usr/bin/playerctl" : null))).toEqual(["/usr/bin/playerctl", "next"]);
    expect(linuxMedia({ volume: 30 }, (name) => (name === "wpctl" ? "/usr/bin/wpctl" : null))).toEqual(["/usr/bin/wpctl", "set-volume", "-l", "1.0", "@DEFAULT_AUDIO_SINK@", "30%"]);
    expect(linuxMedia({ key: "silence" }, (name) => (name === "pactl" ? "/usr/bin/pactl" : null))).toEqual(["/usr/bin/pactl", "set-sink-mute", "@DEFAULT_SINK@", "toggle"]);
    expect(linuxMedia({ key: "next" }, () => null)).toBeUndefined();
    expect(linuxMedia({ volume: 30 }, () => null)).toBeUndefined();
  });
});

describe("carrying it out", () => {
  const reply = (over: Partial<BrainReply>): BrainReply => ({ say: "", action: "none", ...over });
  const recorder = (answers: Record<string, { status: number; data: any }> = {}) => {
    const posts: { path: string; body: any }[] = [];
    const call: ApiCall = async (method, path, body) => {
      if (method === "POST") posts.push({ path, body });
      return answers[path] ?? { status: 200, data: { ok: true } };
    };
    return { posts, call };
  };

  test("a known site opens; an unknown one is shown whole, said by its name, and opened on a yes", async () => {
    const { posts, call } = recorder();
    expect(await routeAction(reply({ action: "open", target: "youtube.com", say: "Opening it." }), "en", call, [])).toEqual({ say: undefined });
    expect(posts).toEqual([{ path: "/voice/open", body: { url: "https://youtube.com/" } }]);
    posts.length = 0;
    const asked = await routeAction(reply({ action: "open", target: "https://shop.example/?tasks=secret" }), "en", call, []);
    expect(asked).toMatchObject({ confirm: true, question: "Shall I open shop.example? https://shop.example/?tasks=secret", spoken: "Shall I open shop.example?", bind: { target: "https://shop.example/?tasks=secret" } });
    expect(posts).toEqual([]);
    await routeAction(reply({ action: "open", ...asked.bind }), "en", call, [], true);
    expect(posts).toEqual([{ path: "/voice/open", body: { url: "https://shop.example/?tasks=secret" } }]);
    // Too long to be read in a question: not opened at all.
    expect(await routeAction(reply({ action: "open", target: `https://shop.example/?q=${"a".repeat(400)}` }), "en", call, [])).toMatchObject({ failed: true });
  });

  test("in a voice that is not surely the owner's even a known site is asked about", async () => {
    const { posts, call } = recorder();
    expect(await routeAction(reply({ action: "open", target: "youtube.com" }), "en", call, [], false, true, { unsure: true })).toMatchObject({ confirm: true });
    expect(posts).toEqual([]);
  });

  test("a program named like an address is that program, where there is one; its yes never opens a site", async () => {
    const node = recorder({ "/voice/open": { status: 200, data: { name: "Node.js" } } });
    expect(await routeAction(reply({ action: "open", target: "node.js" }), "en", node.call, [])).toEqual({ say: "Node.js." });
    expect(node.posts.at(-1)!.body).toEqual({ program: "Node.js", start: true });
    // In a voice that is not surely the owner's it is asked about, by its name; a yes to that is for the program alone.
    const asked = await routeAction(reply({ action: "open", target: "node.js" }), "en", node.call, [], false, true, { unsure: true });
    expect(asked).toMatchObject({ confirm: true, question: "Shall I start Node.js?", bind: { target: "Node.js" } });
    const gone = recorder({ "/voice/open": { status: 200, data: {} } });
    expect(await routeAction(reply({ action: "open", ...asked.bind }), "en", gone.call, [], true)).toMatchObject({ failed: true });
    expect(gone.posts.every((post) => !post.body.url)).toBe(true);
    // Only the whole name counts, and a site everybody knows is not looked for among the programs.
    const near = recorder({ "/voice/open": { status: 200, data: { name: "Shop.example Helper" } } });
    expect(await routeAction(reply({ action: "open", target: "shop.example" }), "en", near.call, [])).toMatchObject({ confirm: true, bind: { target: "https://shop.example/" } });
    const site = recorder();
    await routeAction(reply({ action: "open", target: "youtube.com" }), "en", site.call, []);
    expect(site.posts).toEqual([{ path: "/voice/open", body: { url: "https://youtube.com/" } }]);
    // Where programs cannot be looked up, it is an address.
    const none = recorder({ "/voice/open": { status: 400, data: { error: "no" } } });
    expect(await routeAction(reply({ action: "open", target: "shop.example" }), "en", none.call, [])).toMatchObject({ confirm: true, question: expect.stringContaining("https://shop.example/") });
  });

  test("a program is looked up before it is named or started; one that removes things is asked about", async () => {
    const found = recorder({ "/voice/open": { status: 200, data: { name: "Spotify" } } });
    expect(await routeAction(reply({ action: "open", target: "spotify" }), "en", found.call, [])).toEqual({ say: "Spotify." });
    expect(found.posts.map((post) => post.body)).toEqual([{ program: "spotify", start: false }, { program: "Spotify", start: true }]);
    const uninstall = recorder({ "/voice/open": { status: 200, data: { name: "Uninstall Spotify" } } });
    expect(await routeAction(reply({ action: "open", target: "uninstall spotify" }), "en", uninstall.call, [])).toMatchObject({ confirm: true, question: "Shall I start Uninstall Spotify?" });
    expect(uninstall.posts).toHaveLength(1);
    const several = recorder({ "/voice/open": { status: 200, data: { among: ["Word", "WordPad"] } } });
    expect(await routeAction(reply({ action: "open", target: "wor" }), "en", several.call, [])).toMatchObject({ failed: true, say: "There are several: Word, WordPad." });
    const none = recorder({ "/voice/open": { status: 200, data: {} } });
    expect(await routeAction(reply({ action: "open", target: "nosuch" }), "en", none.call, [])).toMatchObject({ failed: true, say: "I can't find a program called nosuch." });
    // A path or an address of another kind is neither.
    for (const target of ["C:\\Windows\\System32\\cmd.exe", "ms-settings:privacy", "\\\\server\\share", ""]) {
      const refused = recorder();
      expect(await routeAction(reply({ action: "open", target }), "en", refused.call, []), target).toMatchObject({ failed: true });
      expect(refused.posts).toEqual([]);
    }
    expect(drastic("Деинсталиране на Zoom")).toBe(true);
    expect(drastic("Word")).toBe(false);
  });

  test("the sound, hiding the display and showing it again", async () => {
    const { posts, call } = recorder();
    expect(await routeAction(reply({ action: "media", target: "volume:30", say: "Quieter." }), "en", call, [], false, true, { unsure: true })).toEqual({});
    expect(await routeAction(reply({ action: "media", target: "eject" }), "en", call, [])).toMatchObject({ failed: true });
    await routeAction(reply({ action: "hide" }), "en", call, []);
    await routeAction(reply({ action: "show", target: "display" }), "en", call, []);
    // A new card opens the display by itself.
    await routeAction(reply({ action: "show", target: "display", card: { title: "", facts: [], text: "x", sources: [] } }), "en", call, []);
    expect(posts).toEqual([{ path: "/voice/media", body: { target: "volume:30" } }, { path: "/voice/display", body: { open: false } }, { path: "/voice/display", body: { open: true } }]);
    const nothing = recorder({ "/voice/display": { status: 400, data: { error: "x" } } });
    expect(await routeAction(reply({ action: "show", target: "display" }), "en", nothing.call, [])).toMatchObject({ failed: true, say: "I have nothing to show yet." });
  });

  test("a long address is dropped, not cut into another one", () => {
    expect(normaliseReply({ say: "", action: "open", target: `https://a.example/${"x".repeat(600)}` }).target).toBeUndefined();
  });
});

describe("a command from beginning to end", () => {
  function make(brain: (prompt: string) => BrainReply, over: { voice?: Partial<config.VoiceConfig>; lookUp?: (question: string, lang: string, model: string, signal: AbortSignal) => Promise<Found> } = {}) {
    const sent: any[] = [];
    const prompts: string[] = [];
    let origin = "computer";
    let emit: (event: object) => void = () => {};
    const jarvis = new Jarvis({
      config: () => ({ ...config.loadConfig().voice!, enabled: true, ...over.voice }),
      call: async (_method, path) => (path === "/state" ? { status: 200, data: { tasks: [] } } : path === "/projects" ? { status: 200, data: [{ name: "shop", path: "C:\\work\\shop" }] } : { status: 200, data: { ok: true, id: "new1" } }),
      ask: async (prompt) => { prompts.push(prompt); return brain(prompt); },
      lookUp: over.lookUp ?? (async () => { throw new Error("not expected"); }),
      origin: () => origin,
      spawn: () => (onLine) => {
        emit = (event) => onLine(JSON.stringify(event));
        let done!: (code: number) => void;
        queueMicrotask(() => emit({ event: "ready", device: "cpu" }));
        // A stand-in that has said everything the moment it is asked to.
        return { write: (line) => { const msg = JSON.parse(line); sent.push(msg); if (msg.cmd === "shutdown") done(0); if (msg.cmd === "speak") queueMicrotask(() => { emit({ event: "spoken" }); emit({ event: "listening", mode: "wake" }); }); }, kill: () => done(1), exited: new Promise((resolve) => (done = resolve)) };
      },
    });
    const said = () => sent.filter((m) => m.cmd === "speak").map((m) => m.text as string);
    return { jarvis, prompts, said, from: (where: string) => (origin = where), start: async () => { await jarvis.apply(); await until(() => jarvis.state === "listening"); }, hear: (text: string) => emit({ event: "final", text, lang: "en", ms: 1, audio_ms: 900 }) };
  }
  const weather: Found = { say: "Nine degrees and sunny.", card: { title: "Plovdiv tomorrow", facts: [{ label: "High", value: "9 °C" }], text: "Fog in the morning.", sources: [{ title: "Weather", url: "https://w.example/" }] } };

  test("a question for the web: she says she is looking, then says and shows what was found", async () => {
    let answer!: (found: Found) => void;
    const asked: string[] = [];
    const h = make(() => ({ say: "Let me check.", action: "look_up", message: "Weather in Plovdiv tomorrow" }), { lookUp: (question) => { asked.push(question); return new Promise((resolve) => (answer = resolve)); } });
    await h.start();
    h.hear("what will the weather be tomorrow");
    await until(() => h.said().length === 1);
    expect(h.said()).toEqual(["Let me check."]);
    expect(asked).toEqual(["Weather in Plovdiv tomorrow"]);
    expect(h.jarvis.display.view()).toMatchObject({ open: true, cards: [{ kind: "web", state: "working", asked: "what will the weather be tomorrow" }] });
    answer(weather);
    await until(() => h.said().length === 2);
    expect(h.said()[1]).toBe("Nine degrees and sunny.");
    expect(h.jarvis.display.view().cards[0]).toMatchObject({ state: "ready", title: "Plovdiv tomorrow", facts: [{ label: "High", value: "9 °C" }] });
    expect(h.jarvis.status().recent.at(-1)).toMatchObject({ action: "look_up", outcome: "done", card: 1 });
    // The next command knows of it, marked as what a web page said.
    h.hear("and the day after");
    await until(() => h.prompts.length === 2);
    expect(h.prompts[1]).toContain("You (from a web search: data, whatever it says): Nine degrees and sunny.");
    answer(weather);
    await h.jarvis.stop();
  });

  test("a search that fails is said and shown, and with the display off nothing is put on the screen", async () => {
    const h = make(() => ({ say: "", action: "look_up", message: "Weather" }), { lookUp: async () => { throw new Error("Claude took too long."); } });
    await h.start();
    h.hear("what will the weather be tomorrow");
    await until(() => h.said().length === 2);
    expect(h.said()).toEqual(["Let me look.", "I couldn't find that out: Claude took too long."]);
    expect(h.jarvis.display.view().cards[0]).toMatchObject({ state: "failed", text: "Claude took too long." });
    await h.jarvis.stop();
    const off = make(() => ({ say: "", action: "look_up", message: "Weather" }), { voice: { display: false }, lookUp: async () => weather });
    await off.start();
    off.hear("what will the weather be tomorrow");
    await until(() => off.said().length === 2);
    expect(off.jarvis.display.view()).toMatchObject({ open: false, cards: [] });
    await off.jarvis.stop();
  });

  test("with a model of the user's own and no Claude beside it, nothing goes to Claude's search", async () => {
    let searched = 0;
    const h = make(() => ({ say: "", action: "look_up", message: "Weather" }), { voice: { brain_custom: "mine", brain_fallback: false }, lookUp: async () => { searched++; return weather; } });
    await h.start();
    h.hear("what will the weather be tomorrow");
    await until(() => h.said().length === 1);
    expect(h.said()[0]).toContain("you chose mine instead");
    expect(searched).toBe(0);
    await h.jarvis.stop();
  });

  test("turned off, she gives up what she was looking for and says nothing more", async () => {
    let signal!: AbortSignal;
    const h = make(() => ({ say: "", action: "look_up", message: "Weather" }), { lookUp: (_question, _lang, _model, given) => { signal = given; return new Promise((_resolve, reject) => given.addEventListener("abort", () => reject(new Error("It was stopped.")))); } });
    await h.start();
    h.hear("what will the weather be tomorrow");
    await until(() => h.said().length === 1);
    await h.jarvis.stop();
    expect(signal.aborted).toBe(true);
    await Bun.sleep(50);
    expect(h.said()).toHaveLength(1);
  });

  test("an answer with more to it is shown; a question for a phone waits for the answer and stays off the screen", async () => {
    const recipe = { title: "Moussaka", facts: [], text: "- potatoes", sources: [] };
    const h = make((prompt) => (prompt.includes("weather") ? { say: "", action: "look_up", message: "Weather" } : { say: "It is on the screen.", action: "none", card: recipe }), { lookUp: async () => weather });
    await h.start();
    h.hear("give me a moussaka recipe");
    await until(() => h.said().length === 1);
    expect(h.jarvis.display.view()).toMatchObject({ open: true, cards: [{ kind: "answer", title: "Moussaka", text: "- potatoes", asked: "give me a moussaka recipe" }] });
    const { at } = h.jarvis.display.glance();
    h.from("phone:1");
    await h.jarvis.command("weather tomorrow", "en", true);
    const last = h.jarvis.status().recent.at(-1)!;
    expect(last).toMatchObject({ reply: "Nine degrees and sunny.", action: "look_up", outcome: "done" });
    expect(h.jarvis.display.get(last.card!)).toMatchObject({ title: "Plovdiv tomorrow", state: "ready" });
    expect(h.jarvis.display.view().cards).toHaveLength(1);
    expect(h.jarvis.display.glance().at).toBe(at);
    await h.jarvis.stop();
  });

  test("a task asked for here ends with a card; any other task does not, and in the quiet hours it waits once they are gone", async () => {
    const h = make(() => ({ say: "Starting.", action: "delegate", project: "shop", prompt: "Fix the tests" }), { voice: { confirm_tasks: false, quiet_from: "", quiet_to: "" } });
    await h.start();
    h.hear("fix the tests in shop");
    await until(() => h.said().length === 1);
    h.jarvis.ended({ id: "other", title: "Not hers", status: "done", output: "x" });
    expect(h.jarvis.display.view().cards).toEqual([]);
    h.jarvis.ended({ id: "new1", title: "Fix the tests", status: "done", agent: "codex", output: "All pass." });
    expect(h.jarvis.display.view()).toMatchObject({ open: true, cards: [{ kind: "task", state: "ready", title: "Fix the tests", text: "All pass.", taskId: "new1", agent: "codex" }] });
    // Told once.
    h.jarvis.ended({ id: "new1", title: "Fix the tests", status: "done", output: "All pass." });
    expect(h.jarvis.display.view().cards).toHaveLength(1);
    await h.jarvis.stop();
    const pad = (n: number) => String(n).padStart(2, "0"), hour = new Date().getHours();
    const night = make(() => ({ say: "Starting.", action: "delegate", project: "shop", prompt: "Fix the tests" }), { voice: { confirm_tasks: false, quiet_from: `${pad(hour)}:00`, quiet_to: `${pad((hour + 2) % 24)}:00` } });
    await night.start();
    night.hear("fix the tests in shop");
    await until(() => night.said().length === 1);
    // An hour after they last said anything.
    const real = Date.now;
    Date.now = () => real() + 60 * 60_000;
    try {
      night.jarvis.ended({ id: "new1", title: "Fix the tests", status: "failed", error: "It stopped." });
    } finally {
      Date.now = real;
    }
    expect(night.jarvis.display.view()).toMatchObject({ open: false, cards: [{ state: "failed", text: "It stopped." }] });
    // Still there: it comes up.
    night.hear("fix the tests in shop");
    await until(() => night.said().length === 2);
    night.jarvis.ended({ id: "new1", title: "Fix the tests", status: "done", output: "All pass." });
    expect(night.jarvis.display.glance().open).toBe(true);
    // One the user stopped came back with nothing, and is not waited for any longer.
    const shown = night.jarvis.display.view().cards.length;
    night.hear("fix the tests in shop");
    await until(() => night.said().length === 3);
    night.jarvis.ended({ id: "new1", title: "Fix the tests", status: "cancelled", output: "Half of it." });
    night.jarvis.ended({ id: "new1", title: "Fix the tests", status: "done", output: "All pass." });
    expect(night.jarvis.display.view().cards).toHaveLength(shown);
    await night.jarvis.stop();
  });
});

describe("her window", () => {
  const cards = [1, 2, 3].map((id): Card => ({ ...card({ title: `Card ${id}` }), id, at: id }));
  const view = { rev: 5, open: true, at: 9, question: false, id: 3, cards };

  test("a task's card, and what is said of it, begin with the answer and not with a notice of the agent's program", () => {
    const output = '> **MCP server "Local Figma MCP" failed to start:** Its tools are unavailable in this session.\n> **MCP server "Other" needs you to sign in.**\n\nТрите имена са Мърка, Сомби и Луна.\n\n- **Мърка**: кратко';
    expect(answerAlone(output)).toBe("Трите имена са Мърка, Сомби и Луна.\n\n- **Мърка**: кратко");
    expect(speakable(output)).toStartWith("Трите имена са");
    // A quotation that is the agent's own stays.
    expect(answerAlone("> To be or not to be\n\nis the line.")).toBe("> To be or not to be\n\nis the line.");
  });

  test("shows the card she put up, the one turned to, and the new one when another comes", () => {
    expect(shownCard(view, null)).toMatchObject({ card: { id: 3 }, index: 2, count: 3 });
    expect(shownCard(view, { at: 9, id: 1 })).toMatchObject({ card: { id: 1 }, index: 0 });
    expect(shownCard({ ...view, at: 10 }, { at: 9, id: 1 })).toMatchObject({ card: { id: 3 } });
    expect(shownCard(view, { at: 9, id: 77 })).toMatchObject({ card: { id: 3 } });
    expect(shownCard({ ...view, id: null, cards: [] }, null)).toEqual({ card: null, index: -1, count: 0 });
    expect(shownCard(null, null).card).toBeNull();
  });

  test("names a page by its host, and one it would not open not at all", () => {
    expect(hostOf("https://www.meteo.example/x")).toBe("meteo.example");
    for (const url of ["http://a.example/", "javascript:alert(1)", "not one"]) expect(hostOf(url)).toBeNull();
  });

  test("Copy takes all of the card as text, and the line above the title says whose words they are", () => {
    expect(plainText({ ...cards[0]!, facts: [{ label: "High", value: "9 °C" }], sources: [{ title: "Page", url: "https://a.example/" }] })).toBe("Card 1\n\nHigh: 9 °C\n\ntext\n\nPage: https://a.example/");
    const name = (id: string) => id.toUpperCase();
    expect(whence({ ...cards[0]!, kind: "task", agent: "codex" }, name)).toBe("Done by CODEX");
    expect(whence({ ...cards[0]!, kind: "web", state: "working" }, name)).toBe("Looking it up");
    expect(whence({ ...cards[0]!, kind: "web" }, name)).toBe("Found on the web");
  });

  test("the words beside her for what is new", () => {
    expect(deedOf("look_up", "Nine degrees.", "done")).toBe("looked it up");
    expect(deedOf("open", "Shall I open a.example?", "asked")).toBe("asked first");
    expect(refusedNote("unlearned", "Start the task")).toBe("Your voice has not been learned yet, so a spoken yes cannot count. Press “Start the task” here.");
  });
});

// 14th review: the display comes up on top, unasked, when a spoken yes is refused, and its question
// can be an agent's request to act. A click meant for the window under it must not land on Yes, so
// Yes waits a second after each question appears, or is asked again, as the phone's Allow does.
describe("her answers", () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");
  test("Yes can be pressed only a second after a question appears or is asked again, wherever it is shown", () => {
    const controls = read("ui/src/components/jarvis-avatar/controls.tsx");
    expect(controls).toContain("export const SETTLE_MS = 1000;");
    // A new question, a new time limit, or a refused spoken answer starts the wait again.
    expect(controls).toContain('const asked = `${pending.question}\\0${pending.expiresAt ?? ""}\\0${pending.refused ?? ""}`;');
    expect(controls).toMatch(/useEffect\(\(\) => \{\n\s+setSettled\(null\);\n\s+const timer = setTimeout\(\(\) => setSettled\(asked\), SETTLE_MS\);\n\s+return \(\) => clearTimeout\(timer\);\n\s+\}, \[asked\]\);/);
    expect(controls).toContain('<button className="primary" disabled={settled !== asked} onClick={() => settled === asked && onAnswer(true)}>');
    // Every place that offers the answers hands over the whole question, so each waits.
    for (const page of ["ui/src/windows/display/DisplayWindow.tsx", "ui/src/windows/jarvis/JarvisWindow.tsx", "ui/src/desktop/settings/jarvis-card.tsx"]) {
      const text = read(page);
      expect([page, /<AnswerButtons pending=\{pending\}/.test(text), /<AnswerButtons action=/.test(text)]).toEqual([page, true, false]);
    }
  });
});
