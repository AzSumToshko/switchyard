// The release workflow and the script that publishes a release: the Rust they build with is
// fixed, only a commit on prod is released, nothing is restored from a cache or fetched unpinned
// to build it, the signing keys reach one job alone, which runs nothing but the signing tools on
// files checked against the build's SHA-256 values, a build run again hands its own files on, and
// the update's notes end at a whole sentence. The files are read as text; nothing is run but the
// notes' own script.
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

test("the workflows build with the Rust named in app/rust-toolchain.toml", () => {
  const pinned = /channel = "(\d+\.\d+\.\d+)"/.exec(read("app/rust-toolchain.toml"))?.[1];
  expect(pinned).toBeString();
  for (const workflow of [".github/workflows/ci.yml", ".github/workflows/release.yml"]) {
    const named = [...read(workflow).matchAll(/toolchain: (\S+)/g)].map((match) => match[1]);
    expect(named.length, workflow).toBeGreaterThan(0);
    for (const name of named) expect(name, workflow).toBe(pinned);
  }
});

test("only a tagged commit on prod is released, and each attempt's build is handed on under its own key", () => {
  const release = read(".github/workflows/release.yml");
  const test = release.slice(release.indexOf("  test:"), release.indexOf("  build:"));
  expect(test).toContain("fetch-depth: 0");
  expect(test).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/prod');
  expect(release).toContain("key: release-${{ github.run_id }}-${{ github.run_attempt }}");
  expect(release).toContain("restore-keys: release-${{ github.run_id }}-");
});

/** The text of one job of release.yml, from its name to the next job's. */
const job = (release: string, name: string): string => {
  const from = release.indexOf(`\n  ${name}:\n`);
  expect(from, name).toBeGreaterThan(0);
  const next = release.slice(from + 1).search(/\n  [a-z-]+:\n/);
  return next < 0 ? release.slice(from) : release.slice(from, from + 1 + next);
};

test("a release builds from the lock files alone: no cache is restored and nothing is fetched unpinned", () => {
  const release = read(".github/workflows/release.yml");
  // No cache of compiled crates, of Gradle or its downloads, and no prebuilt tool that falls back to whatever is newest.
  expect(release).not.toContain("Swatinem/rust-cache");
  expect(release).not.toContain("gradle/actions/setup-gradle");
  expect(release).not.toContain("taiki-e/install-action");
  expect(release).not.toContain("cargo-binstall");
  expect(release).not.toMatch(/uses: actions\/cache@/);
  // Bun's own download each time.
  const bun = [...release.matchAll(/uses: oven-sh\/setup-bun@[0-9a-f]{40}[^\n]*\n((?: {8}[^\n]*\n)*)/g)];
  expect(bun.length).toBeGreaterThan(0);
  for (const [, inputs] of bun) expect(inputs).toContain("no-cache: true");
  // The only caches read are this run's own hand-offs, each checked against the SHA-256 values of the job that made them.
  const restored = [...release.matchAll(/actions\/cache\/restore@[0-9a-f]{40}[^\n]*\n(?: {8}[^\n]*\n)*? {10}key: ([^\n]+)/g)].map((match) => match[1]);
  expect(restored).toEqual(["build-${{ github.run_id }}-${{ github.run_attempt }}", "release-${{ github.run_id }}-${{ github.run_attempt }}"]);
  expect(release.match(/actions\/cache\/restore@/g)?.length).toBe(2);
  // tauri-cli compiled from crates.io with its lock file, at the version used locally.
  expect(release).toContain("cargo install --locked tauri-cli --version 2.13.0");
  // Gradle checked against its published SHA-256, and every dependency against the verification file.
  expect(release).toMatch(/gradle-8\.14-bin\.zip[\s\S]*Get-FileHash[\s\S]*"[0-9a-f]{64}"/);
  const verification = read("mobile/gradle/verification-metadata.xml");
  expect(verification).toContain("<verify-metadata>true</verify-metadata>");
  expect(verification).toContain("com.android.tools.build");
  expect(verification.match(/<sha256 value="[0-9a-f]{64}"/g)?.length).toBeGreaterThan(100);
});

test("the signing keys reach only the sign job, in the release environment, which signs files it has checked", () => {
  const release = read(".github/workflows/release.yml");
  const [test, build, sign, publish] = ["test", "build", "sign", "publish"].map((name) => job(release, name));
  expect(sign).toContain("    environment: release\n");
  // The keys are named in the sign job alone; publish has only its own token.
  for (const other of [test!, build!]) expect(other).not.toMatch(/secrets\./);
  expect(publish!.match(/secrets\.[A-Z_]+/g) ?? []).toEqual(["secrets.GITHUB_TOKEN"]);
  for (const secret of ["ANDROID_KEYSTORE", "ANDROID_KEYSTORE_PASSWORD", "WINDOWS_CERTIFICATE", "WINDOWS_CERTIFICATE_PASSWORD", "TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]) expect(sign).toContain(`secrets.${secret} }}`);
  // Nothing is installed, compiled or fetched as a package there: the signing tools, and the Tauri command line the build job made.
  expect(sign).not.toMatch(/bun install|cargo install|cargo build|cargo tauri|gradle|npm |setup-java|setup-bun/);
  expect(sign).toContain('handoff\\cargo-tauri.exe") bundle --ci');
  expect(sign).toContain("apksigner");
  // The sign job checks the build job's files, and publish the sign job's, before using them.
  expect(build).toMatch(/hashes: \$\{\{ steps\.hashes\.outputs\.hashes \}\}/);
  expect(sign).toMatch(/EXPECTED: \$\{\{ needs\.build\.outputs\.hashes \}\}[\s\S]*sha256sum -c --strict/);
  expect(sign!.indexOf("needs.build.outputs.hashes")).toBeLessThan(sign!.indexOf("Sign the Android app"));
  expect(publish).toMatch(/needs: sign\n/);
  expect(publish).toMatch(/EXPECTED: \$\{\{ needs\.sign\.outputs\.hashes \}\}[\s\S]*sha256sum -c --strict/);
  expect(publish!.indexOf("needs.sign.outputs.hashes")).toBeLessThan(publish!.indexOf("gh release"));
  // A new password on the update key goes to the same environment, not to the repository's own secrets.
  const protect = read("tools/protect-update-key.ts");
  expect(protect).toContain('const RELEASE_ENVIRONMENT = "release";');
  expect(protect).toContain('"--env", RELEASE_ENVIRONMENT]');
});

test("a release is marked as the latest only when it is the highest version", () => {
  const release = read(".github/workflows/release.yml");
  expect(release).not.toMatch(/--latest(\s|$)/);
  expect(release.match(/"--latest=\$latest"/g)?.length).toBe(2);
  expect(release).toMatch(/sort -V \| tail -n 1\)\n\s+if \[ "\$highest" = "\$GITHUB_REF_NAME" \]; then latest=true; else latest=false; fi/);
});

const python = Bun.which("python") ?? Bun.which("python3");
const notesOf = (markdown: string): string => {
  const file = join(mkdtempSync(join(tmpdir(), "switchyard-notes-")), "notes.md");
  writeFileSync(file, markdown);
  return Bun.spawnSync([python!, join(root, "tools", "lib", "update-notes.py"), "--text", file], { stdout: "pipe" }).stdout.toString().trim();
};

test.skipIf(!python)("the update's notes are the first paragraph, cut after a whole sentence", () => {
  expect(read(".github/workflows/release.yml")).toContain("python tools/lib/update-notes.py release/latest.json notes.md");
  expect(notesOf("Short and **clear**.\nSecond line.\n\n### Fixed\n- a thing\n")).toBe("Short and clear. Second line.");
  const long = `${"This sentence is about forty characters. ".repeat(20)}`;
  const cut = notesOf(long);
  expect(cut.length).toBeLessThanOrEqual(600);
  expect(cut.endsWith("characters.")).toBe(true);
  // One long sentence is cut after a whole word, with an ellipsis.
  const words = notesOf(`${"word ".repeat(200)}end.`);
  expect(words.length).toBeLessThanOrEqual(600);
  expect(words).toMatch(/word…$/);
  // No opening paragraph: the list's items, each ended as a sentence.
  expect(notesOf("### Fixed\n- one thing\n- another thing.\n")).toBe("Fixed. one thing. another thing.");
});
