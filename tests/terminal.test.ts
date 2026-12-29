// The parts of the terminals that need no terminal: keys, command lines, what the emulated screen
// says, hiding secrets, and what is made of the answers about an ssh host.
import "./home";
import { describe, expect, test } from "bun:test";
import { checkHost, namesIn, sshProblem, ssidFrom, tailnetFrom, type HostDeps } from "../src/toolbox/terminal/hosts";
import { quoteArg } from "../src/toolbox/terminal/conpty";
import { area } from "../src/toolbox/terminal/index";
import { keyCode, keyNames } from "../src/toolbox/terminal/keys";
import { Redactor } from "../src/toolbox/terminal/redactor";
import { SCROLLBACK, Screen } from "../src/toolbox/terminal/screen";
import { cutStart, nameFrom } from "../src/toolbox/terminal/service";
import { commandLineFor, hostName, withWslEnv } from "../src/toolbox/terminal/shells";
import { useHomelab } from "../src/toolbox/system/homelab";
import { redact } from "../src/reportkit";
// The homelab as the settings would give it.
useHomelab(() => ({ host: "home", wifi: "HomeNet_5GHz" }));

const failure = (call: () => unknown): string => {
  try {
    call();
    return "it did not fail";
  } catch (err) {
    return (err as Error).message;
  }
};

describe("keys", () => {
  test("names become what a terminal sends", () => {
    expect(["enter", "tab", "shift+tab", "up", "ctrl+c", "ctrl+d", "Ctrl+C", "ctrl+[", "f2", "f5", "delete", "alt+x", "ctrl+right", "x", "shift+a"].map((key) => keyCode(key))).toEqual(["\r", "\t", "\x1b[Z", "\x1b[A", "\x03", "\x04", "\x03", "\x1b", "\x1bOQ", "\x1b[15~", "\x1b[3~", "\x1bx", "\x1b[1;5C", "x", "A"]);
    expect(keyCode("esc", false)).toBe("\x1b");
    expect(keyCode("esc")).toBe("\x1b[27;1;27;1;0;1_\x1b[27;1;27;0;0;1_");
    expect(keyCode("ctrl+enter")).not.toBe(keyCode("enter"));
    expect(keyCode("+")).toBe("+");
    expect(keyNames("down down  enter")).toEqual(["down", "down", "enter"]);
    expect(keyNames(["ctrl+c", "up"])).toEqual(["ctrl+c", "up"]);
  });

  test("a key there is not says what keys look like", () => {
    expect(failure(() => keyCode("hyper+x"))).toContain('There is no key "hyper+x"');
    expect(failure(() => keyCode("entr"))).toContain("Keys look like");
  });
});

describe("command lines", () => {
  test("arguments are quoted the way Windows programs read them", () => {
    expect(["plain", "", "a b", 'say "hi"', "C:\\a b\\"].map(quoteArg)).toEqual(["plain", '""', '"a b"', '"say \\"hi\\""', '"C:\\a b\\\\"']);
  });

  test("a shell to type into keeps the user's history clean; a command runs and ends", () => {
    expect(commandLineFor({}).commandLine).toMatch(/-NoProfile -NoExit -Command .*HistorySaveStyle SaveNothing/);
    expect(commandLineFor({}).shown).toBe("PowerShell");
    expect(commandLineFor({ command: "python", shell: "cmd" })).toMatchObject({ commandLine: expect.stringMatching(/ \/d \/s \/c "python"$/), shown: "python" });
    expect(failure(() => commandLineFor({ shell: "fish" as any }))).toContain('no shell "fish"');
    expect(withWslEnv({ A: "1" }, ["A"])).toEqual({ A: "1", WSLENV: "A/u" });
  });

  test("a host cannot be an option to ssh", () => {
    expect(hostName(" home ")).toBe("home");
    expect(hostName("me@10.0.0.2")).toBe("me@10.0.0.2");
    for (const bad of ["-oProxyCommand=calc", "home; rm", "", "a b"]) expect(failure(() => hostName(bad))).toContain("is not a host");
  });
});

describe("the screen", () => {
  const make = (cols = 40, rows = 6, redactor = new Redactor()) => new Screen(cols, rows, redactor, () => {});
  const put = async (screen: Screen, text: string) => {
    screen.write(text);
    await screen.settled();
  };

  test("reads as a person sees it, and knows where the cursor is", async () => {
    const screen = make();
    await put(screen, "one\r\ntwo\r\x1b[31mT\x1b[0m\r\n\r\nprompt> ");
    expect(screen.screen()).toEqual(["one", "Two", "", "prompt> "]);
    expect(screen.cursor()).toEqual({ row: 4, col: 9 });
  });

  test("new is what changed since the last look, a redrawn line included", async () => {
    const screen = make();
    await put(screen, "start\r\n10%");
    const mark = screen.mark();
    expect(screen.since(mark).lines).toEqual([]);
    await put(screen, "\r50%");
    expect(screen.since(mark).lines).toEqual(["50%"]);
    await put(screen, `\r\n${Array.from({ length: 20 }, (_, n) => `line ${n}`).join("\r\n")}`);
    const since = screen.since(mark).lines;
    expect(since[0]).toBe("50%");
    expect(since.at(-1)).toBe("line 19");
    expect(since).toHaveLength(21);
    expect(screen.since(undefined).lines[0]).toBe("start");
  });

  test("a cleared screen, and more output than is kept, are told apart", async () => {
    const screen = make();
    await put(screen, "old one\r\nold two");
    const mark = screen.mark();
    await put(screen, "\x1b[2J\x1b[Hfresh");
    expect(screen.since(mark).lines).toEqual(["fresh"]);
    const later = screen.mark(mark);
    await put(screen, Array.from({ length: SCROLLBACK + 500 }, (_, n) => `\r\n${n}`).join(""));
    const since = screen.since(later);
    expect(since.missed).toBe(true);
    expect(since.lines.at(-1)).toBe(String(SCROLLBACK + 499));
  });

  test("a full-screen program is read whole, and what was printed before it is still there after", async () => {
    const screen = make();
    await put(screen, "$ edit\r\n");
    const mark = screen.mark();
    await put(screen, "\x1b[?1049h\x1b[2J\x1b[HMenu\r\n  one\r\n\x1b[7m> two\x1b[0m");
    expect(screen.fullScreen).toBe(true);
    expect(screen.since(mark)).toMatchObject({ lines: ["Menu", "  one", "> two"], whole: true });
    expect(screen.highlighted()).toEqual(['row 3 "> two"']);
    // Only the choice moves: the text is the same, the screen is not.
    const chosen = screen.mark(mark);
    await put(screen, "\r> two\x1b[2;1H\x1b[7m  one\x1b[0m");
    expect(screen.since(chosen).whole).toBe(true);
    const during = screen.mark(chosen);
    expect(screen.since(during).lines).toEqual([]);
    await put(screen, "\x1b[?1049lbye");
    expect(screen.since(during).lines).toEqual(["bye"]);
  });

  test("a secret is hidden, also where the edge of the screen breaks it, or its start has scrolled off", async () => {
    const redactor = new Redactor();
    redactor.add("hunter2-correct-horse");
    const screen = make(20, 4, redactor);
    await put(screen, "key: hunter2-correct-horse!");
    expect(screen.screen().join("")).toBe("key: [redacted]!");
    // Broken by the program itself, not by the terminal.
    await put(screen, "\r\n12345678901hunter2-c\r\norrect-horse end");
    expect(screen.screen().join("|")).not.toMatch(/hunter2|orrect-horse/);
    await put(screen, "\r\n\r\n\r\n");
    expect(screen.screen().join("|")).not.toContain("orrect");
    expect(screen.scrollback(100).lines.join("|")).not.toMatch(/hunter2|orrect-horse/);
  });

  test("the live view hides what looks like a secret also where the edge of the screen wraps it", async () => {
    // Made-up values in the shapes the app's live view must not show.
    const token = "Xk9mQ2vL7pRt4Wz8Yb3nXk9mQ2vL7pRt4Wz8Yb3nQ7r2T9w4Z0";
    const wide = make(60, 6);
    await put(wide, `curl -H "Authorization: Bearer ${token}" https://api.x/v1\r\n$ `);
    const shownWide = wide.screen(redact);
    expect(shownWide.join("\n")).not.toMatch(/Xk9m|b3nQ7r2|T9w4Z0/);
    expect(shownWide.join("")).toContain("https://api.x/v1");
    expect(shownWide.every((row) => row.length <= 60)).toBe(true);
    // Each row alone shows the end of the token: that was the fault.
    expect(redact(wide.screen().join("\n"))).toMatch(/T9w4Z0/);

    const key = "sk-proj-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789abcdefGHIJ";
    const narrow = make(50, 6);
    await put(narrow, `PS C:\\> $env:OPENAI_API_KEY = '${key}'\r\nPS C:\\> `);
    const shownNarrow = narrow.screen(redact).join("\n");
    expect(shownNarrow).not.toMatch(/AbCdEf|Yz0123|GHIJ/);
    expect(shownNarrow).toContain("OPENAI_API_KEY");
    // Its start scrolled off the top: the rest on the screen is still hidden.
    await put(narrow, "\r\n".repeat(5));
    const afterScroll = narrow.screen(redact);
    expect(afterScroll.join("\n")).not.toMatch(/Yz0123|GHIJ/);
    // Text without a secret is left as it was, row for row.
    const plain = make(20, 4);
    await put(plain, "a plain line that is longer than the screen");
    expect(plain.screen(redact)).toEqual(plain.screen());
  });

  test("many lines of a key are each hidden; very short values are left", () => {
    const redactor = new Redactor();
    redactor.add("-----BEGIN-----\nAAAABBBBCCCC\nDDDDEEEEFFFF\n");
    redactor.add("abc");
    expect(redactor.clean("x DDDDEEEEFFFF abc")).toBe("x [redacted] abc");
  });

  test("a long answer keeps its end", () => {
    const text = Array.from({ length: 100 }, (_, n) => `line ${n}`).join("\n");
    expect(cutStart(text, 100)).toMatch(/^\[\d+ characters before this left out.*\]\nline \d+\n[\s\S]*line 99$/);
    expect(cutStart("short", 100)).toBe("short");
    expect([nameFrom('"C:\\Program Files\\bun.exe" run dev --x'), nameFrom("python"), nameFrom("ssh home")]).toEqual(["bun-run-dev", "python", "ssh-home"]);
  });
});

describe("whether a host can be reached", () => {
  const wifi = (ssid: string) => `    Name : Wi-Fi\n    State                  : connected\n    SSID                   : ${ssid}\n    AP BSSID               : aa:bb\n`;
  const deps = (over: Partial<HostDeps> & { ssid?: string; ssh?: string; answer?: { code: number | null; err?: string }; tail?: object } = {}) => {
    const ran: string[][] = [];
    const made: HostDeps = {
      run: async (command) => {
        ran.push(command);
        if (command.includes("-G")) return { code: 0, out: "hostname server.lan\nport 2222\n", err: "" };
        if (command[0] === "netsh") return { code: 0, out: wifi(over.ssid ?? "HomeNet_5GHz"), err: "" };
        if (command[0] === "tailscale") return { code: 0, out: JSON.stringify(over.tail ?? { BackendState: "Stopped" }), err: "" };
        return { code: over.answer?.code ?? 0, out: "", err: over.answer?.err ?? "" };
      },
      resolve: async () => ["10.0.0.5"], connect: async () => "open", ssh: "ssh", tailscale: "tailscale", configHosts: () => ["home", "shop"], ...over,
    };
    return { made, ran };
  };

  test("reachable: on the port of its settings, without asking anything", async () => {
    const asked: number[] = [];
    const { made, ran } = deps({ connect: async (_address, port) => (asked.push(port), "open") });
    const answer = await checkHost("home", made);
    expect(answer.reachable).toBe(true);
    expect(answer.text).toContain("home can be reached");
    expect(asked).toEqual([2222]);
    expect(ran.find((command) => command.includes("BatchMode=yes"))).toEqual(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "home", "true"]);
  });

  test("the homelab from another network: the rule, the network and Tailscale are in the answer", async () => {
    const { made, ran } = deps({ ssid: "Cafe", resolve: async () => [] });
    const { reachable, text } = await checkHost("home", made);
    expect(reachable).toBe(false);
    expect(text).toContain("server.lan is not known on this network");
    expect(text).toContain('on the Wi-Fi network "Cafe"');
    expect(text).toContain("Tailscale is switched off");
    expect(text).toMatch(/only on the Wi-Fi network "HomeNet_5GHz"[\s\S]*Do not switch networks yourself/);
    expect(text).toContain("Likely the cause");
    // Nothing was tried over a name that leads nowhere, and nothing was changed.
    expect(ran.every((command) => !command.includes("connect") && !command.includes("up") && !command.includes("true"))).toBe(true);
  });

  test("on the right network the server is the likely cause; another host gets no such rule", async () => {
    expect((await checkHost("home", deps({ connect: async () => "no answer" }).made)).text).toContain("the network is right: the server itself may be off");
    const shop = (await checkHost("shop", deps({ connect: async () => "refused" }).made)).text;
    expect(shop).toContain("nothing listens on port 2222");
    expect(shop).not.toContain("The user's rule");
  });

  test("ssh's own refusals are explained", async () => {
    const denied = await checkHost("shop", deps({ answer: { code: 255, err: "me@shop: Permission denied (publickey,password).\n" } }).made);
    expect(denied.reachable).toBe(false);
    expect(denied.text).toContain("does not take this computer's key");
    expect(sshProblem("Host key verification failed.")).toContain("not known here yet");
    expect(sshProblem("@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\nHost key verification failed.")).toContain("not the one known from before");
  });

  test("the network's answers are read", () => {
    expect(ssidFrom({ code: 0, out: wifi("My Net"), err: "" })).toBe("My Net");
    expect(ssidFrom({ code: 0, out: "    State : disconnected\n", err: "" })).toBeNull();
    expect(ssidFrom({ code: 1, out: "Network shell commands need location permission to access WLAN information.", err: "" })).toBeUndefined();
    const status = { BackendState: "Running", Peer: { k: { HostName: "server", DNSName: "server.tail1.ts.net.", Online: false, TailscaleIPs: ["100.1.2.3"] } } };
    expect(tailnetFrom({ code: 0, out: JSON.stringify(status), err: "" }, "server")).toEqual({ text: "Tailscale is on, and server is offline there (100.1.2.3)", up: true });
    expect(tailnetFrom({ code: 1, out: "", err: "" }, "x").up).toBe(false);
    expect(namesIn("Host a b\n  HostName x\nHost *.lan !c\nHost=d\n")).toEqual(["a", "b", "d"]);
  });
});

test("every tool says how much it can change, and only looking is marked as looking", () => {
  const risks = Object.fromEntries(area.tools.map((tool) => [tool.name, tool.risk]));
  expect(risks).toEqual({ term_open: "act", term_send: "act", term_read: "observe", term_wait: "observe", term_list: "observe", term_resize: "act", term_close: "act", proc_start: "act", proc_logs: "observe", proc_stop: "act", proc_list: "observe", host_check: "observe" });
});
