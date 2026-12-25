// tools/protect-update-key.ts puts a new password on the update signing key without changing the
// key. These checks use a throwaway key made by `cargo tauri signer generate -p fixture-password`
// for this test only; it signs nothing anywhere.
import { describe, expect, test } from "bun:test";
import { createPublicKey, sign, verify } from "node:crypto";
import { appPublicKeyLine, formatKeyFile, openKey, parseKeyFile, publicKeyLine, scryptParams, sealKey } from "../tools/protect-update-key";

const KEY = "dW50cnVzdGVkIGNvbW1lbnQ6IHJzaWduIGVuY3J5cHRlZCBzZWNyZXQga2V5ClJXUlRZMEl5YThvWDgrZGxZRDVuQnBYVnJjVmtGYk9EZmZENzgwMzVSdUZqaElYWUgyZ0FBQkFBQUFBQUFBQUFBQUlBQUFBQWNEM3kwekJ6T0JQb0FBdENWandzK1FmQlFDV3FabjhVbWt6VGgrNkRsd1VCS3VlOVZPTm5oN01iYjNjMHhwb3ErTVd5ZENnVEJIcWowODN3WXZiOURjaVRZZXRNcllUZS9NeWVsSlloaHptN0JiWkNnYWE3bzB1dlBadjZqQnhuZ1JxWVBaS1JVT289Cg==";
const PUBLIC = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDA2QUQ4NzlFRTEyOTMzQkEKUldTNk15bmhub2V0Qmk5NUNvaDFTU1NwVnIvUW81TW0rODdCSk9EVzNWV3Z5ZHlINVhIa0tiTFYK";
const publicLine = Buffer.from(PUBLIC, "base64").toString("utf8").split("\n")[1]!;

describe("re-encrypting the update signing key", () => {
  test("minisign's scrypt settings come out as minisign picks them", () => {
    expect(scryptParams(33_554_432n, 1_048_576n)).toEqual({ N: 32768, r: 8, p: 1 });
  });

  test("the key opens with its password, and belongs to its public key", () => {
    const opened = openKey(parseKeyFile(KEY), "fixture-password");
    expect(publicKeyLine(opened)).toBe(publicLine);
    expect(() => openKey(parseKeyFile(KEY), "")).toThrow("Wrong password");
  });

  test("a new password keeps the same key and public key", () => {
    const old = parseKeyFile(KEY);
    const opened = openKey(old, "fixture-password");
    const file = formatKeyFile(sealKey(old, opened, "a new password"));
    expect(file).not.toBe(KEY);
    // The file is as tauri-cli writes it: base64 of the comment line and the key line.
    expect(Buffer.from(file, "base64").toString("utf8")).toStartWith("untrusted comment: rsign encrypted secret key\n");
    const again = openKey(parseKeyFile(file), "a new password");
    expect(publicKeyLine(again)).toBe(publicLine);
    expect(Buffer.from(again.sk).equals(Buffer.from(opened.sk))).toBe(true);
    expect(() => openKey(parseKeyFile(file), "fixture-password")).toThrow("Wrong password");
    // A signature made with the re-encrypted key checks out against the unchanged public key.
    const seed = again.sk.subarray(0, 32);
    const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
    const message = Buffer.from("an update");
    const signature = sign(null, message, { key: der, format: "der", type: "pkcs8" });
    const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(publicLine, "base64").subarray(10)]), format: "der", type: "spki" });
    expect(verify(null, message, publicKey, signature)).toBe(true);
  });

  test("an empty password, as the real key has now, is a password like any other", () => {
    const old = parseKeyFile(KEY);
    const opened = openKey(old, "fixture-password");
    const empty = formatKeyFile(sealKey(old, opened, ""));
    expect(publicKeyLine(openKey(parseKeyFile(empty), ""))).toBe(publicLine);
  });

  test("the app's public key reads as a minisign key line", () => {
    expect(Buffer.from(appPublicKeyLine(`${import.meta.dir}/..`), "base64").subarray(0, 2).toString("latin1")).toBe("Ed");
  });
});
