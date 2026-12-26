// Puts a password on the update signing key (%USERPROFILE%\.tauri\switchyard.key) without
// changing the key itself, so installed copies keep accepting updates signed with it.
//
// The key file is what `cargo tauri signer generate` writes: base64 of a minisign secret key,
// whose key bytes are encrypted with a stream derived from the password by scrypt (an empty
// password is still a password, just a known one). This script decrypts them with the old
// password, checks that they belong to the public key in app/tauri.conf.json, and encrypts the same
// bytes again under a new random password with a new salt. The public key is not touched; the
// format is minisign's (and rsign's), which tauri-cli reads. Nothing here prints the key.
//
// The new password is kept in the Windows Credential Manager, where app/tools/install.ps1 finds it
// (app/tools/update-key-password.ps1). Keep a copy in a password manager too: without the password
// the key cannot sign, and a lost key means installed copies can never update again.
//
// Usage (in the repository, on the computer that holds the key):
//   bun tools/protect-update-key.ts                      re-encrypt; the old password is empty, or
//                                                        SWITCHYARD_OLD_KEY_PASSWORD
//   bun tools/protect-update-key.ts --verify             check that the saved password opens the key
//   bun tools/protect-update-key.ts --github <owner/repo>
//        also put the new key file and password into the secrets of that repository's `release`
//        environment, the one the release workflow signs in (TAURI_SIGNING_PRIVATE_KEY,
//        TAURI_SIGNING_PRIVATE_KEY_PASSWORD) with `gh secret set --env release`
//   bun tools/protect-update-key.ts --print-password     show the saved password, to copy it
//        into a password manager
//   --key <path> uses another key file.
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SIG_ALG = "Ed";
const KDF_ALG = "Sc";
const CHK_ALG = "B2";
// minisign's defaults for a new key (minisign's src/constants.rs, the same in rsign).
const OPSLIMIT = 1_048_576n;
const MEMLIMIT = 33_554_432n;
const MEMLIMIT_MAX = 1_073_741_824n;
/** sig_alg, kdf_alg, chk_alg, salt, opslimit, memlimit, then keynum, secret key and checksum (encrypted). */
const LAYOUT = { header: 2 + 2 + 2 + 32 + 8 + 8, keynum: 8, sk: 64, chk: 32 };
const SECRET_LENGTH = LAYOUT.header + LAYOUT.keynum + LAYOUT.sk + LAYOUT.chk;

export interface SecretKey {
  comment: string;
  kdf: "Sc" | "none";
  salt: Uint8Array;
  opslimit: bigint;
  memlimit: bigint;
  /** keynum, secret key and checksum, as stored (still encrypted when kdf is "Sc"). */
  sealed: Uint8Array;
}

/** Reads a key file as tauri-cli writes it: base64 of "untrusted comment: …\n<base64 key>\n". */
export function parseKeyFile(contents: string): SecretKey {
  const box = Buffer.from(contents.trim(), "base64").toString("utf8");
  const [comment, encoded] = box.split(/\r?\n/);
  if (!comment?.startsWith("untrusted comment:") || !encoded) throw new Error("This is not a minisign secret key as tauri-cli writes it.");
  const bytes = Buffer.from(encoded.trim(), "base64");
  if (bytes.length !== SECRET_LENGTH) throw new Error(`The secret key has ${bytes.length} bytes, not ${SECRET_LENGTH}.`);
  const text = (at: number) => bytes.subarray(at, at + 2).toString("latin1");
  if (text(0) !== SIG_ALG || text(4) !== CHK_ALG) throw new Error("The secret key uses an algorithm this script does not know.");
  const kdf = text(2) === KDF_ALG ? "Sc" : bytes[2] === 0 && bytes[3] === 0 ? "none" : null;
  if (!kdf) throw new Error("The secret key is encrypted in a way this script does not know.");
  return {
    comment,
    kdf,
    salt: new Uint8Array(bytes.subarray(6, 38)),
    opslimit: bytes.readBigUInt64LE(38),
    memlimit: bytes.readBigUInt64LE(46),
    sealed: new Uint8Array(bytes.subarray(LAYOUT.header)),
  };
}

export function formatKeyFile(key: SecretKey): string {
  const header = Buffer.alloc(LAYOUT.header);
  header.write(SIG_ALG, 0, "latin1");
  if (key.kdf === "Sc") header.write(KDF_ALG, 2, "latin1");
  header.write(CHK_ALG, 4, "latin1");
  Buffer.from(key.salt).copy(header, 6);
  header.writeBigUInt64LE(key.opslimit, 38);
  header.writeBigUInt64LE(key.memlimit, 46);
  const encoded = Buffer.concat([header, key.sealed]).toString("base64");
  return Buffer.from(`${key.comment}\n${encoded}\n`, "utf8").toString("base64");
}

/** libsodium's choice of scrypt's N, r and p from opslimit and memlimit, as minisign makes it (helpers.rs, raw_scrypt_params). */
export function scryptParams(memlimit: bigint, opslimit: bigint): { N: number; r: number; p: number } {
  const ops = opslimit < 32768n ? 32768n : opslimit;
  const r = 8n;
  let nLog2 = 1n;
  let p: bigint;
  if (ops < memlimit / 32n) {
    p = 1n;
    const maxN = ops / (r * 4n);
    while (nLog2 < 63n && !((1n << nLog2) > maxN / 2n)) nLog2++;
  } else {
    const maxN = memlimit / (r * 128n);
    while (nLog2 < 63n && !((1n << nLog2) > maxN / 2n)) nLog2++;
    const maxRp = (ops / 4n) / (1n << nLog2);
    p = (maxRp > 0x3fff_ffffn ? 0x3fff_ffffn : maxRp) / r;
  }
  if (nLog2 > 20n) throw new Error("The key's scrypt settings are higher than minisign allows.");
  return { N: Number(1n << nLog2), r: Number(r), p: Number(p) };
}

function xorStream(key: SecretKey, password: string): Uint8Array {
  if (key.memlimit > MEMLIMIT_MAX) throw new Error("The key's scrypt settings are higher than minisign allows.");
  const { N, r, p } = scryptParams(key.memlimit, key.opslimit);
  const stream = scryptSync(Buffer.from(password, "utf8"), key.salt, key.sealed.length, { N, r, p, maxmem: 256 * 1024 * 1024 });
  return key.sealed.map((byte, i) => byte ^ stream[i]!);
}

function checksum(keynum: Uint8Array, sk: Uint8Array): Uint8Array {
  const hash = new Bun.CryptoHasher("blake2b256");
  hash.update(SIG_ALG);
  hash.update(keynum);
  hash.update(sk);
  return new Uint8Array(hash.digest());
}

/** The key's id and secret bytes; throws when the password is wrong (the checksum does not match). */
export function openKey(key: SecretKey, password: string): { keynum: Uint8Array; sk: Uint8Array } {
  const plain = key.kdf === "Sc" ? xorStream(key, password) : key.sealed;
  const keynum = plain.slice(0, LAYOUT.keynum);
  const sk = plain.slice(LAYOUT.keynum, LAYOUT.keynum + LAYOUT.sk);
  const chk = plain.slice(LAYOUT.keynum + LAYOUT.sk);
  if (!timingSafeEqual(checksum(keynum, sk), chk)) throw new Error("Wrong password for that key.");
  return { keynum, sk };
}

/** The same key bytes under a new password and a new salt. */
export function sealKey(key: SecretKey, opened: { keynum: Uint8Array; sk: Uint8Array }, password: string): SecretKey {
  const plain = new Uint8Array([...opened.keynum, ...opened.sk, ...checksum(opened.keynum, opened.sk)]);
  const fresh: SecretKey = {
    comment: key.comment,
    kdf: "Sc",
    salt: new Uint8Array(randomBytes(32)),
    opslimit: key.kdf === "Sc" ? key.opslimit : OPSLIMIT,
    memlimit: key.kdf === "Sc" ? key.memlimit : MEMLIMIT,
    sealed: plain,
  };
  // XOR is its own inverse: the same stream that opens a key seals it.
  return { ...fresh, sealed: xorStream(fresh, password) };
}

/** The public key's base64 line as minisign writes it ("Ed", key id, the Ed25519 public half). */
export function publicKeyLine(opened: { keynum: Uint8Array; sk: Uint8Array }): string {
  return Buffer.concat([Buffer.from(SIG_ALG, "latin1"), opened.keynum, opened.sk.subarray(32)]).toString("base64");
}

/** The base64 line of the public key the app checks updates against (app/tauri.conf.json). */
export function appPublicKeyLine(root: string): string {
  const config = JSON.parse(readFileSync(join(root, "app", "tauri.conf.json"), "utf8"));
  const box = Buffer.from(config.plugins.updater.pubkey, "base64").toString("utf8");
  return box.split(/\r?\n/)[1]!.trim();
}

// ---- the Windows Credential Manager, through app/tools/update-key-password.ps1 ----

const root = join(import.meta.dir, "..");
const helper = join(root, "app", "tools", "update-key-password.ps1");

function credential(action: "-Save" | "-Read", input?: string): string {
  const run = Bun.spawnSync(["pwsh", "-NoProfile", "-NonInteractive", "-File", helper, action], { stdin: input === undefined ? "ignore" : Buffer.from(input, "utf8"), stdout: "pipe", stderr: "pipe" });
  if (run.exitCode !== 0) throw new Error(`The Credential Manager could not be used: ${run.stderr.toString().trim()}`);
  return run.stdout.toString().replace(/\r?\n$/, "");
}

/** The environment whose secrets the release workflow's sign job reads (.github/workflows/release.yml). */
const RELEASE_ENVIRONMENT = "release";

function ghSecret(repo: string, name: string, value: string): void {
  const run = Bun.spawnSync(["gh", "secret", "set", name, "--repo", repo, "--env", RELEASE_ENVIRONMENT], { stdin: Buffer.from(value, "utf8"), stdout: "inherit", stderr: "inherit" });
  if (run.exitCode !== 0) throw new Error(`gh secret set ${name} failed.`);
}

function argument(name: string): string | undefined {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

if (import.meta.main) {
  const keyPath = argument("--key") ?? join(homedir(), ".tauri", "switchyard.key");
  if (!existsSync(keyPath)) throw new Error(`No key at ${keyPath}.`);
  const expected = appPublicKeyLine(root);
  const github = argument("--github");

  if (process.argv.includes("--print-password")) {
    console.log(credential("-Read"));
    process.exit(0);
  }
  if (process.argv.includes("--verify")) {
    const opened = openKey(parseKeyFile(readFileSync(keyPath, "utf8")), credential("-Read"));
    if (publicKeyLine(opened) !== expected) throw new Error("The key opens, but it is not the one app/tauri.conf.json trusts.");
    console.log(`The saved password opens ${keyPath}, and it is the key installed copies trust.`);
    process.exit(0);
  }

  const old = parseKeyFile(readFileSync(keyPath, "utf8"));
  const opened = openKey(old, process.env.SWITCHYARD_OLD_KEY_PASSWORD ?? "");
  if (publicKeyLine(opened) !== expected) throw new Error("This key is not the one app/tauri.conf.json trusts; nothing was changed.");

  const password = randomBytes(32).toString("base64url");
  const sealed = formatKeyFile(sealKey(old, opened, password));
  // Read back before anything is replaced: the new file must open with the new password, to the same key.
  const again = openKey(parseKeyFile(sealed), password);
  if (publicKeyLine(again) !== expected || !timingSafeEqual(again.sk, opened.sk)) throw new Error("The re-encrypted key did not read back the same; nothing was changed.");

  // The password is saved first: a key whose password is lost is lost.
  credential("-Save", password);
  if (credential("-Read") !== password) throw new Error("The Credential Manager did not keep the password; nothing was changed.");
  const backup = `${keyPath}.unprotected.bak`;
  writeFileSync(`${keyPath}.new`, sealed);
  renameSync(keyPath, backup);
  renameSync(`${keyPath}.new`, keyPath);
  console.log(`${keyPath} now has a password, kept in the Windows Credential Manager (switchyard-update-signing-key).`);
  console.log(`The public key is unchanged, so installed copies still accept updates.`);
  console.log(`The old file, without a password, is at ${backup}. Delete it once a release has been signed with the new one.`);
  console.log(`Copy the password into a password manager: bun tools/protect-update-key.ts --print-password`);

  if (github) {
    ghSecret(github, "TAURI_SIGNING_PRIVATE_KEY", sealed);
    ghSecret(github, "TAURI_SIGNING_PRIVATE_KEY_PASSWORD", password);
    console.log(`Updated TAURI_SIGNING_PRIVATE_KEY and TAURI_SIGNING_PRIVATE_KEY_PASSWORD in ${github}.`);
  }
}
