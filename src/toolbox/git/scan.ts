// Looking through what a commit or a push would send for what looks like a secret: the lines a
// change adds, as text, and the files git counts as binary, which a patch shows only as "Binary
// files differ". A file in UTF-16 (PowerShell and Visual Studio write such files) is read as the
// text it is, whatever git makes of it; any other binary file is looked through byte by byte. One
// whose name says it holds secrets (a key store, a certificate, a password database) is refused,
// since nothing can say what it holds; any other that is not a picture, a sound, a film or a font is
// named, so the answer says it was not read as text. A file kept by Git LFS is committed as a small
// pointer, so the file it points to is read from the repository's LFS store instead, by the same
// rules, and refused when it is not there.
//
// A merge is read as git's combined diff (--cc): what it holds that none of its parents has. Its
// parents are either sent with it, and read one by one, or already on the remote. Commit messages
// are read too.
import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { jwtSpans, netrcPasswordAt, redact } from "../../reportkit";
import { git, gitFailure, pushUrls } from "./run";
import { secretLookingFile } from "./secretnames";

export interface SecretHit { file: string; lines: number[]; commit?: string; /** Found in the commit's (or tag's) message, not in a file. */ message?: boolean }
export interface Unreadable { file: string; commit?: string; /** Kept by Git LFS, and its file is not on this computer. */ missing?: boolean }
/**
 * `unreadable`: refused, binary files whose names say they hold secrets and LFS files that are not
 * here. `binaries`: other binary files that could not be read as text, named only.
 */
export interface Scan { hits: SecretHit[]; unreadable: Unreadable[]; binaries?: Unreadable[]; tooLarge?: boolean }

/** A binary file that cannot be read as text: refused when its name says it holds secrets, else named. */
function cannotRead(scan: Scan, item: Unreadable): void {
  if (secretLookingFile(item.file)) scan.unreadable.push(item);
  else (scan.binaries ??= []).push(item);
}

/**
 * The files and line numbers of a patch (git diff -U0) whose added lines hold something that looks
 * like a secret: what redact() would hide. A private key spans lines, so a file whose added text
 * changes shape when redacted is named from its first changed line on.
 *
 * A merge's combined diff (@@@ hunks, one mark per parent before each line) is read too: a line the
 * merge has that is new against a parent counts as added.
 */
export function secretsInPatch(patch: string): SecretHit[] {
  const hits: SecretHit[] = [];
  const files = new Map<string, { lines: number[]; text: string[] }>();
  let file: string | undefined;
  // Between a "diff" line and the first hunk: the file's header, where "+++ b/name" names it. A
  // line of the file that happens to begin with "+++ " is not taken for a header.
  let header = false;
  let parents = 1;
  let next = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff ")) { header = true; file = undefined; continue; }
    const hunk = /^(@{2,}) (?:-\d+(?:,\d+)? )+\+(\d+)(?:,\d+)? @{2,}/.exec(line);
    if (hunk && (header || file)) { header = false; parents = hunk[1]!.length - 1; next = Number(hunk[2]); continue; }
    if (header) {
      if (line.startsWith("+++ ")) {
        const name = line.slice(4).replace(/^"(.*)"$/, "$1");
        file = name === "/dev/null" ? undefined : name.replace(/^b\//, "");
        if (file && !files.has(file)) files.set(file, { lines: [], text: [] });
      }
      continue;
    }
    if (!file) continue;
    const marks = line.slice(0, parents);
    // A line the result no longer has (removed against some parent), or git's "\ No newline".
    if (marks.length < parents || marks.includes("-") || marks.includes("\\")) continue;
    if (marks.includes("+")) {
      const entry = files.get(file)!;
      entry.lines.push(next);
      entry.text.push(line.slice(parents).replace(/\r$/, ""));
    }
    next++;
  }
  for (const [name, entry] of files) {
    if (!entry.text.length) continue;
    const found = secretLines(entry.text, entry.lines, name);
    if (found.length) hits.push({ file: name, lines: found });
  }
  return hits;
}

/** The most text redact() is given at once: it reads a few MB at most. */
const SCAN_PART = 1_000_000;

/**
 * Of some lines (numbered by `numbers`), those holding a secret written into them (lineLeaks).
 * Lines are taken together up to SCAN_PART characters, so a private key that spans lines is read
 * whole; a line longer than that on its own (a minified bundle, a source map, JSON on one line) is
 * read in overlapping windows (longLineLeaks).
 */
function secretLines(text: string[], numbers: number[], file: string): number[] {
  let size = 0;
  for (const line of text) size += line.length + 1;
  if (size <= SCAN_PART) return secretLinesAtOnce(text, numbers, file);
  const found: number[] = [];
  let start = 0;
  let length = 0;
  const part = (end: number) => { if (end > start) found.push(...secretLinesAtOnce(text.slice(start, end), numbers.slice(start, end), file)); };
  for (let at = 0; at < text.length; at++) {
    const line = text[at]!;
    if (line.length > SCAN_PART) {
      part(at);
      if (longLineLeaks(line, file)) found.push(numbers[at]!);
      start = at + 1;
      length = 0;
      continue;
    }
    if (length + line.length + 1 > SCAN_PART) { part(at); start = at; length = 0; }
    length += line.length + 1;
  }
  part(text.length);
  return found;
}

/** How long a window of an over-long line is, and how far each overlaps the one before. */
const WINDOW = 60_000;
const WINDOW_OVERLAP = 4000;

/**
 * Whether one over-long line holds a secret, read in windows that overlap, as bytesHoldSecret reads
 * a binary file: a secret, with the name set before it, that is shorter than the overlap lies whole
 * in one window wherever it falls.
 */
function longLineLeaks(line: string, file: string): boolean {
  for (let at = 0; at < line.length; at += WINDOW) {
    if (holdsSecret(line.slice(Math.max(at - WINDOW_OVERLAP, 0), at + WINDOW), file)) return true;
  }
  return false;
}

/** secretLines for lines that redact() can read at once. */
function secretLinesAtOnce(text: string[], numbers: number[], file: string): number[] {
  const whole = text.join("\n");
  const hidden = redact(whole);
  if (hidden === whole) return [];
  const after = hidden.split("\n");
  const kind = fileKind(file);
  if (after.length === text.length) return text.flatMap((line, at) => (after[at] !== line && lineLeaks(line, after[at]!, kind, leadOf(after, at)) ? [numbers[at]!] : []));
  // A private key spans lines: the file is named from its first changed line on.
  const first = text.findIndex((line, at) => after[at] !== line);
  return [numbers[Math.max(first, 0)]!];
}

// ---------------- what counts as a secret written down ----------------
//
// redact() hides what might be a secret when text is shown, and it is eager on purpose: in
// `const token = process.env.TOKEN` it hides the reference too. A commit or a push is refused only
// for a secret written into the text itself, so each part redact() would hide is looked at as it
// was written: a literal counts, code that names where the secret comes from does not.

/** The marks redact() leaves: a value hidden by its look, a private key, a secret the user stored. */
const MARKS = /(\[redacted private key\]|\[redacted\]|«secret:[^»\n]*»)/;

/**
 * Token shapes that are secrets whatever stands around them. A JSON web token is found as redact()
 * finds it (jwtSpans), right after a "-" too (x-eyJ...).
 */
const TOKEN_SHAPE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|xox[abposre]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|(?:rk|pk|sk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{16,}|hf_[A-Za-z0-9]{30,})|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const tokenShaped = (text: string) => TOKEN_SHAPE.test(text) || jwtSpans(text).length > 0;

/** A value that stands for one to be filled in: empty, xxx, changeme, <your key>, ${X}, %X%, your-key-here. */
export function placeholderValue(value: string): boolean {
  const text = value.trim();
  if (!text || /^(.)\1*$/s.test(text)) return true;
  if (/^(?:<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|%[^%\s]+%|\$[A-Za-z_]\w*|\$\([^)]*\))$/.test(text)) return true;
  // The words between "your" and "here" are read 40 characters far at most: a long run of "your"
  // would otherwise be read to its end from each one.
  return /change[-_ ]?me|replace[-_ ]?me|your[-_ ]?\w{0,40}?[-_ ]?here|^your[-_ ]|placeholder|dummy|example|sample|redacted|xxxx|\*\*\*\*|todo|fixme/i.test(text);
}

/**
 * A value kept encrypted beside its name, which is meant to be committed: SOPS (ENC[AES256_GCM,...])
 * and Ansible Vault ($ANSIBLE_VAULT;...).
 */
const SEALED = /^(?:ENC\[AES256_GCM(?:,|\]|$)|\$ANSIBLE_VAULT;)/;

/**
 * Files that are settings rather than code: a value in one is written as it is, never a reference
 * to something in a program, so a bare word there counts as written down.
 */
const SETTINGS_FILE = /(?:^|[\\/])(?:\.env(?:\.[\w.-]*)?|[\w.-]*\.env|\.netrc|_netrc|\.npmrc|\.pypirc|\.pgpass|\.git-credentials|[^\\/]*\.(?:ya?ml|properties|ini|cfg|conf|config|toml|json|jsonc|json5|xml|tfvars|env|cnf|plist))$/i;

export function settingsFile(file: string): boolean {
  return SETTINGS_FILE.test(file);
}

/**
 * How a file's values are read: code (false), settings (true), or YAML settings ("yaml"), where a
 * value that starts with "!" is a tag (!vault, !Ref), not the value itself.
 */
export type FileKind = boolean | "yaml";

function fileKind(file: string): FileKind {
  if (!settingsFile(file)) return false;
  return /\.ya?ml$/i.test(file) ? "yaml" : true;
}

/** How much of the lines before one is read for a .netrc entry that began there: more than hideNetrc reads. */
const LEAD = 512;

/** The text of the lines before line `at`, as redact() left them, ending in a line break; the last LEAD characters. */
function leadOf(lines: string[], at: number): string {
  let lead = "";
  for (let back = at - 1; back >= 0 && lead.length < LEAD; back--) lead = `${lines[back]!.slice(-LEAD)}\n${lead}`;
  return lead.slice(-LEAD);
}

/**
 * What stands before a value that says the value is written there as it is: a command-line flag
 * (--password x, mysql -px), a .netrc's password, a connection string's Password= or Pwd=, a
 * setting in the environment's style (DB_PASSWORD=), a dotted setting (spring.datasource.password=).
 */
const WRITTEN_HERE = [
  /(?:^|\s)-{1,2}[A-Za-z][\w-]*(?:=|\s+)?["']?$/,
  /(?:^|\s)(?:-u|--user|--proxy-user)(?:\s+|=)["']?[^\s"':]+:$/,
  /[;"']\s*(?:password|pwd)\s*=\s*$/i,
  /(?:^|[^\w.])[A-Z][A-Z0-9_]*["']?\s*[=:]\s*["']?$/,
  /^\s*[\w-]+(?:\.[\w-]+)+\s*[=:]\s*$/,
];

/** How much of what stands before a value the rules read: what says how it is written is just before it. */
const BEFORE = 512;

/** A type named as a value in TypeScript: type Token = 'access' | 'refresh'. */
const TYPE_ALIAS = /(?:^|[\s;{(])type\s+[A-Za-z_$][\w$]{0,60}(?:<[^>\n]{0,80}>)?\s*=\s*$/;
/** A PowerShell command (Verb-Noun) that reads the value: $password = Read-Host -AsSecureString. */
const CMDLET = /^(?:Get|Read|ConvertTo|ConvertFrom|New|Import|Invoke|Select|Resolve|Find|Unprotect|Join|Format|Export|Receive|Request)-[A-Z][A-Za-z]{1,40}$/;
/** In a settings file, a value read from the environment by a function: env(DB_PASSWORD), as Symfony writes it. */
const ENV_CALL = /^[a-z]\w{0,20}\([A-Z_][A-Z0-9_]{0,80}\)?$/;

/** A name as code writes it, standing for a value kept elsewhere: letters, with a number of one or two digits at most at its end (token, apiKey2). */
const CODE_NAME = /^[A-Za-z_$][A-Za-z_$]*\d{0,2}!?$/;
/**
 * A name made of words with a short number after any of them, as code joins words: camelCase
 * (oauth2Token, sha256Hash, s3Bucket), snake_case (oauth2_token) or a constant's (OAUTH2_TOKEN).
 * Each word after the first starts a new hump or follows a "_", so a password with digits inside
 * (Winter2026, hunter2hunter2, a8f3k2l9q0) is none of these. No part can match two ways, so the
 * pattern reads each letter once.
 */
const CODE_WORDS = /^(?:[a-z]+\d{0,3}(?:[A-Z][a-z]+\d{0,3})+|[a-z]+\d{0,3}(?:_[a-z]+\d{0,3})+|[A-Z]+\d{0,3}(?:_[A-Z]+\d{0,3})+)!?$/;
/** A chain of members, as code reads a value from where it is kept: process.env.TOKEN, config.apiKey, self.password. */
const MEMBER_CHAIN = /^[A-Za-z_$@][\w$]*(?:(?:\?\.|\.|::|->)[A-Za-z_$][\w$]*)+!?$/;

/** `text` without the closing marks at its end (;,)]}), taken off one by one: a long run of them is read once. */
function closersOff(text: string): string {
  let end = text.length;
  while (end > 0 && ";,)]}".includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/**
 * Whether a part redact() hid, as written (`value`), with the redacted text before it (`before`),
 * is a secret written down. A token of a known shape and a password in an address count; so does
 * any other value of six characters or more, quoted or not. Not one: code that says where the value
 * comes from (a name, a member chain such as process.env.X or os.environ['X'], a call, await or
 * new, a template made only of ${...}), a type, a number shorter than eight digits, a path, an
 * address, a placeholder, or a value kept encrypted (SOPS, Ansible Vault).
 *
 * A bare name such as `password = userPassword` is taken for code; in a settings file (`settings`),
 * after a command-line flag, in .netrc or a connection string, it is the value itself. Whether it
 * is a .netrc password is read from `around`: the redacted text it stands in, lines before it
 * included, and where it is there (by default, just after `before`).
 */
export function literalSecret(value: string, before = "", settings: FileKind = false, around?: { text: string; at: number }): boolean {
  const text = value.trim();
  if (tokenShaped(text)) return true;
  // Only the end of what stands before is read: that is where it says how the value is written.
  if (before.length > BEFORE) before = before.slice(-BEFORE);
  // The password of an address (scheme://user:password@host): redact() hid only the password.
  if (/[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/?#'"<>@]*:?$/i.test(before)) return !placeholderValue(text);
  if (SEALED.test(text.replace(/^["'`]/, ""))) return false;
  // A string named as a type in TypeScript is no value: type Token = 'access' | 'refresh'.
  if (!settings && TYPE_ALIAS.test(before)) return false;
  const quoted = /^(["'`])([\s\S]*?)\1/.exec(text);
  if (quoted) {
    const inner = quoted[2]!;
    // A template is judged by what it says besides the values put into it.
    const said = quoted[1] === "`" ? inner.replace(/\$\{[^}]*\}/g, "") : inner;
    if (quoted[1] === "`" && said !== inner) return said.trim().length >= 8 && !placeholderValue(said) && !/\s/.test(said.trim());
    return inner.length >= 6 && !placeholderValue(inner);
  }
  // A header's scheme (Bearer, Basic, token) stands before the value itself.
  const bare = closersOff(text.replace(/^(?:bearer|basic|token)\s+/i, ""));
  if (bare.length < 6 || placeholderValue(bare)) return false;
  // Values put together from others: ${X}, #{x}, {{ x }}, %(x)s.
  if (/\$\{|#\{|\{\{|%\(/.test(bare)) return false;
  // A number: a port, a size, a time. A long one may be a PIN or a key.
  if (/^[\d.,_:+-]+$/.test(bare)) return bare.replace(/\D/g, "").length >= 8;
  // A path or an address without a password in it.
  if (/^(?:~|\.{1,2})?[\\/][^\s:]*$|^[A-Za-z]:[\\/]|^[a-z][a-z0-9+.-]*:\/\/[^@\s]*$/i.test(bare)) return false;
  if (/^(?:await|new|typeof|yield|function|async|this|self|super|null|undefined|true|false|None|nil|lambda)\b/.test(bare)) return false;
  // In YAML a value that starts with "!" is a tag (password: !vault |), and the value comes after it.
  if (settings === "yaml" && /^!{1,2}[A-Za-z][\w.:/-]*$/.test(bare)) return false;
  if (settings && ENV_CALL.test(bare)) return false;
  // A settings file holds no code: whatever is left is the value itself.
  if (settings) return true;
  // A call or an index: what comes before the bracket is a name or a chain of them.
  if (/^[A-Za-z_$@][\w$]*(?:(?:\?\.|\.|::|->)[A-Za-z_$][\w$]*)*\s*[([{<]/.test(bare) || /^[([{]/.test(bare)) return false;
  if (MEMBER_CHAIN.test(bare)) return false;
  if (WRITTEN_HERE.some((rule) => rule.test(before))) return true;
  const place = around ?? { text: before, at: before.length };
  if (netrcPasswordAt(place.text, place.at)) return true;
  if (CMDLET.test(bare)) return false;
  // A name alone, or a query's parameter (@password, :password).
  return !(CODE_NAME.test(bare) || CODE_WORDS.test(bare) || /^[@:][A-Za-z_]\w*$/.test(bare));
}

/**
 * Whether one line holds a secret written into it, given the line as redact() leaves it: each part
 * hidden is taken from the line as written and judged (literalSecret). A part that cannot be lined
 * up with the line counts, as does a private key or a secret the user stored. `lead` is the lines
 * before it as redact() left them, ending in a line break: a .netrc entry may begin there.
 */
export function lineLeaks(line: string, hidden: string, settings: FileKind = false, lead = ""): boolean {
  if (hidden === line) return false;
  const parts = hidden.split(MARKS);
  if (!line.startsWith(parts[0]!)) return true;
  const context = lead + hidden;
  let at = parts[0]!.length;
  // Where the mark being judged is in the redacted line.
  let marked = parts[0]!.length;
  for (let index = 1; index < parts.length; index += 2) {
    const mark = parts[index]!;
    const next = parts[index + 1] ?? "";
    const last = index + 2 >= parts.length;
    let end: number;
    if (last) {
      if (!line.endsWith(next) || line.length - next.length < at) return true;
      end = line.length - next.length;
    } else {
      if (!next) return true;
      end = line.indexOf(next, at);
      if (end < 0) return true;
    }
    if (mark !== "[redacted]") return true;
    const before = hidden.slice(Math.max(0, marked - BEFORE), marked);
    if (literalSecret(line.slice(at, end), before, settings, { text: context, at: lead.length + marked })) return true;
    at = end + next.length;
    marked += mark.length + next.length;
  }
  return false;
}

/** Whether a text (a message, a file's bytes read as text) holds a secret written into it. `file` names the file it is, when it is one. */
export function holdsSecret(text: string, file = ""): boolean {
  const kind = fileKind(file);
  const hidden = redact(text);
  if (hidden === text) return false;
  const before = text.split("\n");
  const after = hidden.split("\n");
  if (after.length !== before.length) return true;
  return before.some((line, at) => after[at] !== line && lineLeaks(line, after[at]!, kind, leadOf(after, at)));
}

/** Pictures, sounds, films and fonts: binary files whose kind says they hold no settings. */
const MEDIA = /\.(?:png|jpe?g|gif|webp|bmp|ico|cur|tiff?|avif|heic|heif|psd|xcf|mp3|wav|ogg|oga|flac|m4a|aac|opus|mid|midi|mp4|m4v|mov|avi|mkv|webm|wmv|woff2?|ttf|otf|eot)$/i;

const swap = (bytes: Uint8Array) => {
  const out = new Uint8Array(bytes.length & ~1);
  for (let at = 0; at + 1 < bytes.length; at += 2) { out[at] = bytes[at + 1]!; out[at + 1] = bytes[at]!; }
  return out;
};

/**
 * The text of a file in UTF-16: one with a byte-order mark, or one whose NUL bytes all fall on the
 * high byte of a character and that reads as text that way. The whole file is counted, not its
 * beginning: a file may begin with pages of text in another script, where no byte is NUL.
 * Otherwise undefined.
 */
export function utf16Text(bytes: Uint8Array): string | undefined {
  const le = (data: Uint8Array) => new TextDecoder("utf-16le").decode(data);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) return le(bytes.subarray(2));
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) return le(swap(bytes.subarray(2)));
  const length = bytes.length & ~1;
  if (length < 4) return undefined;
  let even = 0;
  let odd = 0;
  for (let at = 0; at < length; at += 2) {
    if (bytes[at] === 0) even++;
    if (bytes[at + 1] === 0) odd++;
  }
  if (even + odd === 0) return undefined;
  // Little-endian ASCII has its NULs on odd bytes; big-endian on even ones. Both at once is not text.
  const data = odd > 0 && even <= odd * 0.02 ? bytes.subarray(0, length) : even > 0 && odd <= even * 0.02 ? swap(bytes.subarray(0, length)) : undefined;
  if (!data) return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-16le", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
  // Text has next to no control characters; numbers that happen to be small do.
  let control = 0;
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) || code === 0xfffe || code === 0xffff) control++;
  }
  return control <= text.length * 0.01 ? text : undefined;
}

/** Whether git takes a file for binary: a NUL among its first 8000 bytes. */
const binary = (bytes: Uint8Array) => bytes.subarray(0, 8000).includes(0);

const lines = (text: string) => text.replace(/\r\n/g, "\n").split("\n");

/** Whether bytes that are not text hold something that looks like a secret, read a part at a time as single bytes. */
function bytesHoldSecret(bytes: Uint8Array, file: string): boolean {
  const text = new TextDecoder("latin1").decode(bytes);
  for (let at = 0; at < text.length; at += 60_000) {
    const part = text.slice(Math.max(at - 4000, 0), at + 60_000);
    if (holdsSecret(part, file)) return true;
  }
  return false;
}

/** A file's blob after a change, and the blobs it was compared with: one before, or each parent's for a merge. */
export interface BlobChange { file: string; before: string[]; after: string; commit?: string }

/** Every blob named, read at once with git cat-file --batch: their bytes by object id. */
async function readBlobs(cwd: string, ids: string[], maxBytes: number, signal?: AbortSignal): Promise<Map<string, Uint8Array> | undefined> {
  const wanted = [...new Set(ids)];
  const blobs = new Map<string, Uint8Array>();
  if (!wanted.length) return blobs;
  const ran = await git(cwd, ["cat-file", "--batch"], { reading: true, input: `${wanted.join("\n")}\n`, maxBytes, bytes: true, signal });
  if (!ran.ok) throw gitFailure(ran, "Git could not read the files to look through");
  if (ran.cut) return undefined;
  const raw = ran.raw ?? new Uint8Array();
  let at = 0;
  while (at < raw.length) {
    const end = raw.indexOf(0x0a, at);
    if (end < 0) break;
    const [id, kind, size] = new TextDecoder().decode(raw.subarray(at, end)).split(" ");
    if (kind === "missing" || size === undefined) { at = end + 1; continue; }
    const length = Number(size);
    blobs.set(id!, raw.subarray(end + 1, end + 1 + length));
    at = end + 1 + length + 1;
  }
  return blobs;
}

// ---------------- Git LFS ----------------

/** The object a Git LFS pointer names (its sha256), when a blob is one. */
export function lfsPointer(bytes: Uint8Array): string | undefined {
  if (bytes.length > 1024) return undefined;
  const text = new TextDecoder().decode(bytes);
  if (!/^version https:\/\/(?:git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1\r?\n/.test(text)) return undefined;
  return /^oid sha256:([0-9a-f]{64})\r?$/m.exec(text)?.[1];
}

/** The most of one LFS file that is read; a larger one is refused unless it is media. */
const MAX_LFS_BYTES = 64_000_000;

/** Where this repository keeps its LFS files: lfs.storage, or lfs under the shared git folder. */
async function lfsStore(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const common = await git(cwd, ["rev-parse", "--git-common-dir"], { reading: true, timeoutMs: 10_000, signal });
  if (!common.ok) return undefined;
  const gitDir = resolve(cwd, common.out.trim());
  const set = await git(cwd, ["config", "--get", "lfs.storage"], { reading: true, timeoutMs: 10_000, signal });
  return set.ok && set.out.trim() ? resolve(gitDir, set.out.trim()) : join(gitDir, "lfs");
}

/** The bytes of an LFS file from the store, or why they cannot be had. */
function lfsObject(store: string | undefined, oid: string): Uint8Array | "missing" | "large" {
  if (!store) return "missing";
  const path = join(store, "objects", oid.slice(0, 2), oid.slice(2, 4), oid);
  const size = statSync(path, { throwIfNoEntry: false });
  if (!size?.isFile()) return "missing";
  if (size.size > MAX_LFS_BYTES) return "large";
  try {
    return new Uint8Array(readFileSync(path));
  } catch {
    return "missing";
  }
}

// ---------------- looking through files ----------------

/**
 * One file as a change leaves it, looked through: UTF-16 text by the lines it adds, other binary
 * bytes as they are, and text (from an LFS file) by the lines it adds. Plain text is read in the
 * patch instead, so it is left alone here (`patched`).
 */
function lookThrough(scan: Scan, change: BlobChange, after: Uint8Array, befores: Uint8Array[], patched: boolean): void {
  const text = utf16Text(after);
  const isBinary = binary(after);
  const added = (now: string, decode: (bytes: Uint8Array) => string) => {
    // The lines the change adds: those the file had before are counted off, one for one (for a
    // merge, as many as the parent with the most of that line had).
    const had = new Map<string, number>();
    for (const before of befores) {
      const counts = new Map<string, number>();
      for (const line of lines(decode(before))) counts.set(line, (counts.get(line) ?? 0) + 1);
      for (const [line, count] of counts) had.set(line, Math.max(had.get(line) ?? 0, count));
    }
    const kept: string[] = [];
    const numbers: number[] = [];
    lines(now).forEach((line, at) => {
      const left = had.get(line) ?? 0;
      if (left > 0) had.set(line, left - 1);
      else { kept.push(line); numbers.push(at + 1); }
    });
    return kept.length ? secretLines(kept, numbers, change.file) : [];
  };
  if (text !== undefined) {
    const found = added(text, (bytes) => utf16Text(bytes) ?? new TextDecoder("latin1").decode(bytes));
    if (found.length) scan.hits.push({ file: change.file, lines: found, commit: change.commit });
    // Bytes taken for UTF-16 may still hold plain text elsewhere.
    else if (isBinary && bytesHoldSecret(after, change.file)) scan.hits.push({ file: change.file, lines: [], commit: change.commit });
    return;
  }
  if (!isBinary) {
    if (patched) return;
    const found = added(new TextDecoder().decode(after), (bytes) => new TextDecoder().decode(bytes));
    if (found.length) scan.hits.push({ file: change.file, lines: found, commit: change.commit });
    return;
  }
  if (bytesHoldSecret(after, change.file)) scan.hits.push({ file: change.file, lines: [], commit: change.commit });
  else if (!MEDIA.test(change.file) || secretLookingFile(change.file)) cannotRead(scan, { file: change.file, commit: change.commit });
}

/**
 * The files of some changes that a patch cannot show as text, looked through: those git counts as
 * binary, those in UTF-16 (whatever git makes of them), and those kept by Git LFS, read from the
 * LFS store. A binary file that is not a known kind of media is named as unreadable, and so is an
 * LFS file that is not on this computer.
 */
export async function scanBinary(cwd: string, changes: BlobChange[], signal?: AbortSignal): Promise<Scan> {
  const scan: Scan = { hits: [], unreadable: [] };
  const blobs = await readBlobs(cwd, changes.flatMap((change) => [change.after, ...change.before]), 64_000_000, signal);
  if (!blobs) return { ...scan, tooLarge: true };
  let store: string | undefined | null = null;
  for (const change of changes) {
    const after = blobs.get(change.after);
    if (!after) continue;
    const befores = change.before.map((id) => blobs.get(id)).filter((one): one is Uint8Array => Boolean(one));
    const oid = lfsPointer(after);
    if (oid) {
      if (store === null) store = await lfsStore(cwd, signal);
      const object = lfsObject(store, oid);
      if (typeof object === "string") {
        // One whose file is not here is refused: the pointer alone was written, not by git lfs.
        if (object === "missing") { if (!MEDIA.test(change.file)) scan.unreadable.push({ file: change.file, commit: change.commit, missing: true }); }
        else if (!MEDIA.test(change.file) || secretLookingFile(change.file)) cannotRead(scan, { file: change.file, commit: change.commit });
        continue;
      }
      // What it was before, when that was an LFS file here too.
      const had = befores.flatMap((before) => {
        const was = lfsPointer(before);
        const got = was ? lfsObject(store ?? undefined, was) : before;
        return typeof got === "string" ? [] : [got];
      });
      lookThrough(scan, change, object, had, false);
      continue;
    }
    lookThrough(scan, change, after, befores, true);
  }
  return scan;
}

const ZERO = /^0+$/;

/**
 * git's --raw -z lines read: the blob a change leaves (and the ones before it) for each file that is
 * a plain file or a link. A merge's combined lines (::, one colon per parent) name a mode and a blob
 * for each parent and then the merge's own.
 */
export function rawChanges(tokens: string[], commit?: string): BlobChange[] {
  const changes: BlobChange[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const meta = tokens[at]!.replace(/^\n/, "");
    const colons = /^:+/.exec(meta)?.[0].length ?? 0;
    if (!colons) continue;
    const fields = meta.slice(colons).split(" ");
    const mode = fields[colons] ?? "";
    const blobs = fields.slice(colons + 1, colons * 2 + 2);
    const after = blobs[colons];
    const file = tokens[++at] ?? "";
    // A submodule's entry is a commit of another repository, not a file here.
    if (!after || ZERO.test(after) || mode.startsWith("160")) continue;
    changes.push({ file, after, before: blobs.slice(0, colons).filter((id) => id && !ZERO.test(id)), commit });
  }
  return changes;
}

const MAX_PATCH = 16_000_000;

/**
 * Where a scan runs: the top of the working tree, so no setting that reads paths from the folder git
 * runs in can leave out what lies outside it. A repository without a working tree is read where it is.
 */
async function topOf(cwd: string, signal?: AbortSignal): Promise<string> {
  const ran = await git(cwd, ["rev-parse", "--show-toplevel"], { reading: true, timeoutMs: 15_000, signal });
  return ran.ok && ran.out.trim() ? resolve(ran.out.trim()) : cwd;
}

/**
 * What is staged, looked through: the added lines of the patch (binary ones as text too), and every
 * binary, UTF-16 and LFS file. `index` reads an index file of its own instead of the repository's.
 */
export async function scanStaged(cwd: string, signal?: AbortSignal, index?: string): Promise<Scan> {
  cwd = await topOf(cwd, signal);
  const patch = await git(cwd, ["diff", "--cached", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--no-relative", "--unified=0", "--diff-filter=d", "--no-renames"], { reading: true, maxBytes: MAX_PATCH, signal, index });
  if (!patch.ok) throw gitFailure(patch, "Git could not read what is staged");
  if (patch.cut) return { hits: [], unreadable: [], tooLarge: true };
  const raw = await git(cwd, ["diff", "--cached", "--raw", "-z", "--no-abbrev", "--no-relative", "--diff-filter=d", "--no-renames"], { reading: true, maxBytes: 4_000_000, signal, index });
  if (!raw.ok) throw gitFailure(raw, "Git could not read what is staged");
  const binaries = await scanBinary(cwd, rawChanges(raw.out.split("\0")), signal);
  return merge(secretsInPatch(patch.out), binaries);
}

/** What the remote really has: the commits its branches and tags point to, asked of the remote itself. */
export async function remoteHas(cwd: string, remote: string, signal?: AbortSignal): Promise<{ ids: string[]; unknown?: number } | { failed: string }> {
  const ran = await git(cwd, ["ls-remote", "--", remote], { reading: true, timeoutMs: 45_000, maxBytes: 16_000_000, signal });
  if (!ran.ok || ran.cut) return { failed: ran.cut ? "it has too many branches to list" : (ran.err.split(/\r?\n/).filter((line) => line.trim()).at(-1) ?? `git ended with code ${ran.code}`).slice(0, 200) };
  const listed = [...new Set(ran.out.split("\n").map((line) => line.split("\t")[0]!.trim()).filter((id) => /^[0-9a-f]{40,64}$/.test(id)))];
  if (!listed.length) return { ids: [] };
  // Only what is here can mark commits as sent: an id this repository does not have is left out.
  const known = await git(cwd, ["cat-file", "--batch-check"], { reading: true, input: `${listed.join("\n")}\n`, maxBytes: 16_000_000, signal });
  if (!known.ok) return { failed: "git could not compare what the remote has with what is here" };
  const ids = known.out.split("\n").map((line) => line.split(" ")).filter((parts) => parts.length >= 3 && parts[1] !== "missing").map((parts) => parts[0]!);
  return { ids, unknown: listed.length - ids.length };
}

/**
 * What was last fetched from a remote: the commits its remote-tracking branches point to here. Only
 * a stand-in, used when the remote itself cannot say what it has: anything running here can set them.
 */
async function lastFetched(cwd: string, remote: string, signal?: AbortSignal): Promise<string[]> {
  if (!/^[\w.-]+$/.test(remote)) return [];
  const ran = await git(cwd, ["for-each-ref", "--format=%(objectname)", "--", `refs/remotes/${remote}/`], { reading: true, timeoutMs: 15_000, maxBytes: 16_000_000, signal });
  return ran.ok ? [...new Set(ran.out.split("\n").map((line) => line.trim()).filter((id) => /^[0-9a-f]{40,64}$/.test(id)))] : [];
}

/**
 * The commits a push would send, looked through one by one: those reachable from `tips` that a
 * destination does not have yet, as the destination itself says now (git ls-remote). A remote may
 * push to several addresses; each is asked, and a commit is left out only when every one of them
 * has it already. The remote-tracking branches here are not trusted for that: they are only what was
 * last fetched, and anything running here can set them. They stand in only where an address cannot
 * be asked, or names commits this repository does not have, so that not every commit the tips reach
 * is read (`unasked` says why).
 */
export async function scanOutgoing(cwd: string, remote: string, tips: string[], signal?: AbortSignal): Promise<Scan & { commits: number; unasked?: string }> {
  cwd = await topOf(cwd, signal);
  const urls = await pushUrls(cwd, remote, signal);
  const asked = await Promise.all((urls.length ? urls : [remote]).map((url) => remoteHas(cwd, url, signal)));
  const failed = asked.find((has): has is { failed: string } => "failed" in has);
  const partial = asked.some((has) => "ids" in has && (has.unknown ?? 0) > 0);
  const fetched = failed || partial ? await lastFetched(cwd, remote, signal) : [];
  const has = (one: (typeof asked)[number]) => ("failed" in one ? fetched : (one.unknown ?? 0) > 0 ? [...one.ids, ...fetched] : one.ids);
  const range = (not: string[]) => `${[...tips, ...(not.length ? ["--not", ...not] : [])].join("\n")}\n`;
  const unasked = failed ? failed.failed : partial ? "it has commits this repository does not have yet" : undefined;
  if (failed || asked.length === 1) {
    const scan = await scanCommits(cwd, [], signal, range(failed ? fetched : has(asked[0]!)));
    return unasked ? { ...scan, unasked } : scan;
  }
  // Several destinations: what any one of them lacks goes there, so it is looked through.
  const sent = new Set<string>();
  for (const one of asked) {
    const ran = await git(cwd, ["rev-list", "--stdin"], { reading: true, input: range(has(one)), maxBytes: 16_000_000, signal });
    if (!ran.ok) throw gitFailure(ran, "Git could not tell which commits the push sends");
    for (const id of ran.out.split("\n").map((line) => line.trim()).filter(Boolean)) sent.add(id);
  }
  if (!sent.size) return { hits: [], unreadable: [], commits: 0, ...(unasked ? { unasked } : {}) };
  const scan = await scanCommits(cwd, ["--no-walk=unsorted"], signal, `${[...sent].join("\n")}\n`);
  return unasked ? { ...scan, unasked } : scan;
}

/**
 * The commits of a range (as git log takes it, or one revision a line on standard input with
 * `input`), looked through one by one: what each adds, a merge's combined diff, and each message.
 */
export async function scanCommits(cwd: string, range: string[], signal?: AbortSignal, input?: string): Promise<Scan & { commits: number }> {
  cwd = await topOf(cwd, signal);
  const revs = [...(input === undefined ? [] : ["--stdin"]), ...range];
  const counted = await git(cwd, ["rev-list", "--count", ...revs], { reading: true, input, timeoutMs: 30_000, signal });
  if (!counted.ok) throw gitFailure(counted, "Git could not tell which commits the push sends");
  const commits = Number(counted.out.trim()) || 0;
  if (!commits) return { hits: [], unreadable: [], commits };
  const hits: SecretHit[] = [];
  // The messages: a token pasted into one goes out with the commit as surely as one in a file.
  const said = await git(cwd, ["log", "--format=%x01%H%n%B", ...revs], { reading: true, input, maxBytes: MAX_PATCH, signal });
  if (!said.ok) throw gitFailure(said, "Git could not read the commits the push sends");
  if (said.cut) return { hits: [], unreadable: [], tooLarge: true, commits };
  for (const record of said.out.split("\x01").filter(Boolean)) {
    const message = record.slice(41);
    if (holdsSecret(message)) hits.push({ file: "", lines: [], commit: record.slice(0, 40), message: true });
  }
  const patch = await git(cwd, ["log", "-p", "--cc", "--root", "--no-relative", "--text", "--no-ext-diff", "--no-textconv", "--no-color", "--unified=0", "--diff-filter=d", "--no-renames", "--format=%x01%H", ...revs], { reading: true, input, maxBytes: MAX_PATCH, signal });
  if (!patch.ok) throw gitFailure(patch, "Git could not read the commits the push sends");
  if (patch.cut) return { hits: [], unreadable: [], tooLarge: true, commits };
  for (const record of patch.out.split("\x01").filter(Boolean)) {
    const commit = record.slice(0, 40);
    for (const hit of secretsInPatch(record.slice(40))) hits.push({ ...hit, commit });
  }
  const raw = await git(cwd, ["log", "--raw", "-c", "-z", "--root", "--no-relative", "--no-abbrev", "--diff-filter=d", "--no-renames", "--format=%x01%H", ...revs], { reading: true, input, maxBytes: 8_000_000, signal });
  if (!raw.ok) throw gitFailure(raw, "Git could not read the commits the push sends");
  if (raw.cut) return { hits: [], unreadable: [], tooLarge: true, commits };
  const changes = raw.out.split("\x01").filter(Boolean).flatMap((record) => {
    const tokens = record.split("\0");
    return rawChanges(tokens.slice(1), tokens[0]!.trim());
  });
  return { ...merge(hits, await scanBinary(cwd, changes, signal)), commits };
}

/** The tags among `tags` whose own message (an annotated tag's) looks like it holds a secret. */
export async function tagMessageHits(cwd: string, tags: string[], signal?: AbortSignal, objects?: Record<string, string>): Promise<SecretHit[]> {
  const hits: SecretHit[] = [];
  for (const tag of tags) {
    // The object read once for the push, when it is given: the tag may be moved meanwhile.
    const ref = objects?.[tag] ?? `refs/tags/${tag}`;
    const kind = await git(cwd, ["cat-file", "-t", ref], { reading: true, timeoutMs: 10_000, signal });
    if (!kind.ok || kind.out.trim() !== "tag") continue;
    const body = await git(cwd, ["cat-file", "tag", ref], { reading: true, timeoutMs: 10_000, maxBytes: 4_000_000, signal });
    if (!body.ok) continue;
    // The header (object, type, tag, tagger) ends at the first empty line; the message follows.
    const message = body.out.slice(body.out.indexOf("\n\n") + 2);
    if (holdsSecret(message)) hits.push({ file: `the tag ${tag}`, lines: [], message: true });
  }
  return hits;
}

/** The files of a scan in a sentence: each with its lines (and commit), at most ten. */
export function whereFound(scan: Scan): string {
  const one = (hit: SecretHit) => `${hit.message ? (hit.file ? `the message of ${hit.file}` : "the commit message") : `${hit.file}${hit.lines.length ? ` (line ${hit.lines.slice(0, 5).join(", ")}${hit.lines.length > 5 ? ", …" : ""})` : " (a binary file)"}`}${hit.commit ? ` in ${hit.commit.slice(0, 8)}` : ""}`;
  return `${scan.hits.slice(0, 10).map(one).join("; ")}${scan.hits.length > 10 ? ` and ${scan.hits.length - 10} more` : ""}`;
}

/** The files of a scan that were refused, each with why (`items` names others, plainly). */
export function unreadableList(scan: Scan, items: Unreadable[] = scan.unreadable): string {
  const refused = items === scan.unreadable;
  const one = (item: Unreadable) => `${item.file}${item.missing ? " (kept by Git LFS, and its file is not on this computer)" : refused ? " (a binary file whose name says it holds secrets)" : ""}${item.commit ? ` in ${item.commit.slice(0, 8)}` : ""}`;
  return `${items.slice(0, 10).map(one).join(", ")}${items.length > 10 ? ` and ${items.length - 10} more` : ""}`;
}

function merge(hits: SecretHit[], binaries: Scan): Scan {
  const seen = new Set(hits.map((hit) => `${hit.commit ?? ""}\0${hit.file}`));
  return { hits: [...hits, ...binaries.hits.filter((hit) => !seen.has(`${hit.commit ?? ""}\0${hit.file}`))], unreadable: binaries.unreadable, ...(binaries.binaries?.length ? { binaries: binaries.binaries } : {}), tooLarge: binaries.tooLarge };
}
