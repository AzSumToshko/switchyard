// The Android app has its own version, in mobile/version.json, because most releases do not touch
// it: what it shows is a page served by the computer. The version has to go up whenever the app's
// own sources change, or a phone would never be offered the newer one. To make forgetting that
// impossible, version.json also records a fingerprint of those sources and a test compares the two.
//
// After changing anything under mobile/: raise "version" and "code" in mobile/version.json
// (code is the version as one number, 1.2.3 is 10203), then run  bun tools/mobile-version.ts
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const root = join(import.meta.dir, "..", "mobile");
const noted = join(root, "version.json");

/**
 * Not the app's sources: build output, this file, local settings, and the SHA-256 values Gradle
 * checks the downloaded libraries against (gradle/verification-metadata.xml), which change no
 * byte of the app. A new library changes app/build.gradle, which is counted.
 */
const NOT_SOURCES = new Set(["build", ".gradle", "version.json", "local.properties", "verification-metadata.xml"]);

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (NOT_SOURCES.has(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

/** A fingerprint of everything the Android app is built from. Line endings do not count. */
export function mobileSources(): string {
  const hash = createHash("sha256");
  for (const path of files(root).sort()) {
    const content = readFileSync(path);
    hash.update(relative(root, path).replaceAll("\\", "/"));
    hash.update(path.endsWith(".png") ? content : content.toString("utf8").replaceAll("\r", ""));
  }
  return hash.digest("hex").slice(0, 16);
}

export const mobileVersion = (): { version: string; code: number; sources: string } => JSON.parse(readFileSync(noted, "utf8"));

if (import.meta.main) {
  const current = mobileVersion();
  const sources = mobileSources();
  if (current.sources === sources) console.log(`The Android app is unchanged since ${current.version}.`);
  else {
    writeFileSync(noted, `${JSON.stringify({ ...current, sources }, null, 2)}\n`);
    console.log(`Recorded the Android app's sources as version ${current.version} (${current.code}). Raise the version first if this one has been released.`);
  }
}
