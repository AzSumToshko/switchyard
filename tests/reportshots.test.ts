// The screenshots Switchyard takes for a report by itself (src/reportshots.ts): which address it
// picks, in which order, that a dev server it starts is stopped again, and that it says plainly
// why when there was nothing to photograph. The real browser is tried only where Edge or Chrome
// is installed.
import "./home";
import { afterAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoShots, devCommand, staticPage, toolboxCamera, type Camera } from "../src/reportshots";
import { BrowserService } from "../src/toolbox/browser";
import { findBrowser } from "../src/toolbox/cdp";
import { ServeService } from "../src/toolbox/serve";

setDefaultTimeout(60_000);
const browserTest = findBrowser() ? test : test.skip;
const serve = new ServeService();
const browser = new BrowserService({ attach: () => undefined });
afterAll(() => {
  serve.shutdown();
  browser.shutdown();
});

/** A camera that records what it was pointed at and leaves two small files. */
function fakeCamera(seen: string[]): Camera {
  return {
    async shoot(url, key) {
      seen.push(url);
      const dir = mkdtempSync(join(tmpdir(), `shots-${key}-`));
      const desktop = join(dir, "desktop.png");
      const phone = join(dir, "phone.png");
      writeFileSync(desktop, "png");
      writeFileSync(phone, "png");
      return [{ file: desktop, caption: "Desktop, 1280 px wide" }, { file: phone, caption: "Phone, 390 px wide" }];
    },
  };
}

const project = (files: Record<string, string>) => {
  const dir = mkdtempSync(join(tmpdir(), "shots-project-"));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
};

const out = () => mkdtempSync(join(tmpdir(), "shots-out-"));

describe("automatic screenshots", () => {
  test("a deployed site comes first", async () => {
    const seen: string[] = [];
    const cwd = project({ "index.html": "<h1>hi</h1>" });
    const result = await autoShots({ id: "t1", links: [{ url: "https://hangout.vercel.app", label: "hangout.vercel.app", kind: "live", from: "deploy" }], cwd, files: [] }, out(), { camera: fakeCamera(seen) });
    expect(seen).toEqual(["https://hangout.vercel.app"]);
    expect(result.images.map((image) => image.file)).toEqual(["auto-desktop.png", "auto-phone.png"]);
    expect(result.images[0]?.caption).toBe("The deployed site: Desktop, 1280 px wide");
    expect(result.note).toContain("https://hangout.vercel.app");
  });

  test("with no link, the project's dev server is started for it and stopped again", async () => {
    const cwd = project({
      "package.json": JSON.stringify({ name: "x", scripts: { dev: "bun server.ts" } }),
      "server.ts": "Bun.serve({ port: Number(process.env.PORT), fetch: () => new Response('<h1>dev</h1>', { headers: { 'content-type': 'text/html' } }) });",
    });
    expect(devCommand(cwd).command).toBe("npm run dev");
    const seen: string[] = [];
    let during = 0;
    const camera: Camera = {
      async shoot(url, key) {
        during = serve.list().filter((entry) => entry.state === "running").length;
        // It really answers while the picture is taken.
        expect(await (await fetch(url)).text()).toContain("dev");
        return fakeCamera(seen).shoot(url, key);
      },
    };
    // Not in a registered project and not a task allowed to act: the project's own script is not run.
    const refused = await autoShots({ id: "t2", links: [], cwd, files: ["src/app.tsx"] }, out(), { camera, serve });
    expect(seen).toHaveLength(0);
    expect(refused.images).toHaveLength(0);
    expect(serve.list()).toHaveLength(0);
    const result = await autoShots({ id: "t2", links: [], cwd, files: ["src/app.tsx"], mayStartServer: true }, out(), { camera, serve });
    expect(seen[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
    expect(during).toBe(1);
    expect(result.images).toHaveLength(2);
    // Nothing it started is left running.
    expect(serve.list().filter((entry) => entry.state === "running" || entry.state === "starting")).toHaveLength(0);
  });

  test("a static page is opened from disk when there is no server", async () => {
    const cwd = project({ "index.html": "<h1>static</h1>" });
    expect(staticPage(cwd, [])).toMatch(/^file:\/\/.*index\.html$/);
    const seen: string[] = [];
    const result = await autoShots({ id: "t3", links: [{ url: "http://localhost:59999", label: "This computer", kind: "preview", from: "message" }], cwd, files: ["index.html"] }, out(), { camera: fakeCamera(seen) });
    expect(seen).toEqual([staticPage(cwd, [])!]);
    expect(result.images).toHaveLength(2);
  });

  test("when nothing can be photographed it says why", async () => {
    const cwd = project({ "src/app.tsx": "export {}" });
    const result = await autoShots({ id: "t4", links: [], cwd, files: ["src/app.tsx"] }, out(), { camera: fakeCamera([]) });
    expect(result.images).toHaveLength(0);
    expect(result.note).toMatch(/^No screenshot could be taken: .*package\.json/);
    const failing: Camera = { shoot: async () => { throw new Error("the page did not load"); } };
    const broken = await autoShots({ id: "t5", links: [{ url: "https://x.vercel.app", label: "x", kind: "live", from: "deploy" }], cwd, files: [] }, out(), { camera: failing });
    expect(broken.note).toContain("the page did not load");
  });

  test("it gives up after its time limit", async () => {
    const slow: Camera = { shoot: () => new Promise(() => {}) };
    const result = await autoShots({ id: "t6", links: [{ url: "https://x.vercel.app", label: "x", kind: "live", from: "deploy" }], cwd: tmpdir(), files: [] }, out(), { camera: slow }, 300);
    expect(result.images).toHaveLength(0);
    expect(result.note).toMatch(/took longer than/);
  });

  browserTest("the toolbox's browser photographs a page at desktop and phone width", async () => {
    const cwd = project({ "index.html": "<!doctype html><title>t</title><h1 style='color:teal'>Hello</h1>" });
    const folder = out();
    const result = await autoShots({ id: "t7", links: [], cwd, files: ["index.html"] }, folder, { camera: toolboxCamera(browser) });
    expect(result.images.map((image) => image.file)).toEqual(["auto-desktop.png", "auto-phone.png"]);
    expect(existsSync(join(folder, "auto-phone.png"))).toBe(true);
  });
});
