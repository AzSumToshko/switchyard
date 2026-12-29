// What counts as a secret written into text that a commit or a push would send, read without
// running anything: the lines a patch adds, a message, the bytes of a file. Kept apart from scan.ts,
// which runs git, so that the reading can be done in a worker of its own (scanworker.ts): a large
// change takes seconds to read, and the daemon answers everything else meanwhile.
import { dependencyValue, jwtSpans, netrcPasswordAt, placeholderValue, redact } from "../../reportkit";
import { secretLookingFile } from "./secretnames";

export { placeholderValue };

export interface SecretHit { file: string; lines: number[]; commit?: string; /** Found in the commit's (or tag's) message, not in a file. */ message?: boolean }
export interface Unreadable { file: string; commit?: string; /** Kept by Git LFS, and its file is not on this computer. */ missing?: boolean }
/**
 * `unreadable`: refused, binary files whose names say they hold secrets and LFS files that are not
 * here. `binaries`: other binary files that could not be read as text, named only.
 */
export interface Scan { hits: SecretHit[]; unreadable: Unreadable[]; binaries?: Unreadable[]; tooLarge?: boolean }

/** A binary file that cannot be read as text: refused when its name says it holds secrets, else named. */
export function cannotRead(scan: Scan, item: Unreadable): void {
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

/** git log -p read for each commit: records that start with \x01 and the commit's id, each followed by its patch. */
export function commitsHits(text: string): SecretHit[] {
  const hits: SecretHit[] = [];
  for (const record of text.split("\x01").filter(Boolean)) {
    const commit = record.slice(0, 40);
    for (const hit of secretsInPatch(record.slice(40))) hits.push({ ...hit, commit });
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
const TOKEN_SHAPE = /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|xox[abposre]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|(?:rk|pk|sk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/=]{16,}|hf_[A-Za-z0-9]{30,}|lin_api_[A-Za-z0-9]{32,}|xapp-\d-[A-Za-z0-9-]{30,}|hv[sbr]\.[A-Za-z0-9_-]{24,}|gl(?:rt|dt)-[A-Za-z0-9_-]{20,})|-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
const tokenShaped = (text: string) => TOKEN_SHAPE.test(text) || jwtSpans(text).length > 0;

/** The prefix of a token whose shape says what it is, and what follows it. */
const TOKEN_PREFIX = /^(?:gh[pousr]_|github_pat_|glpat-|gl(?:rt|dt)-|npm_|xox[abposre]-|AKIA|ASIA|AIza|sk-(?:ant-|proj-|live-|test-)?|(?:rk|pk|sk)_(?:live|test)_|whsec_|hf_|lin_api_|xapp-\d-|hv[sbr]\.)(.+)$/;

/**
 * A token's prefix with a placeholder after it, as a template of settings (.env.example) writes
 * it: sk_test_xxxxxxxx, ghp_<your-token>, sk-proj-your-key-here, AKIAIOSFODNN7EXAMPLE. A key of
 * random characters mixes small and capital letters and digits; one that does is taken for real,
 * whatever words are in it.
 */
function placeholderToken(text: string): boolean {
  const rest = TOKEN_PREFIX.exec(closersOff(text.replace(/^[rbuf@$]{0,2}["'`]/i, "").replace(/["'`]+(?=[;,)\]}]*$)/, "")))?.[1];
  // One word, holding no other token: "sk_test_xxxx sk_live_<a real key>" is a key.
  if (!rest || /\s/.test(rest) || tokenShaped(rest) || !placeholderValue(rest)) return false;
  return !(/[a-z]/.test(rest) && /[A-Z]/.test(rest) && /\d/.test(rest));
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
 * Scripts and build files whose settings are written as the environment's (password=x, ENV
 * DB_PASSWORD x, PASSWORD := x): a bare word set there is the value itself, as in a settings file,
 * while what the shell puts in ($X, $(cmd), `cmd`, %X%) or a PowerShell command is not.
 */
const SHELL_FILE = /(?:^|[\\/])(?:[^\\/]*\.(?:sh|bash|zsh|ksh|fish|bat|cmd|ps1|psm1|mk|mak|dockerfile)|Makefile|GNUmakefile|makefile|Dockerfile(?:\.[\w.-]*)?|Containerfile(?:\.[\w.-]*)?|\.envrc|\.bashrc|\.zshrc|\.profile|\.bash_profile)$/i;

/**
 * How a file's values are read: code (false), settings (true), YAML settings ("yaml"), where a
 * value that starts with "!" is a tag (!vault, !Ref), not the value itself, or a script ("shell").
 */
export type FileKind = boolean | "yaml" | "shell";

function fileKind(file: string): FileKind {
  if (SHELL_FILE.test(file)) return "shell";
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
  // npm's token set from the command line: npm config set //registry/:_authToken x.
  /(?:^|[\s"'/:])_authToken[ \t]+["']?$/,
];

/** A dotted setting (spring.datasource.password=): the name, and what stands between it and the value. */
const DOTTED_SETTING = /^\s*(?:[\w-]+\.)+([\w-]+)(\s*)[=:]\s*$/;

/**
 * Whether `before` ends in a dotted setting the value is written into. A name as code writes it
 * (`name`) is taken for a variable when the equals sign has a space before it or the name is the
 * field's own (self.api_key = api_key, this.apiKey=apiKey;, client.APIKey = apiKey): that is a
 * field set from a variable in code, not a setting.
 */
function dottedSetting(before: string, bare: string, name: boolean): boolean {
  const found = DOTTED_SETTING.exec(before);
  if (!found) return false;
  if (!name) return true;
  const plain = (word: string) => word.toLowerCase().replace(/[_-]/g, "");
  return !(found[2] || plain(found[1]!) === plain(bare.replace(/!$/, "")));
}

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

/**
 * A string at the start of `text` as code writes it: in quotes or backquotes, perhaps with a prefix
 * (Python's b"", r"", f"", rb""; C#'s @"" and $""), in three quotes, or as Rust's r#"..."#. `inner` is
 * what stands between the quotes; `said`, that without the values put into it (${x}, and {x} in an
 * f-string or $""). Undefined when it does not start with one.
 */
function quotedString(text: string): { inner: string; said: string } | undefined {
  const raw = /^r(#{1,4})"([\s\S]*?)"\1(?!#)/.exec(text);
  if (raw) return { inner: raw[2]!, said: raw[2]! };
  const prefix = /^(?:[rbuf]{1,2}|[@$]{1,2})(?=["'])/i.exec(text)?.[0] ?? "";
  const body = text.slice(prefix.length);
  const plain = /^("""|''')([\s\S]*?)\1/.exec(body) ?? /^(["'`])([\s\S]*?)\1/.exec(body);
  if (!plain) return undefined;
  const inner = plain[2]!;
  const interpolates = plain[1] === "`" ? /\$\{[^}]*\}/g : /[f$]/i.test(prefix) ? /\{[^{}]*\}/g : undefined;
  return { inner, said: interpolates ? inner.replace(interpolates, "") : inner };
}

/** The name a value is set to, read back from the text before it (TOKEN_KEY in `const TOKEN_KEY = `): at most 100 characters of it. */
function nameBefore(before: string): string {
  let end = before.length;
  while (end > 0 && " \t".includes(before[end - 1]!)) end--;
  let ops = 0;
  while (end > 0 && ops < 3 && "=:<-?+".includes(before[end - 1]!)) { end--; ops++; }
  while (end > 0 && " \t".includes(before[end - 1]!)) end--;
  if (before[end - 1] === "]") end--;
  if (before[end - 1] === '"' || before[end - 1] === "'") end--;
  let start = end;
  while (start > 0 && end - start < 100 && /[\w$-]/.test(before[start - 1]!)) start--;
  return before.slice(start, end);
}

/** The words before "key" in a name that says where a token is kept, not the key itself: TOKEN_KEY, tokenStorageKey, PASSWORD_KEY, sessionKey. */
const SLOT_WORDS = new Set(["token", "tokens", "password", "passwd", "pwd", "pass", "cookie", "header", "field", "name", "item", "cache", "local", "jwt", "csrf", "refresh", "user", "session", "auth"]);
/** What a place a token is kept is called: lower-case words joined by _ . - or : (auth_token, app.session.token). */
const SLOT_VALUE = /^[a-z]+\d{0,2}(?:[_.:-][a-z]+\d{0,2}){0,10}$/;

/** Whether a name says where a secret is kept (TOKEN_KEY, tokenStorageKey) rather than being a key (API_KEY, secretKey, STORAGE_KEY). */
function slotName(name: string): boolean {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length < 2 || words.at(-1) !== "key") return false;
  const before = words.at(-2)!;
  if (before === "storage") return words.length >= 3 && SLOT_WORDS.has(words.at(-3)!);
  return SLOT_WORDS.has(before);
}

/** The end of `before` from its last space, quote or angle bracket on: where an address it ends in begins. At most 300 characters. */
function lastWord(before: string): string {
  let start = before.length;
  while (start > 0 && before.length - start < 300 && !" \t\r\n'\"<>".includes(before[start - 1]!)) start--;
  return before.slice(start);
}

/**
 * `text` without the closing marks at its end (;,)]}), taken off one by one: a long run of them is
 * read once. A backquote too, as Markdown closes code with it, and the marks of a sentence after it
 * (a value in prose, then "):" or "`).").
 */
function closersOff(text: string): string {
  let end = text.length;
  while (end > 0 && ";,)]}`.:".includes(text[end - 1]!)) end--;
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
  // A template's placeholder in a token's shape (sk_test_xxxxxxxx) is no token.
  if (tokenShaped(text)) return !placeholderToken(text);
  // Only the end of what stands before is read: that is where it says how the value is written.
  if (before.length > BEFORE) before = before.slice(-BEFORE);
  // The password of an address (scheme://user:password@host): redact() hid only the password.
  if (before.includes("://") && /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/?#'"<>@]*:?$/i.test(lastWord(before))) return !placeholderValue(text);
  // The password of a Go or MySQL address without a scheme (user:password@tcp(host)/db).
  if (around && /^\[redacted\]@(?:tcp|udp|unix)\(/.test(around.text.slice(around.at, around.at + 20)) && /[\w.-]:$/.test(before)) return !placeholderValue(text);
  if (SEALED.test(text.replace(/^[rbuf@$]{0,2}["'`]/i, ""))) return false;
  // A string named as a type in TypeScript is no value: type Token = 'access' | 'refresh'.
  if (!settings && before.includes("type") && TYPE_ALIAS.test(before.slice(-300))) return false;
  // In a script, backquotes run a command: what it prints is not written here.
  if (settings === "shell" && text.startsWith("`")) return false;
  const quoted = quotedString(text);
  if (quoted) {
    const { inner, said } = quoted;
    // A template is judged by what it says besides the values put into it, and a header's scheme
    // before them (`Bearer ${token}`).
    if (said !== inner) {
      const rest = said.trim().replace(/^(?:bearer|basic|token|digest)\s+/i, "");
      return rest.length >= 8 && !placeholderValue(rest) && !/\s/.test(rest);
    }
    // The name of a place a token is kept (TOKEN_KEY = "auth_token"), not the token.
    if (slotName(nameBefore(before)) && SLOT_VALUE.test(inner)) return false;
    // A header's scheme alone, the token added after it ("Bearer " + token), and a package's version.
    if (/^\s*(?:bearer|basic|token|digest)\s*$/i.test(inner) || dependencyValue(inner)) return false;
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
  // In a triple-quoted value over several lines, a line that is one word is the value itself, and
  // one with spaces in it is text (a docstring's, a message's).
  if (around && inTripleQuotes(around.text, around.at)) return !/\s/.test(bare) && !CODE_NAME.test(bare);
  // In YAML a value that starts with "!" is a tag (password: !vault |), and the value comes after it.
  if (settings === "yaml" && /^!{1,2}[A-Za-z][\w.:/-]*$/.test(bare)) return false;
  if (settings && ENV_CALL.test(bare)) return false;
  // In a script, what the shell puts in is no value written here: $X, $(cmd), `cmd`, %1, !X!, a
  // PowerShell command or expression.
  if (settings === "shell" && (/^[$`%!@([{]/.test(bare) || CMDLET.test(bare))) return false;
  // A settings file holds no code: whatever is left is the value itself.
  if (settings) return true;
  // A call or an index: what comes before the bracket is a name or a chain of them.
  if (/^[A-Za-z_$@][\w$]*(?:(?:\?\.|\.|::|->)[A-Za-z_$][\w$]*)*\s*[([{<]/.test(bare) || /^[([{]/.test(bare)) return false;
  if (MEMBER_CHAIN.test(bare)) return false;
  // A name made less or more (!valid, count++): code.
  if (/^!{1,2}[A-Za-z_$][\w$.]*$|^[A-Za-z_$][\w$.]*(?:\+\+|--)$/.test(bare)) return false;
  // A name after a name in the environment's style, as code sets it (an object's key with a colon,
  // a constant with spaces around its equals sign): a variable. Written together with no spaces, as a
  // .env file writes it, it is the value.
  const name = CODE_NAME.test(bare) || CODE_WORDS.test(bare);
  if (name && /(?:^|[^\w.])[A-Z][A-Z0-9_]*(?::|\s=)\s*$/.test(before)) return false;
  if (WRITTEN_HERE.some((rule) => rule.test(before)) || dottedSetting(before, bare, name)) return true;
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
    if (mark !== "[redacted]") {
      // The mark's own text written in the line (a comment that names «secret:name»): nothing was hidden there.
      if (line.slice(at, end) !== mark) return true;
      at = end + next.length;
      marked += mark.length + next.length;
      continue;
    }
    const before = hidden.slice(Math.max(0, marked - BEFORE), marked);
    if (literalSecret(line.slice(at, end), before, settings, { text: context, at: lead.length + marked })) return true;
    at = end + next.length;
    marked += mark.length + next.length;
  }
  return false;
}

/**
 * Whether the place `at` in a redacted text starts a line inside a triple-quoted value that a
 * secret's name is set to, as hideTripleQuoted leaves it: the lines back to the one that opens it
 * (ending in the quotes) hold only hidden parts. Reads at most what LEAD keeps.
 */
function inTripleQuotes(text: string, at: number): boolean {
  // Only an indent stands before it on its line.
  let lineStart = at;
  while (lineStart > 0 && (text[lineStart - 1] === " " || text[lineStart - 1] === "\t")) lineStart--;
  if (lineStart > 0 && text[lineStart - 1] !== "\n") return false;
  for (let end = lineStart - 1; end > 0;) {
    let start = end;
    while (start > 0 && text[start - 1] !== "\n") start--;
    const line = text.slice(start, end).replace(/\r$/, "").trim();
    if (/(?:=|:)\s*(?:[rbuRBU]{1,2})?(?:"""|''')$/.test(line)) return true;
    if (line && line !== "[redacted]") return false;
    end = start - 1;
  }
  return false;
}

/** Whether a text (a message, a file's bytes read as text) holds a secret written into it. `file` names the file it is, when it is one. */
export function holdsSecret(text: string, file = ""): boolean {
  // A long text is read as a patch's lines are, a part at a time: redact() reads only so much at once.
  if (text.length > SCAN_PART) {
    const all = text.split("\n");
    return secretLines(all, all.map((_, at) => at + 1), file).length > 0;
  }
  const kind = fileKind(file);
  const hidden = redact(text);
  if (hidden === text) return false;
  const before = text.split("\n");
  const after = hidden.split("\n");
  if (after.length !== before.length) return true;
  return before.some((line, at) => after[at] !== line && lineLeaks(line, after[at]!, kind, leadOf(after, at)));
}

/** Pictures, sounds, films and fonts: binary files whose kind says they hold no settings. */
export const MEDIA = /\.(?:png|jpe?g|gif|webp|bmp|ico|cur|tiff?|avif|heic|heif|psd|xcf|mp3|wav|ogg|oga|flac|m4a|aac|opus|mid|midi|mp4|m4v|mov|avi|mkv|webm|wmv|woff2?|ttf|otf|eot)$/i;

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
export function bytesHoldSecret(bytes: Uint8Array, file: string): boolean {
  const text = new TextDecoder("latin1").decode(bytes);
  for (let at = 0; at < text.length; at += 60_000) {
    const part = text.slice(Math.max(at - 4000, 0), at + 60_000);
    if (holdsSecret(part, file)) return true;
  }
  return false;
}

/** A file's blob after a change, and the blobs it was compared with: one before, or each parent's for a merge. */
export interface BlobChange { file: string; before: string[]; after: string; commit?: string }

/** The object a Git LFS pointer names (its sha256), when a blob is one. */
export function lfsPointer(bytes: Uint8Array): string | undefined {
  if (bytes.length > 1024) return undefined;
  const text = new TextDecoder().decode(bytes);
  if (!/^version https:\/\/(?:git-lfs\.github\.com|hawser\.github\.com)\/spec\/v1\r?\n/.test(text)) return undefined;
  return /^oid sha256:([0-9a-f]{64})\r?$/m.exec(text)?.[1];
}

/**
 * One file as a change leaves it, looked through: UTF-16 text by the lines it adds, other binary
 * bytes as they are, and text (from an LFS file) by the lines it adds. Plain text is read in the
 * patch instead, so it is left alone here (`patched`).
 */
export function lookThrough(scan: Scan, change: BlobChange, after: Uint8Array, befores: Uint8Array[], patched: boolean): void {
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
