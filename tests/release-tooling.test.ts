// The release workflow and the script that publishes a release: the Rust they build with is
// fixed, only a commit on prod is released, nothing is restored from a cache or fetched unpinned
// to build it, the Tauri command line the keys are used with is compiled in a job of its own, the
// signing keys reach one job alone, which runs nothing but the signing tools on files checked
// against the SHA-256 values of the jobs that made them, files go from job to job only as this
// run's artifacts, the signatures are checked against the project's certificate, a release is the
// latest only when no published one is higher, a release is published only from a draft of the run's
// own holding exactly its files, and the update's notes end at a whole sentence.
// The workflow is read as text; the scripts it runs are run here on made-up files.
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

test("only a tagged commit on prod is released", () => {
  const release = read(".github/workflows/release.yml");
  const test = release.slice(release.indexOf("  test:"), release.indexOf("  build:"));
  expect(test).toContain("fetch-depth: 0");
  expect(test).toContain('git merge-base --is-ancestor "$GITHUB_SHA" origin/prod');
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
  // No cache at all: an entry missing from the tag's own scope is looked up in the default branch's.
  expect(release).not.toMatch(/actions\/cache/);
  // tauri-cli compiled from crates.io with its lock file, at the version used locally, and only once.
  expect(release.match(/cargo install/g)?.length).toBe(1);
  expect(release).toContain("cargo install --locked tauri-cli@2.13.0 --root");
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
  // The release environment for a tag, named plainly; the dry run's sign job has none, and so no key.
  expect(sign).toContain("    if: github.event_name == 'push'\n");
  expect(sign).toContain("    environment: release\n");
  const dry = job(release, "sign-dry-run");
  expect(dry).toContain("    if: github.event_name == 'workflow_dispatch'\n");
  expect(dry).not.toContain("environment");
  expect(dry).not.toMatch(/secrets\./);
  // The keys are named in the sign job alone; publish has only its own token.
  for (const other of [test!, build!]) expect(other).not.toMatch(/secrets\./);
  expect(publish!.match(/secrets\.[A-Z_]+/g) ?? []).toEqual(["secrets.GITHUB_TOKEN"]);
  for (const secret of ["ANDROID_KEYSTORE", "ANDROID_KEYSTORE_PASSWORD", "WINDOWS_CERTIFICATE", "WINDOWS_CERTIFICATE_PASSWORD", "TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"]) expect(sign).toContain(`secrets.${secret} }}`);
  // Nothing is installed, compiled or fetched as a package there: the signing tools, and the Tauri command line the tauri-cli job made.
  expect(sign).not.toMatch(/bun install|cargo install|cargo build|cargo tauri|gradle|npm |setup-java|setup-bun/);
  expect(sign).toContain('"tauri-cli\\cargo-tauri.exe") bundle --ci');
  expect(sign).toContain("apksigner");
  // apksigner is the runner's own, never one from a build directory.
  expect(sign).toContain('Join-Path $env:ANDROID_HOME "build-tools"');
  // The sign job checks the build job's files, and publish the sign job's, before using them.
  expect(build).toMatch(/hashes: \$\{\{ steps\.hashes\.outputs\.hashes \}\}/);
  expect(sign).toMatch(/EXPECTED: \$\{\{ needs\.build\.outputs\.hashes \}\}[\s\S]*sha256sum -c --strict/);
  expect(sign!.indexOf("needs.build.outputs.hashes")).toBeLessThan(sign!.indexOf("Sign the Android app"));
  expect(publish).toMatch(/needs: sign\n/);
  expect(publish).toMatch(/SIGNED_HASHES: \$\{\{ needs\.sign\.outputs\.hashes \}\}[\s\S]*EXPECTED: \$\{\{ env\.SIGNED_HASHES \}\}[\s\S]*sha256sum -c --strict/);
  expect(publish!.indexOf("needs.sign.outputs.hashes")).toBeLessThan(publish!.indexOf("gh release"));
  // A new password on the update key goes to the same environment, not to the repository's own secrets.
  const protect = read("tools/protect-update-key.ts");
  expect(protect).toContain('const RELEASE_ENVIRONMENT = "release";');
  expect(protect).toContain('"--env", RELEASE_ENVIRONMENT]');
});

type Step = { name?: string; id?: string; if?: string; uses?: string; run?: string; shell?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Job = { needs?: string | string[]; if?: string; permissions?: unknown; environment?: string; env?: Record<string, string>; outputs?: Record<string, string>; steps: Step[] };
/** A step's value with the job's own variables put in (${{ env.X }}), as GitHub reads it. */
const withJobEnv = (job: Job, value: unknown) => String(value).replace(/^\$\{\{ env\.([A-Z_]+) \}\}$/, (_, name: string) => job.env?.[name] ?? "");
const workflow = () => Bun.YAML.parse(read(".github/workflows/release.yml")) as { on: Record<string, unknown>; jobs: Record<string, Job> };
const needsOf = (job: Job) => [job.needs ?? []].flat();
/** Where in a job's steps the first step that names a secret is. */
const firstSecret = (job: Job) => job.steps.findIndex((step) => JSON.stringify(step).includes("secrets."));

test("the Tauri command line the keys are used with is compiled in a job of its own, and checked by the sign job", () => {
  const { jobs } = workflow();
  const cli = jobs["tauri-cli"]!;
  // Nothing of this repository and nothing of the build: no checkout, no package manager, no secret, no token.
  expect(needsOf(cli)).toEqual([]);
  expect(cli.permissions).toEqual({});
  expect(cli.steps.map((step) => step.uses?.split("@")[0]).filter(Boolean)).toEqual(["dtolnay/rust-toolchain", "actions/upload-artifact"]);
  const text = JSON.stringify(cli);
  expect(text).not.toMatch(/secrets\.|actions\/checkout|bun |gradle|setup-java|working-directory/);
  const compile = cli.steps.find((step) => step.run?.includes("cargo install"))!;
  expect(compile.run).toContain("cargo install --locked tauri-cli@2.13.0 --root");
  expect(compile.run).toContain('Get-FileHash (Join-Path $env:RUNNER_TEMP "tauri-cli\\bin\\cargo-tauri.exe") -Algorithm SHA256');
  // What is hashed is what is uploaded, alone.
  expect(cli.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"))!.with?.path).toBe("${{ runner.temp }}/tauri-cli/bin/cargo-tauri.exe");
  expect(cli.outputs?.sha256).toBe(`\${{ steps.${compile.id}.outputs.sha256 }}`);
  // The build job only borrows it, and hands no copy on.
  const build = jobs.build!;
  expect(needsOf(build)).toContain("tauri-cli");
  expect(JSON.stringify(build)).not.toContain("cargo install");
  const handoff = build.steps.find((step) => step.name === "Collect what the sign job needs")!;
  expect(handoff.run).not.toContain("cargo-tauri");
  // The sign job takes the tauri-cli job's own file and checks it against that job's own value, before any key.
  const sign = jobs.sign!;
  expect(needsOf(sign).sort()).toEqual(["build", "tauri-cli"]);
  const download = sign.steps.findIndex((step) => step.uses?.startsWith("actions/download-artifact@") && step.with?.name === "${{ needs.tauri-cli.outputs.artifact }}");
  expect(download).toBeGreaterThanOrEqual(0);
  expect(sign.steps[download]!.with?.path).toBe("${{ runner.temp }}/tauri-cli");
  const check = sign.steps.findIndex((step) => step.env?.EXPECTED === "${{ needs.tauri-cli.outputs.sha256 }}");
  expect(check).toBeGreaterThan(download);
  expect(sign.steps[check]!.run).toContain("[[ \"$EXPECTED\" =~ ^[0-9a-f]{64}$ ]]");
  expect(sign.steps[check]!.run).toContain("sha256sum -c --strict");
  const buildCheck = sign.steps.findIndex((step) => step.env?.EXPECTED === "${{ needs.build.outputs.hashes }}");
  expect(buildCheck).toBeGreaterThanOrEqual(0);
  expect(firstSecret(sign)).toBeGreaterThan(Math.max(check, buildCheck));
  const bundle = sign.steps.find((step) => step.run?.includes("bundle --ci"))!;
  expect(bundle.run).toContain('& (Join-Path $env:RUNNER_TEMP "tauri-cli\\cargo-tauri.exe") bundle --ci');
});

test("a dry run goes through the same jobs with throwaway keys, and uses no secret and publishes nothing", () => {
  const { on, jobs } = workflow();
  expect(Object.keys(on).sort()).toEqual(["push", "workflow_dispatch"]);
  const tag = "github.event_name == 'push'";
  const dry = "github.event_name == 'workflow_dispatch'";
  // The check only a tag can pass is left out of a dry run; the tests are not, nor is the version
  // check, which takes package.json's version for the tag (round 11).
  const test = jobs.test!;
  expect(test.steps.find((step) => step.name === "The tagged commit must be on prod")!.if).toBe(tag);
  expect(test.steps.find((step) => step.name === "The tag must match the version in the source")!.if).toBeUndefined();
  expect(test.steps.some((step) => step.run === "bun run test" && !step.if)).toBe(true);
  // No job that runs in a dry run names a secret except in a step only a tag runs, or may write.
  for (const [name, job] of Object.entries(jobs)) {
    if (job.if === tag) continue;
    for (const step of job.steps) if (JSON.stringify(step).includes("secrets.")) expect(step.if, `${name}: ${step.name}`).toBe(tag);
    expect(JSON.stringify(job.permissions ?? {}), name).not.toContain("write");
  }
  const publish = jobs.publish!;
  expect(publish.if).toBe(tag);
  // Round 10: the dry run publishes in a job of its own with the publish job's very steps, after
  // sign-dry-run, and reads only: it checks the signed files and writes latest.json, SHA256SUMS and
  // the provenance's list, while the steps that attest, write a release or use a secret are a tag's.
  const publishDry = jobs["publish-dry-run"]!;
  expect(publishDry.if).toBe(dry);
  expect(needsOf(publishDry)).toEqual(["sign-dry-run"]);
  expect(publishDry.permissions).toEqual({ contents: "read" });
  expect(publishDry.environment).toBeUndefined();
  expect(publishDry.steps).toEqual(publish.steps);
  expect(read(".github/workflows/release.yml")).toContain("    steps: *publish-steps\n");
  expect(publishDry.env).toEqual(Object.fromEntries(Object.entries(publish.env!).map(([name, value]) => [name, value.replace("needs.sign.", "needs.sign-dry-run.")])));
  expect(Object.keys(publish.env!).sort()).toEqual(["SIGNED_ARTIFACT", "SIGNED_DAEMON", "SIGNED_HASHES"]);
  const runsDry = publishDry.steps.filter((step) => step.if !== tag);
  for (const step of runsDry) {
    expect(JSON.stringify(step), step.name).not.toMatch(/secrets\.|gh release|gh api|attest|upload-artifact|git push/);
  }
  expect(runsDry.map((step) => step.name ?? step.uses?.split("@")[0])).toEqual(["actions/checkout", "actions/download-artifact", "The files are the ones the sign job signed", "Write latest.json", "Write SHA256SUMS", "The release holds its files and no others", "What the provenance is for"]);
  expect(publish.steps.filter((step) => step.if === tag).map((step) => step.name ?? step.uses?.split("@")[0])).toEqual(["actions/attest-build-provenance", "Make the release"]);
  // The dry run signs in a job of its own with the sign job's very steps, permissions, outputs and
  // variables (YAML aliases), and no environment.
  expect(jobs.sign!.if).toBe(tag);
  const signDry = jobs["sign-dry-run"]!;
  expect(signDry.if).toBe(dry);
  expect(signDry.environment).toBeUndefined();
  expect(needsOf(signDry).sort()).toEqual(needsOf(jobs.sign!).sort());
  for (const key of ["steps", "permissions", "outputs", "env"] as const) expect(signDry[key], key).toEqual(jobs.sign![key]);
  expect(read(".github/workflows/release.yml")).toContain("    steps: *sign-steps\n");
  // Tag pushes share one queue and none is cancelled, so two releases never decide "latest" side by
  // side; a dry run, even one started on a tag, has a queue of its own per ref.
  const { concurrency } = Bun.YAML.parse(read(".github/workflows/release.yml")) as { concurrency: unknown };
  expect(concurrency).toEqual({ group: "${{ github.event_name == 'push' && 'release-push' || format('release-dry-run-{0}', github.ref) }}", "cancel-in-progress": false });
  // The sign job's dry-run steps: a throwaway Android key, certificate and update key, and the same bundle step.
  const sign = jobs.sign!;
  const dryRun = sign.steps.filter((step) => step.if === dry);
  expect(dryRun.map((step) => step.name)).toEqual(["Sign the Android app with a throwaway key (dry run)", "A throwaway code-signing certificate (dry run)", "Make and sign the installer with the throwaway keys (dry run)"]);
  for (const step of dryRun) expect(JSON.stringify(step)).not.toContain("secrets.");
  expect(dryRun[1]!.run).toContain("New-SelfSignedCertificate -Type CodeSigningCert");
  expect(dryRun[2]!.run).toContain("signer generate --ci");
  expect(dryRun[2]!.run).toContain("bundle --ci --config $config");
  // The signature check, and removing the certificate, run in both, each with the certificate it signed with.
  for (const name of ["Remove the code-signing certificate", "Collect what is released"]) {
    const step = sign.steps.find((one) => one.name === name)!;
    expect(step.if ?? "", name).not.toBe(tag);
    expect(step.env?.CODE_SIGNING_THUMBPRINT, name).toBe("${{ steps.throwaway.outputs.thumbprint || env.CODE_SIGNING_THUMBPRINT }}");
  }
});

test("a release lists its files' SHA-256 values, records their provenance, and never changes one already published", () => {
  const { jobs } = workflow();
  const publish = jobs.publish!;
  // Only what writing the release and recording provenance need.
  expect(publish.permissions).toEqual({ contents: "write", "id-token": "write", attestations: "write" });
  const names = publish.steps.map((step) => step.name ?? step.uses?.split("@")[0]);
  const at = (name: string) => names.indexOf(name);
  expect(at("Write SHA256SUMS")).toBeGreaterThan(at("Write latest.json"));
  expect(at("actions/attest-build-provenance")).toBeGreaterThan(at("What the provenance is for"));
  expect(at("Make the release")).toBeGreaterThan(at("actions/attest-build-provenance"));
  const attest = publish.steps.find((step) => step.uses?.startsWith("actions/attest-build-provenance@"))!;
  expect(attest.uses).toMatch(/^actions\/attest-build-provenance@[0-9a-f]{40}$/);
  expect(attest.with).toEqual({ "subject-checksums": "${{ runner.temp }}/provenance.txt" });
  const subjects = publish.steps.find((step) => step.name === "What the provenance is for")!;
  expect(withJobEnv(publish, subjects.env?.DAEMON)).toBe("${{ needs.sign.outputs.daemon }}");
  expect(subjects.run).toContain("sha256sum -b -- *-setup.exe Switchyard.apk");
  expect(jobs.sign!.outputs?.daemon).toBe("${{ steps.hashes.outputs.daemon }}");
  // The daemon's SHA-256 is that of the one the installer carries, which the signature check read.
  expect(jobs.sign!.steps.find((step) => step.id === "hashes")!.run).toContain('sha256sum -b < "$RUNNER_TEMP/installer-contents/switchyardd.exe"');
  expect(jobs.sign!.steps.find((step) => step.name === "Collect what is released")!.run).toContain('Join-Path $env:RUNNER_TEMP "installer-contents"');
  // Every file of the release is in SHA256SUMS, the notices included.
  const sums = publish.steps.find((step) => step.name === "Write SHA256SUMS")!.run!;
  expect(sums.indexOf("cp THIRD-PARTY-NOTICES.txt release/")).toBeLessThan(sums.indexOf("sha256sum"));
  // Round 13: a release of the tag that is there before this run makes one, a draft or published,
  // stops the run before anything is uploaded; nothing replaces files of the same name in a draft
  // of someone else's, and the title is set by the run.
  const make = publish.steps.find((step) => step.name === "Make the release")!.run!;
  expect(make).toContain("is already published, and a published release cannot be changed");
  expect(make).toContain("this run did not make it. Nothing was uploaded");
  expect(make).not.toContain("--clobber");
  expect(make).not.toContain("gh release edit");
  expect(make.indexOf("exit 1")).toBeLessThan(make.indexOf("gh release create"));
  expect(make).toContain('--draft --verify-tag --title "Switchyard $GITHUB_REF_NAME"');
  // SHA256SUMS is uploaded last; the draft's files are compared with the release's before it is published by its id.
  expect(make.indexOf("gh release upload \"$GITHUB_REF_NAME\" release/SHA256SUMS")).toBeGreaterThan(make.indexOf("gh release create"));
  expect(make.indexOf('diff "$RUNNER_TEMP/local.txt" "$RUNNER_TEMP/uploaded.txt"')).toBeGreaterThan(make.indexOf("release/SHA256SUMS"));
  expect(make.indexOf("--method PATCH")).toBeGreaterThan(make.indexOf('diff "$RUNNER_TEMP/local.txt"'));
  // And once more after it, for a file that came in as it was published (14th review).
  expect(make.indexOf('diff "$RUNNER_TEMP/local.txt" "$RUNNER_TEMP/published.txt"')).toBeGreaterThan(make.indexOf("--method PATCH"));
  expect(make).toContain('-f "name=Switchyard $GITHUB_REF_NAME" -F draft=false');
  // The updater takes an update only when its signature names the version latest.json offers.
  expect(JSON.parse(read("app/tauri.conf.json")).plugins.updater.requireSignedVersion).toBe(true);
});

// A SHA-256 taken before the last change to a file would list a file that is not the one released.
test("nothing changes a release's files after their SHA-256 values are taken", () => {
  const { jobs } = workflow();
  const publish = jobs.publish!;
  const sums = publish.steps.findIndex((step) => step.name === "Write SHA256SUMS");
  const latest = publish.steps.findIndex((step) => step.name === "Write latest.json");
  expect(latest).toBeGreaterThanOrEqual(0);
  expect(sums).toBeGreaterThan(latest);
  // The update's notes go into latest.json in the step that writes it, before SHA256SUMS.
  expect(publish.steps[latest]!.run).toContain("python tools/lib/update-notes.py release/latest.json notes.md");
  expect(publish.steps.filter((step) => step.run?.includes("update-notes.py")).length).toBe(1);
  // After SHA256SUMS, release/ is only read: hashed into a file elsewhere, or uploaded.
  const reads = [
    /^\(cd release && sha256sum -b -- [^)]+\) > "\$RUNNER_TEMP\/[a-z.]+"$/,
    // Listing it, checking it against SHA256SUMS, and uploading it (round 13).
    /^\(cd release && ls -1A\) \| LC_ALL=C sort > "\$RUNNER_TEMP\/[a-z.]+"$/,
    /^\(cd release && sha256sum -c --strict --quiet SHA256SUMS\)$/,
    /^printf '%s\\n' "\$setup" "\$setup\.sig" Switchyard\.apk latest\.json THIRD-PARTY-NOTICES\.txt SHA256SUMS \| LC_ALL=C sort > "\$RUNNER_TEMP\/wanted\.txt"$/,
    /^sed -E '[^']*' release\/SHA256SUMS \| LC_ALL=C sort > "\$RUNNER_TEMP\/[a-z.]+"$/,
    /^grep -vx SHA256SUMS "\$RUNNER_TEMP\/assets\.txt" \| diff - "\$RUNNER_TEMP\/summed\.txt" \|\| \{ echo "[^"]*"; exit 1; \}$/,
    /^mapfile -t files < <\(grep -vx SHA256SUMS "\$RUNNER_TEMP\/assets\.txt"\)$/,
    /^gh release create "\$GITHUB_REF_NAME" "\$\{files\[@\]\/#\/release\/\}" --repo /,
    /^gh release upload "\$GITHUB_REF_NAME" release\/SHA256SUMS --repo "\$GITHUB_REPOSITORY"$/,
    /^while read -r name; do echo "\$name \$\(stat -c %s -- "release\/\$name"\) uploaded"; done < "\$RUNNER_TEMP\/assets\.txt" \| LC_ALL=C sort > "\$RUNNER_TEMP\/local\.txt"$/,
  ];
  for (const step of publish.steps.slice(sums + 1)) {
    if (step.uses) expect(step.uses).toStartWith("actions/attest-build-provenance@");
    for (const line of (step.run ?? "").split("\n").map((one) => one.trim())) {
      if (!/\brelease\/|cd release\b|latest\.json|SHA256SUMS/.test(line) || line.startsWith("#")) continue;
      expect(reads.some((read) => read.test(line)), `${step.name}: ${line}`).toBe(true);
    }
  }
  // The provenance is recorded after the last change too, from the files as they are then.
  expect(publish.steps.findIndex((step) => step.uses?.startsWith("actions/attest-build-provenance@"))).toBeGreaterThan(sums);
  // In the sign job, release/ is filled in one step; its SHA-256 values come after, and then only the upload.
  for (const name of Object.keys(jobs).filter((one) => one.startsWith("sign"))) {
    const sign = jobs[name]!;
    const hashes = sign.steps.findIndex((step) => step.id === "hashes");
    const writers = sign.steps.map((step, at) => (/release\/|Directory release/.test(step.run ?? "") ? at : -1)).filter((at) => at >= 0);
    expect(writers.length, name).toBeGreaterThan(0);
    expect(hashes, name).toBeGreaterThan(Math.max(...writers));
    expect(sign.steps.slice(hashes + 1).map((step) => step.uses?.split("@")[0]), name).toEqual(["actions/upload-artifact"]);
  }
});

test("files go from job to job only as this run's artifacts, named by the attempt that made them", () => {
  const release = read(".github/workflows/release.yml");
  // A cache entry missing from the tag's own scope would be looked up in the default branch's.
  expect(release).not.toMatch(/actions\/cache|restore-keys/);
  const { jobs } = workflow();
  const uploads: string[] = [];
  const downloads: string[] = [];
  for (const [name, job] of Object.entries(jobs)) {
    for (const step of job.steps) {
      if (step.uses?.startsWith("actions/upload-artifact")) {
        expect(step.uses).toBe("actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9");
        expect(step.with).toMatchObject({ "if-no-files-found": "error", "retention-days": 1 });
        // Named by the step that set the job's output, which the next job downloads by.
        const output = /^\$\{\{ steps\.([a-z-]+)\.outputs\.artifact \}\}$/.exec(String(step.with?.name));
        expect(output, name).not.toBeNull();
        expect(job.outputs?.artifact, name).toBe(step.with?.name as string);
        const setter = job.steps.find((other) => other.id === output![1])!;
        expect(setter.run, name).toMatch(/artifact=[a-z-]+-\$(env:)?GITHUB_RUN_ATTEMPT/);
        uploads.push(name);
      }
      if (step.uses?.startsWith("actions/download-artifact")) {
        expect(step.uses).toBe("actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333");
        // This run's artifact of a job it needs, by its exact name; never another run's, never by pattern.
        expect(Object.keys(step.with ?? {}).sort()).toEqual(["name", "path"]);
        const from = /^\$\{\{ needs\.([a-z-]+)\.outputs\.artifact \}\}$/.exec(withJobEnv(job, step.with?.name))?.[1];
        expect(from, name).toBeString();
        expect(needsOf(job), name).toContain(from!);
        downloads.push(`${name} <- ${from}`);
      }
    }
  }
  expect(uploads.sort()).toEqual(["build", "sign", "sign-dry-run", "tauri-cli"]);
  expect(downloads.sort()).toEqual(["build <- tauri-cli", "publish <- sign", "publish-dry-run <- sign-dry-run", "sign <- build", "sign <- tauri-cli", "sign-dry-run <- build", "sign-dry-run <- tauri-cli"]);
});

test("the signatures are checked against the project's own certificate, named once", () => {
  const release = read(".github/workflows/release.yml");
  const { jobs } = workflow();
  const sign = jobs.sign!;
  const thumbprint = sign.env?.CODE_SIGNING_THUMBPRINT;
  expect(thumbprint).toMatch(/^[0-9A-F]{40}$/);
  // The bundler signs with the one in tauri.conf.json; the workflow checks for the same.
  expect(JSON.parse(read("app/tauri.conf.json")).bundle.windows.certificateThumbprint).toBe(thumbprint);
  expect(release.split(thumbprint!).length - 1).toBe(1);
  expect(release).toMatch(/SignPath Foundation will replace it/);
  // The public policy names the certificate releases are signed with now.
  expect(read("CODE_SIGNING.md")).toContain(thumbprint!);
  // The imported certificate is that one, and that one is removed.
  expect(sign.steps.find((step) => step.name === "Import the code-signing certificate")!.run).toContain("Where-Object Thumbprint -eq $env:CODE_SIGNING_THUMBPRINT");
  expect(sign.steps.find((step) => step.name === "Remove the code-signing certificate")!.run).toContain("$thumbprint = $env:CODE_SIGNING_THUMBPRINT");
  // A self-signed certificate never verifies as Valid: the check is the script's, not Valid alone.
  const collect = sign.steps.find((step) => step.name === "Collect what is released")!.run!;
  expect(collect).toContain("& ./tools/check-signed.ps1 -Thumbprint $env:CODE_SIGNING_THUMBPRINT -Path $signed.FullName");
  // The app and the daemon as the installer carries them: the bundler puts the unsigned app back in target/release after packing it.
  expect(collect).toContain('7z.exe" e $installer[0].FullName "-o$inside" Switchyard.exe switchyardd.exe');
  expect(collect).not.toContain("app/target/release/Switchyard.exe");
  expect(release).not.toMatch(/-ne "Valid"/);
});

const pwsh = process.platform === "win32" ? Bun.which("pwsh") : null;

// Signs made-up files with a self-signed certificate made in memory (no certificate store is
// changed), then runs the workflow's check on them as the sign job does.
test.skipIf(!pwsh)("the signature check takes the self-signed certificate and refuses everything else", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-signed-"));
  const driver = join(dir, "driver.ps1");
  writeFileSync(driver, String.raw`
$ErrorActionPreference = "Stop"
$check = $args[0]; $dir = $args[1]
function New-Signer([string]$subject) {
  $rsa = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new($subject, $rsa, "SHA256", [System.Security.Cryptography.RSASignaturePadding]::Pkcs1)
  $usage = [System.Security.Cryptography.OidCollection]::new(); $null = $usage.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.3"))
  $request.CertificateExtensions.Add([System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usage, $false))
  $made = $request.CreateSelfSigned([DateTimeOffset]::Now.AddDays(-1), [DateTimeOffset]::Now.AddDays(30))
  # Through a PFX so that Windows' signing code can reach the key; it is deleted with the object.
  [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($made.Export("Pfx"), [string]$null, "UserKeySet")
}
$ours = New-Signer "CN=Example Signer"; $theirs = New-Signer "CN=Someone Else"
$file = { param($name) $path = Join-Path $dir $name; "Write-Output 'made-up'" | Set-Content -LiteralPath $path; $path }
$signed = & $file "signed.ps1"; $null = Set-AuthenticodeSignature -FilePath $signed -Certificate $ours -HashAlgorithm SHA256
$second = & $file "second.ps1"; $null = Set-AuthenticodeSignature -FilePath $second -Certificate $ours -HashAlgorithm SHA256
$other = & $file "other.ps1"; $null = Set-AuthenticodeSignature -FilePath $other -Certificate $theirs -HashAlgorithm SHA256
$changed = & $file "changed.ps1"; $null = Set-AuthenticodeSignature -FilePath $changed -Certificate $ours -HashAlgorithm SHA256
(Get-Content -LiteralPath $changed -Raw).Replace("made-up", "changed") | Set-Content -LiteralPath $changed -NoNewline
$unsigned = & $file "unsigned.ps1"
$cases = [ordered]@{
  ours = @($ours.Thumbprint, @($signed, $second))
  lowercase = @($ours.Thumbprint.ToLowerInvariant(), @($signed))
  other = @($ours.Thumbprint, @($signed, $other))
  changed = @($ours.Thumbprint, @($changed))
  unsigned = @($ours.Thumbprint, @($unsigned))
  missing = @($ours.Thumbprint, @((Join-Path $dir "missing.exe")))
  windows = @($ours.Thumbprint, @((Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe")))
  wrongThumbprint = @($theirs.Thumbprint, @($signed))
  notAThumbprint = @("not-a-thumbprint", @($signed))
}
$results = [ordered]@{}
foreach ($case in $cases.Keys) {
  try { $null = & $check -Thumbprint $cases[$case][0] -Path $cases[$case][1] 6>$null; $results[$case] = "passed" }
  catch { $results[$case] = "refused: $($_.Exception.Message)" }
}
$ours.Dispose(); $theirs.Dispose()
$results | ConvertTo-Json -Compress
`);
  const run = Bun.spawnSync([pwsh!, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", driver, join(root, "tools", "check-signed.ps1"), dir], { stdout: "pipe", stderr: "pipe" });
  const out = run.stdout.toString().trim();
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  const results = JSON.parse(out.slice(out.lastIndexOf("{"))) as Record<string, string>;
  expect(results.ours).toBe("passed");
  expect(results.lowercase).toBe("passed");
  expect(results.other).toStartWith("refused: other.ps1 is signed by another certificate (CN=Someone Else");
  expect(results.changed).toBe("refused: changed.ps1 was changed after it was signed.");
  expect(results.unsigned).toBe("refused: unsigned.ps1 is not signed.");
  expect(results.missing).toBe("refused: missing.exe is not there.");
  // Signed by Microsoft and valid, but not by the project's certificate.
  expect(results.windows).toStartWith("refused: powershell.exe is signed by another certificate");
  expect(results.wrongThumbprint).toStartWith("refused: signed.ps1 is signed by another certificate");
  expect(results.notAThumbprint).toStartWith("refused: The expected thumbprint is not a SHA-1 thumbprint");
  // UnknownError is taken only when Windows' own verdict is that the root alone is untrusted: a
  // broken timestamp countersignature is UnknownError too (TRUST_E_COUNTER_SIGNER, 0x80096003),
  // which a signature made here without a timestamp cannot show, so the rule is checked as written.
  const script = read("tools/check-signed.ps1");
  expect(script).toContain("$CERT_E_UNTRUSTEDROOT = 0x800B0109");
  expect(script).toContain('if ($signature.Status -ne "UnknownError" -or $verdict -ne $CERT_E_UNTRUSTEDROOT) {');
}, 60_000);

/** The publish job's own lines that decide whether this release is the latest, run with a `gh` that lists `released`. */
const bash = process.platform === "win32" ? ["C:\\Program Files\\Git\\bin\\bash.exe", "C:\\Program Files\\Git\\usr\\bin\\bash.exe"].find((path) => existsSync(path)) : Bun.which("bash");
const latestFor = (tag: string, released: string[]): string => {
  const release = read(".github/workflows/release.yml");
  const lines = release.split("\n").map((line) => line.trim());
  const from = lines.findIndex((line) => line.startsWith("highest=$("));
  expect(from).toBeGreaterThan(0);
  const decide = lines.slice(from, from + 2).join("\n");
  expect(decide).toContain("then latest=true; else latest=false; fi");
  const dir = mkdtempSync(join(tmpdir(), "switchyard-latest-"));
  // Only what the workflow asks gh is answered: published releases, no drafts and no pre-releases.
  writeFileSync(join(dir, "gh"), `#!/bin/sh\ncase "$*" in "release list --repo owner/repo --exclude-drafts --exclude-pre-releases --limit 1000 --json tagName --jq .[].tagName") cat "${dir.replaceAll("\\", "/")}/released.txt";; *) echo "unexpected: gh $*" >&2; exit 2;; esac\n`);
  writeFileSync(join(dir, "released.txt"), released.map((name) => `${name}\n`).join(""));
  const script = `set -eo pipefail\nPATH="$(cygpath -u '${dir}' 2>/dev/null || echo '${dir}'):$PATH"\nchmod +x "$(command -v gh)" 2>/dev/null || true\n${decide}\necho "$latest"\n`;
  const run = Bun.spawnSync([bash!, "-c", script], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GITHUB_REPOSITORY: "owner/repo", GITHUB_REF_NAME: tag } });
  expect(run.exitCode, run.stderr.toString()).toBe(0);
  return run.stdout.toString().trim();
};

test("a release is marked as the latest only when no published release is higher", () => {
  const release = read(".github/workflows/release.yml");
  expect(release).not.toMatch(/--latest(\s|$)/);
  // Set once, when the run's own draft is published (round 13).
  expect(release).not.toContain("--latest=");
  expect(release.match(/-f "make_latest=\$latest"/g)?.length).toBe(1);
  // Not decided by tags: a tag whose release failed would keep every later fix from being the latest.
  expect(release).not.toContain("/tags\"");
});

test.skipIf(!bash)("the latest is decided from the published releases, by version", () => {
  expect(latestFor("v0.23.1", ["v0.23.0", "v0.22.0", "v0.9.0"])).toBe("true");
  // A fix to an older line is not the latest.
  expect(latestFor("v0.22.1", ["v0.23.0", "v0.22.0"])).toBe("false");
  // Versions compare as numbers, not as text.
  expect(latestFor("v0.10.0", ["v0.9.0", "v0.2.0"])).toBe("true");
  // Run again after it was published: still the latest.
  expect(latestFor("v0.23.1", ["v0.23.1", "v0.23.0"])).toBe("true");
  // The first release of all.
  expect(latestFor("v0.1.0", [])).toBe("true");
  // Names that are not versions are left out.
  expect(latestFor("v1.0.0", ["nightly", "v1.0.0-rc.1", "v0.9.0"])).toBe("true");
});

const python = Bun.which("python") ?? Bun.which("python3");
const notesOf = (markdown: string): string => {
  const file = join(mkdtempSync(join(tmpdir(), "switchyard-notes-")), "notes.md");
  writeFileSync(file, markdown);
  return Bun.spawnSync([python!, join(root, "tools", "lib", "update-notes.py"), "--text", file], { stdout: "pipe" }).stdout.toString().trim();
};

test.skipIf(!python)("the update's notes are the first paragraph, cut after a whole sentence", () => {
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

test("a hash the jobs hand on is never taken by a Windows path, which sha256sum escapes", () => {
  // Given a path with backslashes (RUNNER_TEMP on Windows), sha256sum writes "\<hash> *<path>",
  // and a hash cut from such a line starts with a backslash. Hashes are taken inside the folder by
  // plain names, or from stdin.
  const release = read(".github/workflows/release.yml");
  const hashing = release.split("\n").filter((line) => /sha256sum\s+-b\b/.test(line));
  expect(hashing.length).toBeGreaterThan(0);
  for (const line of hashing) expect(line, line.trim()).not.toMatch(/sha256sum\s+-b\s+"?\$/);
});

/** A folder with the files the version checks read, all at `version` unless `other` says otherwise. */
const versionFolder = (version: string, other: Partial<Record<"package" | "cargo" | "tauri" | "daemon" | "changelog", string>> = {}): string => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-version-"));
  mkdirSync(join(dir, "app"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "x", version: other.package ?? version }));
  writeFileSync(join(dir, "app", "Cargo.toml"), `[package]\nname = "x"\nversion = "${other.cargo ?? version}"\n`);
  writeFileSync(join(dir, "app", "tauri.conf.json"), `{\n  "productName": "x",\n  "version": "${other.tauri ?? version}",\n}\n`);
  writeFileSync(join(dir, "src", "daemon.ts"), `export const VERSION = "${other.daemon ?? version}";\n`);
  writeFileSync(join(dir, "CHANGELOG.md"), other.changelog ?? `# Changelog\n\n## ${version}\n\nWhat changed.\n\n## 0.0.1\n\nThe first.\n`);
  return dir;
};

/** One step's script from release.yml, run with bash in `dir` as GitHub would run it for `event` on `ref`. */
const runStep = (name: string, dir: string, event: string, ref: string, upTo?: string) => {
  const { jobs } = workflow();
  const step = Object.values(jobs).flatMap((one) => one.steps).find((one) => one.name === name)!;
  expect(step.run, name).toBeString();
  const script = upTo ? step.run!.slice(0, step.run!.indexOf(upTo)) : step.run!;
  return Bun.spawnSync([bash!, "-c", `set -eo pipefail\n${script}`], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, GITHUB_EVENT_NAME: event, GITHUB_REF_NAME: ref } });
};

test.skipIf(!bash)("a dry run checks the version and the changelog as a tag would, with package.json's version for the tag", () => {
  const check = "The tag must match the version in the source";
  expect(runStep(check, versionFolder("1.2.3"), "workflow_dispatch", "dev").exitCode).toBe(0);
  expect(runStep(check, versionFolder("1.2.3"), "push", "v1.2.3").exitCode).toBe(0);
  expect(runStep(check, versionFolder("1.2.3"), "push", "v1.2.4").exitCode).toBe(1);
  for (const other of [{ cargo: "1.2.2" }, { tauri: "1.2.2" }, { daemon: "1.2.2" }, { changelog: "# Changelog\n\n## 1.2.2\n\nOlder.\n" }, { changelog: "# Changelog\n\n## 1.2.3\n\n## 1.2.2\n\nOlder.\n" }]) {
    const ran = runStep(check, versionFolder("1.2.3", other), "workflow_dispatch", "dev");
    expect(ran.exitCode, JSON.stringify(other)).toBe(1);
  }
  // latest.json's notes come from the same section, found by package.json's version in a dry run.
  const notes = "Write latest.json";
  const dir = versionFolder("1.2.3");
  const ran = runStep(notes, dir, "workflow_dispatch", "dev", "setup=$(");
  expect(ran.exitCode, ran.stderr.toString()).toBe(0);
  expect(readFileSync(join(dir, "notes.md"), "utf8").trim()).toBe("What changed.");
  expect(runStep(notes, versionFolder("1.2.3", { changelog: "# Changelog\n\n## 1.2.2\n\nOlder.\n" }), "workflow_dispatch", "dev", "setup=$(").exitCode).toBe(1);
  expect(runStep(notes, versionFolder("1.2.3"), "push", "v1.2.4", "setup=$(").exitCode).toBe(1);
  // The python that writes latest.json is given the tag, not the branch.
  const release = read(".github/workflows/release.yml");
  expect(release).toContain('TAG="$tag" python - "$setup" <<\'PY\'');
  expect(release).toContain('tag = os.environ["TAG"]');
  // Each step starts bash, and the version check bun: slow on a busy runner.
}, 240_000);

// Round 13: a release is published only from a draft this run made, holding exactly the files of
// release/. The publish job's own two steps run here with bash on made-up files, against a `gh`
// that keeps the releases of one tag in a folder, as GitHub would answer. Each run starts many
// small programs, slow on a busy Windows machine: hence the long timeouts.
const GH_FAKE = `#!/bin/bash
state="$FAKE_STATE"
echo "$*" >> "$state/calls.txt"
case "$1 $2" in
  "release list") cat "$state/released.txt" ;;
  "api --paginate") cat "$state/releases.txt" ;;
  "release create")
    echo "1001 true" >> "$state/releases.txt"
    for arg in "$@"; do case "$arg" in release/*) [ "$(basename "$arg")" = "$FAKE_DROP" ] || echo "$(basename "$arg") $(stat -c %s -- "$arg") uploaded" >> "$state/assets.txt" ;; esac; done
    [ -z "$FAKE_EXTRA" ] || echo "$FAKE_EXTRA" >> "$state/assets.txt"
    [ -z "$FAKE_SECOND" ] || echo "1002 true" >> "$state/releases.txt" ;;
  "release upload") for arg in "$@"; do case "$arg" in release/*) echo "$(basename "$arg") $(stat -c %s -- "$arg") uploaded" >> "$state/assets.txt" ;; esac; done ;;
  "api repos/owner/repo/releases/1001") cat "$state/assets.txt" ;;
  "api --method") echo "$*" >> "$state/published.txt"; [ -z "$FAKE_LATE" ] || echo "$FAKE_LATE" >> "$state/assets.txt" ;;
  *) echo "unexpected: gh $*" >&2; exit 2 ;;
esac
`;

/** A release folder as the publish job has it after SHA256SUMS, with `extra` files besides. */
const releaseFolder = (extra: Record<string, string> = {}, leave: string[] = []): string => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-publish-"));
  mkdirSync(join(dir, "release"));
  const files: Record<string, string> = { "Switchyard_1.2.3_x64-setup.exe": "installer", "Switchyard_1.2.3_x64-setup.exe.sig": "sig", "Switchyard.apk": "apk", "latest.json": "{}", "THIRD-PARTY-NOTICES.txt": "notices", ...extra };
  for (const name of leave) delete files[name];
  let sums = "";
  for (const [name, text] of Object.entries(files)) {
    writeFileSync(join(dir, "release", name), text);
    sums += `${createHash("sha256").update(text).digest("hex")} *${name}\n`;
  }
  writeFileSync(join(dir, "release", "SHA256SUMS"), sums);
  writeFileSync(join(dir, "notes.md"), "What changed.\n");
  return dir;
};

/** Runs the publish job's steps `names` in `dir`, as for a push of v1.2.3, with the fake gh. */
const publishSteps = (dir: string, names: string[], fake: { releases?: string[]; extra?: string; drop?: string; second?: boolean; late?: string } = {}) => {
  const { jobs } = workflow();
  const state = join(dir, "gh-state");
  const temp = join(dir, "runner-temp");
  for (const one of [state, temp, join(dir, "bin")]) mkdirSync(one, { recursive: true });
  writeFileSync(join(dir, "bin", "gh"), GH_FAKE);
  writeFileSync(join(state, "released.txt"), "v1.2.2\n");
  writeFileSync(join(state, "releases.txt"), (fake.releases ?? []).map((one) => `${one}\n`).join(""));
  writeFileSync(join(state, "assets.txt"), "");
  const unix = (path: string) => path.replaceAll("\\", "/");
  const scripts = names.map((name) => jobs.publish!.steps.find((step) => step.name === name)!.run!);
  const script = `set -eo pipefail\nPATH="$(cygpath -u '${unix(join(dir, "bin"))}' 2>/dev/null || echo '${unix(join(dir, "bin"))}'):$PATH"\nchmod +x "$(command -v gh)" 2>/dev/null || true\n${scripts.map((one) => `(\n${one}\n)`).join("\n")}\n`;
  const run = Bun.spawnSync([bash!, "-c", script], {
    cwd: dir, stdout: "pipe", stderr: "pipe",
    env: { ...process.env, GITHUB_REPOSITORY: "owner/repo", GITHUB_REF_NAME: "v1.2.3", GITHUB_EVENT_NAME: "push", RUNNER_TEMP: unix(temp), FAKE_STATE: unix(state), FAKE_EXTRA: fake.extra ?? "", FAKE_DROP: fake.drop ?? "", FAKE_SECOND: fake.second ? "1" : "", FAKE_LATE: fake.late ?? "" },
  });
  const file = (name: string) => (existsSync(join(state, name)) ? readFileSync(join(state, name), "utf8") : "");
  return { code: run.exitCode, out: `${run.stdout}${run.stderr}`, calls: file("calls.txt").trim().split("\n").filter(Boolean), published: file("published.txt"), done: () => rmSync(dir, { recursive: true, force: true }) };
};

const CHECK = "The release holds its files and no others";
const MAKE = "Make the release";

test.skipIf(!bash)("the release folder must hold the release's files and no others, each in SHA256SUMS", () => {
  const good = publishSteps(releaseFolder(), [CHECK]);
  expect(good.code, good.out).toBe(0);
  good.done();
  // An installer more, a file left out, or a name GitHub would change stops it, in a dry run too.
  for (const [extra, leave] of [[{ "Switchyard_1.2.3_x64-setup-fixed.exe": "theirs" }, []], [{ "notes.txt": "x" }, []], [{}, ["Switchyard.apk"]], [{}, ["Switchyard_1.2.3_x64-setup.exe.sig"]]] as const) {
    const ran = publishSteps(releaseFolder(extra, [...leave]), [CHECK]);
    expect([extra, leave, ran.code]).toEqual([extra, leave, 1]);
    ran.done();
  }
  // A file SHA256SUMS does not list, or one changed after it was taken.
  const unlisted = releaseFolder();
  writeFileSync(join(unlisted, "release", "SHA256SUMS"), readFileSync(join(unlisted, "release", "SHA256SUMS"), "utf8").split("\n").filter((line) => !line.endsWith("latest.json")).join("\n"));
  const ranUnlisted = publishSteps(unlisted, [CHECK]);
  expect(ranUnlisted.code).toBe(1);
  expect(ranUnlisted.out).toContain("SHA256SUMS does not list exactly the other files");
  ranUnlisted.done();
  const changed = releaseFolder();
  writeFileSync(join(changed, "release", "latest.json"), "{ changed }");
  const ranChanged = publishSteps(changed, [CHECK]);
  expect(ranChanged.code).toBe(1);
  ranChanged.done();
}, 600_000);

test.skipIf(!bash)("a release is published from a draft of the run's own, with its title, SHA256SUMS last, and exactly its files", () => {
  const ran = publishSteps(releaseFolder(), [CHECK, MAKE]);
  expect(ran.code, ran.out).toBe(0);
  const create = ran.calls.findIndex((call) => call.startsWith("release create"));
  const upload = ran.calls.findIndex((call) => call.startsWith("release upload"));
  expect(ran.calls[create]).toContain("--draft --verify-tag --title Switchyard v1.2.3 --notes-file page.md");
  expect(ran.calls[create]).not.toContain("SHA256SUMS");
  expect(ran.calls[upload]).toBe("release upload v1.2.3 release/SHA256SUMS --repo owner/repo");
  expect(upload).toBeGreaterThan(create);
  // Asked about the releases of the tag before anything is made.
  expect(ran.calls.findIndex((call) => call.startsWith("api --paginate"))).toBeLessThan(create);
  expect(ran.published.trim()).toBe("api --method PATCH repos/owner/repo/releases/1001 -f tag_name=v1.2.3 -f name=Switchyard v1.2.3 -F draft=false -f make_latest=true --silent");
  // Its files are looked at once more after it is published.
  expect(ran.calls.at(-2)).toStartWith("api --method PATCH");
  expect(ran.calls.at(-1)).toStartWith("api repos/owner/repo/releases/1001 --jq");
  ran.done();
}, 600_000);

// 14th review: a file uploaded to the draft between the last look and the PATCH is published with
// it, and immutability keeps it. The run fails loudly after publishing, naming the file.
test.skipIf(!bash)("a file that reached the release as it was published fails the run, by name", () => {
  const ran = publishSteps(releaseFolder(), [CHECK, MAKE], { late: "Switchyard_1.2.3_x64-setup-fixed.exe 9 uploaded" });
  expect(ran.code).toBe(1);
  expect(ran.published).toContain("--method PATCH");
  expect(ran.out).toContain("> Switchyard_1.2.3_x64-setup-fixed.exe 9 uploaded");
  expect(ran.out).toContain("v1.2.3 was published, but its files are not exactly the release's");
  expect(ran.out).toContain("withdraw this version");
  ran.done();
}, 600_000);

test.skipIf(!bash)("a release of the tag made before the run, or a draft that holds other files, is never published", () => {
  // A draft someone made before the tag was pushed: nothing is uploaded or published.
  const draft = publishSteps(releaseFolder(), [CHECK, MAKE], { releases: ["555 true"] });
  expect(draft.code).toBe(1);
  expect(draft.out).toContain("A draft release of v1.2.3 is there already, and this run did not make it");
  expect(draft.calls.some((call) => call.startsWith("release create") || call.startsWith("release upload"))).toBe(false);
  expect(draft.published).toBe("");
  draft.done();
  // Published already: immutable, so the run stops as before.
  const published = publishSteps(releaseFolder(), [CHECK, MAKE], { releases: ["556 false"] });
  expect(published.code).toBe(1);
  expect(published.out).toContain("is already published, and a published release cannot be changed");
  expect(published.published).toBe("");
  published.done();
  // A file put into the draft meanwhile, or one missing from it: compared before it is published.
  for (const fake of [{ extra: "Switchyard_1.2.3_x64-setup-fixed.exe 9 uploaded" }, { drop: "Switchyard.apk" }]) {
    const ran = publishSteps(releaseFolder(), [CHECK, MAKE], fake);
    expect([fake, ran.code]).toEqual([fake, 1]);
    expect(ran.out).toContain("The draft's files are not exactly the release's");
    expect(ran.published).toBe("");
    ran.done();
  }
  // A second draft of the tag beside the run's own.
  const second = publishSteps(releaseFolder(), [CHECK, MAKE], { second: true });
  expect(second.code).toBe(1);
  expect(second.out).toContain("Expected this run's draft alone");
  expect(second.published).toBe("");
  second.done();
}, 600_000);

// 14th review: only CI checked the Bun version, and a local install built with an older Bun brought
// back a crash. The build script reads the pin from the release workflow and refuses another Bun
// unless asked. Run on a copy with the workflow pinning a version no Bun has, and stand-ins for
// what it builds, so nothing is built.
test("the daemon is built only with the Bun the release workflow pins, unless asked otherwise", () => {
  const dir = mkdtempSync(join(tmpdir(), "switchyard-bun-pin-"));
  for (const folder of ["tools/lib", "ui", "src", ".github/workflows"]) mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, "tools", "build-daemon.ts"), read("tools/build-daemon.ts"));
  writeFileSync(join(dir, "src", "hookpolicy.ts"), 'export const HOOK_POLICY_FILE = "hook-policy.json";\n');
  writeFileSync(join(dir, "tools", "lib", "daemon-bundle.ts"), "export const DAEMON_ENTRIES: string[] = [];\nexport const noDevtools = {};\n");
  writeFileSync(join(dir, "ui", "build.ts"), 'export async function build() { throw new Error("the interface would be built now"); }\n');
  writeFileSync(join(dir, ".github", "workflows", "release.yml"), "      - uses: oven-sh/setup-bun@x\n        with:\n          bun-version: 0.0.1\n");
  const run = (env: Record<string, string>) => {
    const ran = Bun.spawnSync([process.execPath, join(dir, "tools", "build-daemon.ts")], { cwd: dir, stdout: "pipe", stderr: "pipe", env: { ...process.env, SWITCHYARD_ANY_BUN: "", ...env } });
    return { code: ran.exitCode, said: `${ran.stdout}${ran.stderr}` };
  };
  const refused = run({});
  expect(refused.code).toBe(1);
  expect(refused.said).toContain(`This is Bun ${Bun.version}, but releases are built with Bun 0.0.1`);
  expect(refused.said).not.toContain("the interface would be built now");
  const allowed = run({ SWITCHYARD_ANY_BUN: "1" });
  expect(allowed.said).toContain("Warning: This is Bun");
  expect(allowed.said).toContain("the interface would be built now");
  // The real workflow pins the Bun every job uses, and this test runs with it in CI.
  expect(read(".github/workflows/release.yml")).toMatch(/bun-version:\s*\d+\.\d+\.\d+/);
  rmSync(dir, { recursive: true, force: true });
}, 60_000);
