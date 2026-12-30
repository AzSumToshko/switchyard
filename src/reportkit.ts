// What a report says about the work besides its diff, worked out from what the agent was asked,
// what it changed, the commands it ran and what it wrote at the end: the kind of work, the links
// it left (a deployed site, a release, a pull request, a dev server), the exact places each file
// changed, what a deploy put where, and the secrets that must never reach a report.
//
// Everything here is plain functions over text, so each can be tested on its own and none can fail
// a report: the report calls them inside its parts, which catch anything that goes wrong.

export type WorkKind = "feature" | "bugfix" | "deploy" | "refactor" | "docs" | "other";
export const WORK_KINDS: WorkKind[] = ["feature", "bugfix", "deploy", "refactor", "docs", "other"];

/** A link the work left behind. "live" is something deployed that people can open now. */
export interface ReportLink {
  url: string;
  label: string;
  kind: "live" | "release" | "pr" | "preview" | "other" | "commit";
  /** Where it was found: the agent's last message, a deploy command's output, another command. */
  from: string;
}

/** One stretch of lines a file changed, as line numbers in the file after the change. */
export interface ReportLocation {
  path: string;
  start: number;
  end: number;
  added: number;
  removed: number;
}

/** A command the agent ran, with how it went. */
export interface CommandRun {
  id?: string;
  command: string;
  output: string;
  exitCode?: number;
  status?: string;
  at: number;
  durationMs?: number;
}

export interface NotableCommand {
  command: string;
  outcome: "passed" | "failed" | "unknown";
  kind: "deploy" | "release" | "push" | "pr" | "server";
  output?: string;
}

export interface DeployFacts {
  version?: string;
  tags: string[];
  /** Where it went: platforms and servers, in words ("Vercel", "server home"). */
  where: string[];
  /** Steps that show it is live. */
  check: string[];
}

/**
 * The most of a text redact() reads; the rest is left out. redact() runs where it is called, on the
 * daemon's own thread too, so this keeps the slowest text it can be given under a second or so.
 */
const MAX_SECRET_SCAN = 2_000_000;

// ---------------- secrets ----------------

/**
 * Hides values known exactly, whatever they look like: the user's stored secrets (src/toolbox/secrets),
 * the keys of the user's own model servers (src/custom.ts). Each source keeps one place under its own
 * name, so one registering again replaces only what it gave before.
 */
const knownSources = new Map<string, (text: string) => string>();
const hideKnown = (text: string): string => {
  for (const fn of knownSources.values()) text = fn(text);
  return text;
};
export function hideAlso(fn: (text: string) => string, source = "secrets"): void {
  knownSources.set(source, fn);
}

/** A value known exactly, with the name it is hidden under («secret:name»), or none for "[redacted]". */
export interface KnownValue { name?: string; value: string }
const knownLists = new Map<string, () => KnownValue[]>();

/**
 * The values a source hides (hideAlso), given as they are, for the commit scan's worker: a worker
 * shares none of the daemon's state, so it is told them with each job and hides them as `source` does.
 */
export function shareKnown(source: string, values: () => KnownValue[]): void {
  knownLists.set(source, values);
}

/** Every source's values (shareKnown). */
export function knownValues(): { source: string; values: KnownValue[] }[] {
  return [...knownLists].map(([source, values]) => ({ source, values: values() }));
}

/** Tokens whose shape alone says what they are. */
const TOKEN_SHAPES = new RegExp(String.raw`\b(?:` + [
  String.raw`gh[pousr]_[A-Za-z0-9]{20,}`, String.raw`github_pat_[A-Za-z0-9_]{20,}`, String.raw`glpat-[A-Za-z0-9_-]{16,}`, String.raw`npm_[A-Za-z0-9]{30,}`,
  String.raw`xox[abposre]-[A-Za-z0-9-]{10,}`, String.raw`(?:AKIA|ASIA)[0-9A-Z]{16}`, String.raw`AIza[0-9A-Za-z_-]{30,}`,
  String.raw`sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}`, String.raw`(?:rk|pk|sk)_(?:live|test)_[A-Za-z0-9]{16,}`, String.raw`whsec_[A-Za-z0-9+/=]{16,}`,
  String.raw`hf_[A-Za-z0-9]{30,}`, String.raw`tskey-[A-Za-z0-9-]{16,}`, String.raw`SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`,
  String.raw`ya29\.[A-Za-z0-9_-]{20,}`, String.raw`GOCSPX-[A-Za-z0-9_-]{20,}`, String.raw`1\/\/0[A-Za-z0-9_-]{30,}`,
  String.raw`pypi-[A-Za-z0-9_-]{50,}`, String.raw`dop_v1_[a-f0-9]{40,}`, String.raw`shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}`, String.raw`dckr_pat_[A-Za-z0-9_-]{20,}`,
  // Linear's API keys, Slack's app-level tokens, HashiCorp Vault's tokens, GitLab's runner and deploy tokens.
  String.raw`lin_api_[A-Za-z0-9]{32,}`, String.raw`xapp-\d-[A-Za-z0-9-]{30,}`, String.raw`hv[sbr]\.[A-Za-z0-9_-]{24,}`, String.raw`gl(?:rt|dt)-[A-Za-z0-9_-]{20,}`,
].join("|") + ")", "g");

/**
 * A name that says it holds a secret. Found by its keyword, wherever it sits in the name (db_password,
 * clientSecret); the name before it stays as it is. Starting at the keyword rather than at the name
 * keeps a long run of short words from costing time.
 */
const SECRET_NAME =
  // What the name says it holds.
  String.raw`(?:token|secret|password|passwd|passphrase|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|auth[_-]?token` +
  String.raw`|(?:account|shared[_-]?access|access|secret|signing|master|encryption|subscription|storage|license)[_-]?key|shared[_-]?access[_-]?signature` +
  // Short names only as a whole part of the name (pwd, db_pass), so "bypass" and "passed" stay.
  String.raw`|(?<![A-Za-z])(?:pwd|pass)(?![a-z]))(?<!«[A-Za-z0-9_-]{0,80})` +
  // What may follow it: secretKey, aws_secret_access_key, password_hash, token2.
  // Rails' secret_key_base.
  String.raw`(?:[_-]?(?:access[_-]?)?key|[_-]?(?:value|str|string|hash|b64|base64|plain|raw|text|data|base)|\d{1,2})?`;

/**
 * Where a name of SECRET_NAME may begin: one of the words it begins with. The patterns built from
 * SECRET_NAME are tried only at these places (atKeywords): tried at every place of a text, their
 * many alternatives cost about a second a megabyte even on plain prose.
 */
const SECRET_KEYWORD = /token|secret|pass|pwd|api|access|refresh|client|private|auth|account|shared|signing|master|encryption|subscription|storage|license/gi;

/**
 * `text` with each match of `sticky` (a pattern with the "y" flag that begins with a name of
 * SECRET_NAME) replaced by what `replace` gives for it, tried only where SECRET_KEYWORD finds a
 * word it may begin with; after a match, from its end on, as String.replace would go.
 */
function atKeywords(text: string, sticky: RegExp, replace: (match: RegExpExecArray, whole: string) => string, needsEquals = false): string {
  const out: string[] = [];
  let copied = 0;
  const keywords = new RegExp(SECRET_KEYWORD.source, "gi");
  const near = nearOperator(text);
  const typed = nearOperator(text, true);
  // The next "=" and the next line break from some place on, looked up again only once passed.
  let equals = -1;
  let lineEnd = -1;
  for (let found = keywords.exec(text); found; found = keywords.exec(text)) {
    if (!near(found.index)) continue;
    if (needsEquals) {
      if (!typed(found.index)) continue;
      // TYPED_SECRET sets its value with "=" on the name's line, at most a few hundred characters on.
      if (equals < found.index) equals = text.indexOf("=", found.index);
      if (lineEnd < found.index) {
        lineEnd = text.indexOf("\n", found.index);
        if (lineEnd < 0) lineEnd = text.length;
      }
      if (equals < 0) break;
      if (lineEnd < equals || equals - found.index > 400) continue;
    }
    sticky.lastIndex = found.index;
    const match = sticky.exec(text);
    if (!match || !match[0]) {
      keywords.lastIndex = found.index + 1;
      continue;
    }
    out.push(text.slice(copied, match.index), replace(match, text));
    copied = match.index + match[0].length;
    keywords.lastIndex = Math.max(copied, found.index + 1);
  }
  if (!out.length) return text;
  out.push(text.slice(copied));
  return out.join("");
}

/** A letter, digit, "_" or "-": what a name of SECRET_NAME is made of. */
function nameCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95 || code === 45;
}

/**
 * For a text, a test of whether the name that a keyword at some place is part of (a run of
 * letters, digits, "_" and "-") is followed by what sets a value: a quote or "]" perhaps, spaces,
 * then "=", ":", "<", "(", "?", "+" or "|". Every pattern built from SECRET_NAME needs one, so a
 * keyword without it is passed over at once. Places are asked in order; a run is read once, for
 * the first keyword in it, so the whole costs the length of the text.
 */
function nearOperator(text: string, typed = false): (at: number) => boolean {
  let runEnd = -1;
  let verdict = false;
  return (at: number) => {
    if (at < runEnd) return verdict;
    let end = at;
    while (end < text.length && nameCode(text.charCodeAt(end))) end++;
    runEnd = end;
    if (text[end] === '"' || text[end] === "'") end++;
    if (text[end] === "]") end++;
    const limit = end + 200;
    while (end < text.length && end < limit && /\s/.test(text[end]!)) end++;
    verdict = end < text.length && "=:<(?+|".includes(text[end]!);
    // With `typed`, a type is named after a ":" (password: str = "x").
    if (typed && verdict) {
      verdict = text[end] === ":";
      end++;
      const reach = end + 200;
      while (end < text.length && end < reach && /\s/.test(text[end]!)) end++;
      verdict &&= /[A-Za-z_]/.test(text[end] ?? "");
    }
    return verdict;
  };
}

/**
 * A quoted value as code writes it: with a prefix (Python's b"", r"", f"", rb""; C#'s @"" and $""),
 * in three quotes ("""x"""), as Rust's raw r#"x"#, or a template in backquotes. Each alternative
 * reads a character one way only.
 */
const QUOTED_CODE = String.raw`(?:[rbuf]{1,2}|[@$]{1,2})?"""(?:[^"\n]|"(?!""))+"""|(?:[rbuf]{1,2})?'''(?:[^'\n]|'(?!''))+'''|r#{1,3}"[^"\n]+"#{1,3}|(?:[rbuf]{1,2}|[@$]{1,2})?"[^"\n]{3,}"|(?:[rbuf]{1,2})?'[^'\n]{3,}'|` + "`[^`\\n]{3,}`";

/**
 * A setting named like a secret, in code, JSON, ini files and connection strings: set with ":" or
 * "=", Ruby's "=>", R's "<-", ":=" and "?=" (Make, Go), also as an index (os.environ['API_KEY'] = x).
 */
const CODE_SECRET = new RegExp(String.raw`(` + SECRET_NAME + String.raw`(?:["']\]?)?\s*(?:=>|<-|::=|:=|\?=|\+=|[:=])\s*)(` + QUOTED_CODE + String.raw`|[^\s"'` + "`" + String.raw`,&}\n]{3,})`, "iy");

/**
 * A secret set with its type named first, as Python and TypeScript write it: password: str = "x",
 * token: Optional[str] = "x", apiKey: string = "x". The type alone would pass for a declaration.
 */
const TYPED_SECRET = new RegExp(String.raw`(` + SECRET_NAME + String.raw`["']?\s*:\s*[A-Za-z_][\w.]{0,60}(?:\[[^\]\n]{0,80}\]|<[^>\n]{0,80}>)?(?:\s*\|\s*[A-Za-z_][\w.]{0,30})?\s*=(?![=>])\s*)(?!\[redacted\])(` + QUOTED_CODE + String.raw`|"[^"\n]*"|'[^'\n]*'|[^\s"'` + "`" + String.raw`,;)\n]+)`, "iy");

/**
 * In a "headers" object: a header's name and its quoted value. Whether the name says it holds a
 * secret is asked of the name once it is found: looking for the word inside the pattern made a long
 * name full of such words cost its length squared.
 */
const HEADER_SECRET = /((?<=[{,\s]|^)(["']?)([\w-]{1,128})\2\s*:\s*)("[^"\n]*"|'[^'\n]*'|`[^`\n]*`)/g;
const HEADER_SECRET_NAME = /auth|token|key|secret|cookie|session/i;

/** A letter of base64url, as a JSON web token is written: A-Z, a-z, 0-9, "_" and "-". */
function base64urlChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}

/**
 * Where the JSON web tokens of a text are: a header and claims that each start with "eyJ" and hold
 * eight letters more, then a dot and an optional signature. The header starts where a run of its
 * letters starts, or just after a "-" or "_" in one (x-eyJ..., a_eyJ...), as a header's name may stand glued before
 * it. Written by hand rather than as a pattern: it looks for ".eyJ" and reads the runs on either
 * side of it, so each letter is read at most a few times and a long run of "eyJ-" costs its length.
 */
export function jwtSpans(text: string): { from: number; to: number }[] {
  const spans: { from: number; to: number }[] = [];
  let at = 0;
  for (;;) {
    const dot = text.indexOf(".eyJ", at);
    if (dot < 0) return spans;
    let end = dot + 4;
    while (end < text.length && base64urlChar(text.charCodeAt(end))) end++;
    let start = dot;
    while (start > at && base64urlChar(text.charCodeAt(start - 1))) start--;
    let from = -1;
    if (end - dot - 4 >= 8 && text[end] === ".") {
      for (let place = start; place + 11 <= dot; place++) {
        if ((place === start || text.charCodeAt(place - 1) === 45 || text.charCodeAt(place - 1) === 95) && text.startsWith("eyJ", place)) { from = place; break; }
      }
    }
    if (from < 0) { at = dot + 1; continue; }
    let to = end + 1;
    while (to < text.length && base64urlChar(text.charCodeAt(to))) to++;
    spans.push({ from, to });
    at = to;
  }
}

/** A text with its JSON web tokens replaced by `hidden`. */
function hideJwts(text: string, hidden: string): string {
  const spans = jwtSpans(text);
  if (!spans.length) return text;
  let out = "";
  let at = 0;
  for (const span of spans) { out += text.slice(at, span.from) + hidden; at = span.to; }
  return out + text.slice(at);
}

/** Redaction works on pieces about this long, so no input, however shaped, costs more than its length. */
const REDACT_CHUNK = 64_000;
const HIDDEN = "[redacted]";

// A value after a secret's name that says what the setting is rather than holding it: a type in
// code (password: string;), a reference to elsewhere (${DB_PASSWORD}, %TOKEN%), a yes or a no.
// A capitalised name counts as a type (SecretStr;) only without digits: Hunter2; and Abc123) are
// values, except the types whose names carry their size (Int32, Uint8Array, Float64).
const TYPE_VALUE = /^(?:(?:string|number|boolean|bigint|symbol|any|unknown|undefined|null|void|never|object|str|int|float|bool|bytes|none|nil)(?:\[\])?[;,)]?|(?:[A-Z][A-Za-z_.]*|(?:Big)?U?[Ii]nt(?:8|16|32|64|128)(?:Clamped)?(?:Array)?|Float(?:16|32|64)(?:Array)?)[;,)]|[A-Za-z_][\w.]*(?:<[^>\n]*>|\[\])+[;,)]?)$/;
// One capitalised word of letters alone before a ";" or ",": a type only when it is a word types are
// named with (password: Password; token: Secret,). Any other (password: Abcdefgh;) is a value.
const WORD_VALUE = /^([A-Z][a-z]+)[;,]$/;
const TYPE_WORDS = new Set([
  "Secret", "String", "Str", "Text", "Token", "Key", "Password", "Passphrase", "Credential", "Credentials", "Bytes", "Byte", "Buffer", "Blob",
  "Any", "Object", "Value", "Hash", "Data", "Field", "Number", "Boolean", "Bool", "Integer", "Int", "Float", "Double", "Long", "Short", "Char",
  "Date", "Time", "Url", "Uri", "Path", "File", "Optional", "Option", "None", "Null", "Unknown", "Void", "Never", "Symbol", "Record", "Map",
  "Dict", "List", "Array", "Set", "Tuple", "Type", "Enum", "Self", "Required", "Literal", "Union", "Final", "Sensitive", "Masked", "Hidden",
  "Encrypted", "Secure", "Protected", "Redacted", "Opaque", "Plain", "Raw", "Jwt", "Uuid", "Guid", "Vec", "Box", "Arc", "Rc", "Cow", "Zeroizing",
]);
const REFERENCE_VALUE = /^["']?(?:\$\{?[A-Za-z_]\w*(?::?-[^}]*)?\}?|%[A-Za-z_]\w*%|\$env:[A-Za-z_]\w*)["']?[;,]?$|^["']?\$\{\{/i;
/**
 * Code that reads the value from elsewhere: a call (nextToken(), z.string().min(8), os.Getenv(),
 * PowerShell's [guid]::NewGuid()), an index (tokens[0]), or a member of something code keeps its
 * settings in (process.env.SECRET, self.password). A dotted value under another first name may be
 * a password with dots in it.
 */
const CALL_VALUE = /^(?:\[[A-Za-z_][\w.]{0,80}\]::)?[A-Za-z_$][\w$]{0,80}(?:(?:\?\.|\.|::|->)[A-Za-z_$][\w$]{0,80}){0,10}\(/;
const INDEX_VALUE = /^[A-Za-z_$][\w$]{0,80}(?:\.[A-Za-z_$][\w$]{0,80}){0,10}\[[^\]\n]{0,80}\][;,)]*$/;
const CODE_ROOTS = "process|os|self|this|config|cfg|conf|settings|env|window|document|globalThis|req|request|res|ctx|context|props|state|options|opts|args|params|secrets|vars|inputs|Environment|System|std|app|data|form|values|creds|credentials|session|store";
const MEMBER_VALUE = new RegExp(String.raw`^(?:${CODE_ROOTS})(?:(?:\?\.|\.|::|->)[A-Za-z_$][\w$]{0,80}){1,10}!?[;,)]*$`);
const FLAG_VALUE = /^["']?(?:true|false|yes|no|on|off|none|null|required|optional|enabled|disabled|\d{1,6})["']?[;,]?$/i;
// The last part of a name that says the setting is about a secret, not the secret: PASSWORD_MIN_LENGTH, TOKEN_URL, SECRET_FILE.
const ABOUT_SECRET = /_(?:MIN|MAX|MIN_LENGTH|MAX_LENGTH|LENGTH|LEN|SIZE|COUNT|TTL|EXPIRY|EXPIRES(?:_IN)?|LIFETIME|TIMEOUT|ROUNDS|ATTEMPTS|RETRIES|LIMIT|ENABLED|DISABLED|REQUIRED|POLICY|FILE|PATH|DIR|URL|URI|ENDPOINT|HOST|PORT|TYPE|MODE|PROVIDER|NAME|HEADER|FIELD|PARAM|PREFIX|ALGORITHM|ALGO|STRATEGY|SCOPE|SCOPES|AUDIENCE|ISSUER)$/;

/** Whether a value set under a secret-looking environment-style name is no secret at all. */
function plainEnvValue(name: string, value: string, next = ""): boolean {
  if (ABOUT_SECRET.test(name) || FLAG_VALUE.test(value) || REFERENCE_VALUE.test(value)) return true;
  // Git's settings given by the environment: GIT_CONFIG_KEY_0=core.fsmonitor names a setting.
  if (/^GIT_CONFIG_KEY_\d+$/.test(name)) return true;
  if (value.startsWith('"') || value.startsWith("'")) {
    // The first two quotes of three ("""): a value over several lines, which hideTripleQuoted reads.
    return (value === next.repeat(2) && (next === '"' || next === "'")) || dependencyValue(value.slice(1, -1));
  }
  // Code rather than a value: a call or an index that goes on in quotes or brackets
  // (os.environ.get("X", "default"), ENV["X"]), a pattern (/^gh[pousr]_/). The rules for code judge
  // it, and hide a default written inside it.
  return CALL_VALUE.test(value) || (next !== "" && /[([{]$/.test(value) && "\"'`([{".includes(next)) || regexLiteral(value) || dependencyValue(value);
}

// ---------------- values that are no secret whatever their name ----------------

/**
 * Whether a value is a pattern as code writes one, /.../ with its flags: /pass(?:word)?$/i. Only
 * one with a mark a path has no use for counts (/etc/secret/ is a path), or one that begins as no
 * path does (/^, /(, /[, /\), as the end of a pattern with a space in it is not read.
 */
function regexLiteral(value: string): boolean {
  if (value[0] !== "/" || value[1] === "/" || value[1] === "*") return false;
  if ("^([\\".includes(value[1] ?? "")) return true;
  let end = value.length;
  while (end > 0 && ";,)".includes(value[end - 1]!)) end--;
  while (end > 0 && "dgimsuyv".includes(value[end - 1]!)) end--;
  if (end < 3 || value[end - 1] !== "/") return false;
  return /[\\()[\]|?*+^$]/.test(value.slice(1, end - 1));
}

/** One comparator of a version range: ^1.2.3, ~0.7, >=2, 1.x, 1.0.0-beta.1. */
const COMPARATOR = /^(?:[~^]|[<>]=?|=)?v?(?:\d{1,9}|[xX*])(?:\.(?:\d{1,9}|[xX*])){0,3}(?:-[0-9A-Za-z.-]{1,40})?(?:\+[0-9A-Za-z.-]{1,40})?$/;
/** Words a manifest gives in place of a version. */
const DIST_TAGS = new Set(["latest", "next", "beta", "alpha", "canary", "rc", "nightly", "stable", "*", "x"]);

/**
 * Whether a value is a version or a range of them, as a manifest or a lock file writes a
 * dependency's: ^9.0.2, ~0.7.1, >= 0.6, 1.2.3 - 2.0.0, ^1 || ^2, 4.x, latest. A bare whole number
 * (12345678) is not one: it may be a PIN. Read a word at a time.
 */
export function versionRange(value: string): boolean {
  if (!value || value.length > 200) return false;
  if (DIST_TAGS.has(value)) return true;
  // Every range begins as a comparator does.
  if (!"~^<>=vxX*0123456789 ".includes(value[0]!)) return false;
  let marked = false;
  for (const alternative of value.split("||")) {
    const words = alternative.trim().split(/\s+/);
    if (!words[0]) return false;
    for (let at = 0; at < words.length; at++) {
      let word = words[at]!;
      // An operator apart from its version: ">= 0.6".
      if (/^(?:[<>]=?|=|[~^])$/.test(word) && at + 1 < words.length) word += words[++at]!;
      // A range between two versions: "1.2.3 - 2.0.0".
      if (word === "-" && at > 0 && at + 1 < words.length) continue;
      if (!COMPARATOR.test(word)) return false;
      if (/[.~^<>=*xX]/.test(word)) marked = true;
    }
  }
  return marked;
}

/** How long each kind of package hash is in base64, as lock files keep it. */
const INTEGRITY_LENGTH = new Map([["sha1", 28], ["sha256", 44], ["sha384", 64], ["sha512", 88]]);

/** Whether a value is a hash of a package's contents (subresource integrity): sha512-<88 base64>. Public, never a secret. */
function integrityValue(value: string): boolean {
  const dash = value.indexOf("-");
  const length = dash > 0 ? INTEGRITY_LENGTH.get(value.slice(0, dash)) : undefined;
  return length !== undefined && value.length === dash + 1 + length && /^[A-Za-z0-9+/]+={0,2}$/.test(value.slice(dash + 1));
}

/**
 * A package's name as npm writes it, in lower case: jsonwebtoken, @octokit/auth-token. Upper case is
 * left out, so a password with an "@" and a number after it (Secret@1.0) is no package.
 */
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]{0,100}\/)?[a-z0-9][a-z0-9._-]{0,200}$/;
/** Where a dependency comes from, written before it: npm:, workspace:, file:, git+https:. */
const PACKAGE_SOURCE = /^(?:npm|workspace|file|link|portal|patch|catalog|jsr|git\+(?:https?|ssh|file)|git|github|gitlab|bitbucket|https?):/;

/**
 * Whether a value says which version of a package to take, as manifests and lock files write it:
 * a version or range (versionRange), a package hash (integrityValue), a package with its version
 * (jsonwebtoken@9.0.2, @octokit/auth-token@^5), one from elsewhere (npm:x@^1, workspace:*,
 * file:../x, git+https://host/x.git#v1, a tarball's address), Gradle's and Maven's group:name:version,
 * and pnpm's version with those of its peers (9.0.2(supports-color@8.1.1)).
 */
export function dependencyValue(value: string, depth = 0): boolean {
  let text = value.trim();
  if (!text || text.length > 400 || depth > 3) return false;
  // pnpm writes the versions a package was resolved with after its own: 9.0.2(supports-color@8.1.1)(debug@4.3.4).
  for (let groups = 0; text.endsWith(")") && groups < 8; groups++) {
    const open = text.lastIndexOf("(");
    if (open <= 0 || !dependencyValue(text.slice(open + 1, -1), depth + 1)) return false;
    text = text.slice(0, open);
  }
  // Every form has a digit, a ":", an "@" or a "*" in it, or is a word in place of a version.
  if (!/[\d:@*]/.test(text)) return DIST_TAGS.has(text);
  if (versionRange(text)) return true;
  if (/\s/.test(text)) return text.split(" ").every(integrityValue);
  if (integrityValue(text)) return true;
  // Maven's and Gradle's coordinates, in lower case as they are written: io.jsonwebtoken:jjwt-api:0.12.6, jjwt-api:0.12.6.
  const colon = text.includes(":");
  if (colon && /^(?:[a-z][\w.-]{0,100}:)?[a-z][a-z0-9._-]{0,100}:v?\d{1,9}(?:\.\d{1,9}){1,3}[\w.+-]{0,40}$/.test(text)) return true;
  const at = text.indexOf("@", 1);
  if (at > 0 && PACKAGE_NAME.test(text.slice(0, at)) && dependencyValue(text.slice(at + 1), depth + 1)) return true;
  const source = colon ? PACKAGE_SOURCE.exec(text)?.[0] : undefined;
  if (!source) return false;
  const rest = text.slice(source.length);
  if (source === "npm:" || source === "jsr:") return versionRange(rest) || dependencyValue(rest, depth + 1);
  if (source === "workspace:") return /^(?:[*^~]|\.{1,2}(?:\/[\w.@/-]*)?)?$/.test(rest) || versionRange(rest);
  if (source === "file:" || source === "link:" || source === "portal:" || source === "patch:" || source === "catalog:") return true;
  // From an address: never one that carries a password (https://me:pw@host), and a web address
  // only to a package's file (.tgz) or a commit or tag (#...).
  if (/^\/\/[^/@]*:[^/@]*@/.test(rest)) return false;
  return !source.startsWith("http") || /\.tgz(?:#|$)|#[\w.^~:-]+$/.test(rest);
}

/** Small words that make a short phrase a sentence for people: "Forgot your password?". */
const LABEL_WORDS = new Set([
  "your", "the", "a", "an", "to", "of", "for", "and", "or", "is", "are", "was", "has", "have", "in", "on", "not", "no", "please", "enter",
  "with", "by", "this", "that", "be", "you", "my", "our", "new", "here", "from", "at", "it", "its", "can", "will", "must", "should", "been",
  "as", "if", "when", "show", "hide", "forgot", "reset", "change", "confirm", "invalid", "wrong", "required", "expired", "missing", "name",
]);

/** A name or a value with case and marks taken out: "API key" and api_key are both "apikey". */
function flat(text: string): string {
  let out = "";
  for (let at = 0; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if ((code >= 48 && code <= 57) || (code >= 97 && code <= 122)) out += text[at];
    else if (code >= 65 && code <= 90) out += String.fromCharCode(code + 32);
    else if (code > 127 && /[\p{L}\p{N}]/u.test(text[at]!)) out += text[at]!.toLowerCase();
  }
  return out;
}

/**
 * Whether a quoted value is a label for people rather than a secret, as a locale file or a list of
 * names keeps it: the key's own name ("password": "Password", api_key: "API key"), one capitalised
 * word that begins as the name does ("Passwort"), or a short phrase of words that reads as a sentence ("Forgot your password?",
 * "User name and password"). A phrase with no small word in it ("Correct Horse Battery Staple") may
 * be a passphrase and is not one.
 */
function labelValue(name: string, said: string): boolean {
  if (!said || said.length > 120) return false;
  // The name itself, in words: a short value of letters, digits, spaces and marks between words.
  if (said.length <= name.length + 4 && /^[\p{L}\p{N} _.-]+$/u.test(said) && flat(said) === flat(name)) return true;
  const first = said.charCodeAt(0);
  if (first < 128 && !(first >= 65 && first <= 90)) return false;
  // One capitalised word that begins as the name's last word does (password: "Passwort"); any
  // other capitalised word may be the password itself.
  const last = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).at(-1) ?? "";
  if (/^\p{Lu}\p{Ll}{2,23}$/u.test(said) && last.length >= 4 && said.toLowerCase().startsWith(last.slice(0, 4))) return true;
  if (!/^\p{Lu}/u.test(said)) return false;
  const sentence = /[.?!:…]$/.test(said);
  const words = (sentence ? said.slice(0, -1) : said).split(" ");
  if (words.length < 2 || words.length > 12 || !words.every((word) => /^[\p{L}'’-]{1,24}$/u.test(word))) return false;
  return sentence || words.some((word) => LABEL_WORDS.has(word.toLowerCase()));
}

/** The whole name a secret's keyword is part of (forgotPassword, notify_token), read back from where the keyword starts. `name` is the part from the keyword on. */
function nameAround(whole: string, from: number, name: string): string {
  let start = from;
  while (start > 0 && from - start < 120 && nameCode(whole.charCodeAt(start - 1))) start--;
  return whole.slice(start, from) + name;
}

/** `text` without the closing marks at its end (;,)]}), taken off one by one. */
function closersOff(text: string): string {
  let end = text.length;
  while (end > 0 && ";,)]}".includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

/** Programs a manifest's scripts run, as the first word of a command line. */
const COMMANDS = new Set([
  "node", "bun", "bunx", "deno", "npm", "npx", "pnpm", "yarn", "tsc", "tsx", "ts-node", "vite", "vitest", "jest", "mocha", "eslint", "prettier",
  "next", "nuxt", "astro", "webpack", "rollup", "esbuild", "cross-env", "dotenv", "concurrently", "nodemon", "rimraf", "playwright", "cypress",
  "python", "python3", "pip", "uv", "pytest", "go", "cargo", "dotnet", "docker", "git", "sh", "bash", "pwsh", "powershell", "make", "gradle", "mvn",
]);

/** Whether a quoted value is a command line: a program's name, then its arguments ("node --test token.test.js"). */
function commandLine(said: string): boolean {
  const space = said.indexOf(" ");
  return space > 0 && COMMANDS.has(said.slice(0, space));
}

/** A string value without its closing marks (;,)]}) and its quotes, with what quotes it: Python's b"" and C#'s @"" included. */
function unquote(value: string): { said: string; quoted: boolean } {
  const text = closersOff(value);
  // Its prefix: at most two of r, b, u, f (Python) or of @ and $ (C#).
  let open = 0;
  while (open < 2 && open < text.length && "rbufRBUF@$".includes(text[open]!)) open++;
  const quote = text[open];
  if (quote !== '"' && quote !== "'" && quote !== "`") open = 0;
  const mark = text[open];
  if ((mark === '"' || mark === "'" || mark === "`") && text.length - open >= 2 && text[text.length - 1] === mark) return { said: text.slice(open + 1, -1), quoted: true };
  return { said: text, quoted: false };
}

/**
 * Whether a value written after a name is its type, as a signature or a declaration names it:
 * password: string; token: Option<String>, and before the marks that close a signature and the
 * colon a return type follows (login(password: string): Promise<Session>, fun f(password: String): Boolean),
 * and one that may be null (val signingPassword: String? by project).
 */
function typeValue(value: string): boolean {
  let end = value.length;
  if (value[end - 1] === ":" && ";,)]".includes(value[end - 2] ?? "")) end--;
  const marks = end;
  while (end > 0 && marks - end < 3 && ";,)]".includes(value[end - 1]!)) end--;
  const closer = end < marks ? value[end]!.replace("]", ")") : "";
  // A type that may be null, as Kotlin, C# and Swift write it: String?, Int?.
  const nullable = value[end - 1] === "?";
  if (nullable) end--;
  // The type with the first of its closing marks, as TYPE_VALUE reads it.
  const shown = value.slice(0, end) + (closer || (nullable ? ";" : ""));
  return TYPE_VALUE.test(shown) && TYPE_WORDS.has(WORD_VALUE.exec(shown)?.[1] ?? "Type");
}

/**
 * Whether a value set under a secret-looking name in code, JSON or ini style is no secret at all.
 * `whole`, `from` and `to`, when given, are the text and where the name and value stand in it.
 */
function plainCodeValue(head: string, value: string, before: string, whole = "", from = 0, to = 0): boolean {
  const separator = /(?:=>|<-|:=|[:=])\s*$/.exec(head)?.[0] ?? "";
  const name = head.replace(/["']?\s*(?:=>|<-|:=|[:=])\s*$/, "");
  // A type, in TypeScript, Python, Rust or Kotlin: password: string; token: Option<String>.
  if (separator.startsWith(":") && typeValue(value)) return true;
  // Also as a default in a signature, before its closing bracket: def login(user, password=None):
  if (REFERENCE_VALUE.test(value) || /^["']?(?:true|false|null|none|nil|undefined)["']?[;,)\]:]{0,3}$/i.test(value)) return true;
  // Code that reads the value from elsewhere (CALL_VALUE): not where the value is written.
  if (CALL_VALUE.test(value) || INDEX_VALUE.test(value) || MEMBER_VALUE.test(value) || regexLiteral(value)) return true;
  // A test runner's verdict (--- PASS: TestX, PASS: 12 tests), not a password: an upper-case PASS with a colon.
  if (/^PASS$/.test(name) && separator.startsWith(":") && /^\s?$/.test(before)) return true;
  // A command-line flag's name, as text that lists them says it (secret: --token, --db-password).
  if (value.startsWith("--") && /^--[A-Za-z][\w-]{0,80}[;,)]?$/.test(value)) return true;
  // The shell's working folder: PWD=/home/me, PWD=C:\work. A password set under PWD is not a path.
  if (/^pwd$/i.test(name) && /^["']?(?:[A-Za-z]:[\\/]|[\\/~])/.test(value)) return true;
  // In YAML, the next line's key under a name with nothing after it: a mapping, not a value
  // ('@octokit/auth-token':\n  specifier: ^5.1.1).
  if (head.includes("\n") && value.endsWith(":") && /\n\s*$/.test(head) && /^[\w.'"@/-]{1,120}:$/.test(value)) return true;
  const { said, quoted } = unquote(value);
  // A dependency's version in a manifest or a lock file ("jsonwebtoken": "^9.0.2"), a header's
  // scheme alone ("Bearer "), and a command a manifest runs ("test:token": "node --test token.test.js").
  if (dependencyValue(said) || (!quoted && dependencyValue(value)) || (quoted && (/^\s*(?:bearer|basic|token|digest)\s*$/i.test(said) || commandLine(said)))) return true;
  if (whole) {
    const full = nameAround(whole, from, name.replace(/["'\]]+$/, ""));
    // A label for people: "password": "Password", forgotPassword: "Forgot your password?", and unquoted in YAML (password: Password).
    if (quoted ? labelValue(full, said) : /^[A-Z]/.test(said) && flat(said) === flat(full)) return true;
    // .NET's public key token names an assembly's signer, in public: publicKeyToken="cc7b13ffcd2ddd51".
    if ((said.length === 16 || said.length === 4) && /^(?:[0-9a-f]{16}|null)$/i.test(said) && /publickeytoken$/i.test(full)) return true;
    // A name in quotes after "?" is one of a choice's values, not a key: part === "username" ? "password" : "username".
    let back = from - 1;
    if (whole[back] === '"' || whole[back] === "'") {
      back--;
      while (back > 0 && from - back < 40 && (whole[back] === " " || whole[back] === "\t")) back--;
      if (whole[back] === "?") return true;
    }
  }
  // A message that names a token, as an error says it (Error: token: unexpected EOF): a label stands
  // before the name on its line, and the value is a word with more words after it.
  if (whole && separator.startsWith(":") && /^[a-z]+$/.test(value)) {
    let lineStart = from;
    while (lineStart > 0 && from - lineStart < 200 && whole[lineStart - 1] !== "\n") lineStart--;
    if (/\w:[ \t]+$/.test(whole.slice(lineStart, from)) && /^[ \t]+[A-Za-z]/.test(whole.slice(to, to + 4))) return true;
  }
  return false;
}

/**
 * Whether text may be cut at `at` without parting a secret's name from its value: not right after
 * a ":", "=", "=>", "<-" or ",", a "Bearer", a "--flag" or "-p", and not right before a ":" or "=".
 * Only a short stretch on each side is read, so each place tried costs the same.
 */
function cuttable(text: string, at: number, start: number): boolean {
  const before = text.slice(Math.max(start, at - 48), at);
  if (/(?:[=:,\\>]|<-|\b(?:bearer|basic|token|digest)|(?:^|\s)--?[A-Za-z][\w-]*)\s*$/i.test(before)) return false;
  return !/^\s*(?:[=:]|<-)/.test(text.slice(at, at + 8));
}

/**
 * A value in quotes that is being set: where its quote opens. Set after a name (name = "...",
 * name: '...'), after a flag (--flag "...", -p "..."), glued to a short flag (mysql -p"...",
 * 7z -p"..."), or given in its place to a command that takes a password first
 * (ConvertTo-SecureString "...").
 */
const QUOTED_VALUE = /(?:=>|<-|[:=])[ \t]*(["'])|(?:^|\s)--?[A-Za-z][\w-]*(?:=|[ \t]+)(["'])|(?:^|\s)-[A-Za-z](["'])|\bConvertTo-SecureString\b(?:[ \t]+-[A-Za-z]+)*[ \t]+(["'])/gi;
/** How far back from its ":" or "=" the name of a quoted value is looked for. */
const NAME_REACH = 100;

/**
 * The stretches of text a cut must not fall in: from the name of a quoted value to its closing quote,
 * or to the end of its line when it has none. A space inside the quotes (API_TOKEN="made up")
 * would part the secret, and neither piece would be known for one. Read once, front to back.
 */
function quotedValues(text: string): { from: number; to: number }[] {
  const spans: { from: number; to: number }[] = [];
  // The end of the line the last value was on: looked up again only once a value lies past it.
  let end = -1;
  QUOTED_VALUE.lastIndex = 0;
  for (let match = QUOTED_VALUE.exec(text); match; match = QUOTED_VALUE.exec(text)) {
    const quote = match[1] ?? match[2] ?? match[3] ?? match[4]!;
    const open = match.index + match[0].length - 1;
    if (open >= end) {
      end = text.indexOf("\n", open + 1);
      if (end < 0) end = text.length;
    }
    // Each search stops at the next quote of its kind, at the latest the next value's own: read once in all.
    const close = text.indexOf(quote, open + 1);
    const to = close >= 0 && close < end ? close + 1 : end;
    // The name before the ":" or "=" (or the flag, which the match begins with) is kept with its value.
    const floor = spans.at(-1)?.to ?? 0;
    let from = match.index;
    if (match[1]) while (from > floor && match.index - from < NAME_REACH && /[\w.$"'\]-]/.test(text.charAt(from - 1))) from--;
    spans.push({ from, to });
    QUOTED_VALUE.lastIndex = Math.max(to, open + 1);
  }
  return spans;
}

/** The span a cut at `at` would part (after its start, before its end), if any. Spans are in order and do not overlap. */
function within(spans: { from: number; to: number }[], at: number): { from: number; to: number } | undefined {
  let low = 0;
  let high = spans.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const span = spans[middle]!;
    if (at <= span.from) high = middle - 1;
    else if (at >= span.to) low = middle + 1;
    else return span;
  }
  return undefined;
}

/**
 * Cuts text into pieces of about `size` for redaction, each ending after a line break that does
 * not leave a setting's value on the next line (API_TOKEN=\nvalue stays together). A line longer
 * than a piece is cut at a space that does not part a name from its value (cuttable) and is not
 * inside a quoted value (quotedValues); only a run with no such space is cut before the quoted
 * value it is in, or else at its last space, and one with no space at all where it must be.
 */
function pieces(text: string, size: number): string[] {
  if (text.length <= size) return [text];
  const quoted = quotedValues(text);
  const out: string[] = [];
  let start = 0;
  while (start < text.length) {
    if (text.length - start <= size) {
      out.push(text.slice(start));
      break;
    }
    const limit = start + size;
    let at = -1;
    for (let i = text.lastIndexOf("\n", limit - 1); i > start + size / 2; i = text.lastIndexOf("\n", i - 1)) {
      if (cuttable(text, i, start)) {
        at = i + 1;
        break;
      }
    }
    if (at < 0) {
      for (let i = text.lastIndexOf(" ", limit - 1); i > start + size / 2; i = text.lastIndexOf(" ", i - 1)) {
        if (cuttable(text, i, start) && !within(quoted, i + 1)) {
          at = i + 1;
          break;
        }
      }
    }
    if (at < 0) {
      const space = text.lastIndexOf(" ", limit - 1);
      at = space > start + size / 2 ? space + 1 : limit;
      // Inside a quoted value that began in this piece: cut before its name, so it is read whole.
      const span = within(quoted, at);
      if (span && span.from > start) at = span.from;
    }
    out.push(text.slice(start, at));
    start = at;
  }
  return out;
}

// ---------------- .netrc ----------------
//
// A .netrc entry is read word by word, as the programs that use the file read it: "machine <host>"
// or "default", then keywords each followed by its value. The entry ends at the first word that is
// neither, so a sentence that merely uses the words ("Each build machine has a login shell;
// password prompts are disabled") is no entry: its keywords do not come one after another. A
// scanner rather than a pattern, so it reads each character a bounded number of times.

/** The keywords of an entry; each takes the word after it as its value. */
const NETRC_KEYS = new Set(["login", "password", "passwd", "account", "port", "macdef"]);
/** Those whose value is hidden. */
const NETRC_HIDES = new Set(["password", "passwd", "account"]);
/** How far an entry is read from its "machine" or "default": a word that starts later is not read. A real entry is far shorter. */
const NETRC_REACH = 400;

const WORD_CHAR = /[A-Za-z0-9_-]/;
const ALNUM = /[\p{L}\p{N}]/u;

/** Whether `text` at `i` is an escape that parts words: \n, \r or \t written out (JSON, printf), or PowerShell's `n, `r and `t. */
function netrcEscape(text: string, i: number): boolean {
  const c = text[i];
  const d = text[i + 1];
  return (c === "\\" || c === "`") && (d === "n" || d === "r" || d === "t");
}

/** Whether a keyword of an entry, or the start of the next one, begins at `i` as a word of its own. */
function netrcWordAt(text: string, i: number, words: "keys" | "starts" | "both"): boolean {
  let j = i;
  while (j < text.length && j - i < 8 && /[A-Za-z]/.test(text[j]!)) j++;
  if (j < text.length && WORD_CHAR.test(text[j]!)) return false;
  const word = text.slice(i, j).toLowerCase();
  const start = word === "machine" || word === "default";
  return words === "starts" ? start : words === "keys" ? NETRC_KEYS.has(word) : start || NETRC_KEYS.has(word);
}

/**
 * Whether an entry may start at `i`: "machine" or "default" as a word of its own, also right after
 * an escaped line break or tab ("\nmachine" in JSON, "`nmachine" in PowerShell) or a line number
 * ("1→machine").
 */
function netrcStartAt(text: string, i: number): boolean {
  const c = text[i];
  if (c !== "m" && c !== "M" && c !== "d" && c !== "D") return false;
  if (i > 0 && WORD_CHAR.test(text[i - 1]!) && !(i > 1 && netrcEscape(text, i - 2))) return false;
  return netrcWordAt(text, i, "starts");
}

/** After a line break, a line number ("  12→", "12\t") or a quote's mark ("> ") that is not part of the entry. */
function netrcLineMark(text: string, i: number): number {
  let j = i;
  while (text[j] === " " || text[j] === "\t") j++;
  const digits = j;
  while (j - digits < 8 && text[j]! >= "0" && text[j]! <= "9") j++;
  if (j > digits && (text[j] === "→" || text[j] === "\t")) return j + 1;
  if (j === digits && text[j] === ">") return j + 1;
  return i;
}

/** The spaces between two words from `i` on: where the next word starts, and whether a line ended on the way. */
function netrcGap(text: string, i: number): { at: number; broke: boolean } {
  let broke = false;
  for (;;) {
    const c = text[i];
    if (c === " " || c === "\t" || c === "\f" || c === "\v" || c === "\u00a0") i++;
    else if (c === "\n" || c === "\r") {
      broke = true;
      i = netrcLineMark(text, i + 1);
    } else if (netrcEscape(text, i)) {
      if (text[i + 1] !== "t") broke = true;
      i += 2;
    } else return { at: i, broke };
  }
}

/**
 * Where the word that starts at `i` ends. In double or single quotes it runs to the closing quote,
 * or to the end of the line when there is none; in escaped quotes (\" in JSON) likewise. Otherwise
 * it runs to the next space, so a quote inside a password is part of it, except an escaped line
 * break or tab before a keyword or what is no word ("...\n  login", "...\n\""), and the quote the
 * whole entry was written in (echo "machine ... password x" >> ~/.netrc). `opener` is that quote.
 */
function netrcWordEnd(text: string, i: number, opener: string): number {
  const c = text[i]!;
  if (c === '"' || c === "'") {
    for (let j = i + 1; j < text.length; j++) {
      if (text[j] === c) return j + 1;
      if (text[j] === "\n" || text[j] === "\r") return j;
    }
    return text.length;
  }
  if (c === "\\" && text[i + 1] === '"') {
    for (let j = i + 2; j < text.length; j++) {
      const d = text[j];
      if (d === "\\") {
        if (text[j + 1] === '"') return j + 2;
        if (text[j + 1] === "n" || text[j + 1] === "r") return j;
        j++;
      } else if (d === '"' || d === "\n" || d === "\r") return j;
    }
    return text.length;
  }
  let j = i;
  while (j < text.length) {
    const d = text[j]!;
    if (d === " " || d === "\t" || d === "\n" || d === "\r" || d === "\f" || d === "\v" || d === "\u00a0") break;
    if (netrcEscape(text, j)) {
      const next = text[j + 2];
      if (next === undefined || !ALNUM.test(next) || netrcWordAt(text, j + 2, "both") || (j - i <= 8 && netrcWordAt(text, i, "both"))) break;
      j += 2;
      continue;
    }
    if (opener && text.startsWith(opener, j)) break;
    j += d === "\\" && j + 1 < text.length ? 2 : 1;
  }
  return j;
}

/** One entry: where reading it stopped, the values it hides, and whether it counts as an entry. */
interface NetrcEntry {
  end: number;
  hidden: [number, number][];
  counts: boolean;
}

/**
 * The entry that starts at `start` (netrcStartAt), or undefined when no word follows "machine". It
 * counts when it has a login, or names a host that is plainly one (example.com, 10.0.0.1,
 * localhost), and does not read as a sentence: words going on after it on the same line, or a last
 * value that is a lower-case word ending one ("By default login uses password authentication.").
 */
function netrcEntry(text: string, start: number): NetrcEntry | undefined {
  const machine = text[start]!.toLowerCase() === "m";
  const before = text[start - 1];
  const opener = before === '"' || before === "'" || before === "`" ? (before === '"' && text[start - 2] === "\\" ? '\\"' : before) : "";
  const limit = start + NETRC_REACH;
  let at = start + 7;
  let gap = netrcGap(text, at);
  if (gap.at === at) return undefined;
  let host: string | undefined;
  if (machine) {
    if (gap.at >= text.length || netrcStartAt(text, gap.at)) return undefined;
    const end = netrcWordEnd(text, gap.at, opener);
    if (end === gap.at) return undefined;
    host = text.slice(gap.at, end).replace(/^\\?["']|\\?["']$/g, "");
    at = end;
    gap = netrcGap(text, at);
  }
  const hidden: [number, number][] = [];
  let login = false;
  let prose = false;
  let last = "";
  // Whether every value is a lower-case word: with a host that is no address, a sentence
  // ("machine learning login page password reset"), not an entry.
  let words = true;
  while (gap.at > at && gap.at < text.length && gap.at < limit && !netrcStartAt(text, gap.at)) {
    const keyEnd = netrcWordEnd(text, gap.at, opener);
    if (keyEnd === gap.at) break;
    const key = text.slice(gap.at, keyEnd).toLowerCase();
    if (!NETRC_KEYS.has(key)) {
      // Ordinary words go on after it on the same line: a sentence, not an entry.
      if (!gap.broke && ALNUM.test(text[gap.at]!)) prose = true;
      break;
    }
    const value = netrcGap(text, keyEnd);
    if (value.at === keyEnd || value.at >= text.length || netrcStartAt(text, value.at)) break;
    // A value that starts with "=" or ":" is code or a setting (password = "x"), which the rules
    // after this one hide whole: taking the "=" for the password would leave the value itself in view.
    if (text[value.at] === "=" || text[value.at] === ":") break;
    const end = netrcWordEnd(text, value.at, opener);
    if (end === value.at) break;
    if (key === "login") login = true;
    if (NETRC_HIDES.has(key)) hidden.push([value.at, end]);
    last = text.slice(value.at, end);
    if (!/^[a-z]+$/.test(last)) words = false;
    at = end;
    gap = netrcGap(text, at);
    // A macro's lines follow its name; they are no keywords.
    if (key === "macdef") break;
  }
  const sentence = prose || /^[a-z]+[.!?,;]["')\]]{0,3}[.,;]?$/.test(last);
  const hostLike = host !== undefined && /[.:]|^localhost$|^\d/i.test(host);
  return { end: at, hidden, counts: !sentence && (hostLike || (login && !(words && host !== undefined))) };
}

/**
 * .netrc and _netrc: machine host login me password x, on one line or several, wherever they
 * appear: the file itself, a line-numbered view of it, a JSON string with its line breaks escaped,
 * a PowerShell string with `n, a command that writes it. The password and account values of an
 * entry that counts are hidden. Each entry is read from where the last one stopped, so the whole
 * costs the length of the text.
 */
function hideNetrc(text: string): string {
  const out: string[] = [];
  let copied = 0;
  for (let i = 0; i < text.length; i++) {
    if (!netrcStartAt(text, i)) continue;
    const entry = netrcEntry(text, i);
    if (!entry) continue;
    if (entry.counts) {
      for (const [from, to] of entry.hidden) {
        if (text.slice(from, to) === HIDDEN) continue;
        out.push(text.slice(copied, from), HIDDEN);
        copied = to;
      }
    }
    i = Math.max(i, entry.end - 1);
  }
  if (!out.length) return text;
  out.push(text.slice(copied));
  return out.join("");
}

/**
 * Whether the place `at` in `text` is where hideNetrc puts a hidden value: a password's or an
 * account's, in an entry that counts by the same rule. Entries are read from NETRC_REACH before
 * `at`, so asking at every place of a long text costs its length. The secret scan asks this of a
 * part redact() hid.
 */
export function netrcPasswordAt(text: string, at: number): boolean {
  for (let i = Math.max(0, at - NETRC_REACH); i < at; i++) {
    if (!netrcStartAt(text, i)) continue;
    const entry = netrcEntry(text, i);
    if (!entry) continue;
    if (entry.counts && entry.hidden.some(([from]) => from === at)) return true;
    i = Math.max(i, entry.end - 1);
  }
  return false;
}

/** The name of an XML element or of a .NET key that says it holds a secret. Asked of a name of at most 80 characters. */
const XML_SECRET_NAME = /(?:password|passwd|passphrase|secret|token|api[_-]?key|apikey)(?:[_-]?(?:value|text|plain|data|key)|\d{1,2})?$/i;
const XML_SECRET_KEY = /password|passwd|passphrase|secret|token|api[_-]?key|apikey/i;
const XML_NAME_CHAR = /[\w.:-]/;
const XML_SPACE = /\s/;
/** How far an element's opening tag is read for its attributes. */
const XML_TAG_REACH = 2000;

/**
 * XML settings: an element named like a secret and its text (<password>x</password> in Maven,
 * NuGet and Ant), as plain text over several lines or as CDATA; and a key named like a secret with
 * its value beside it, in either order and either quotes, as .NET's appSettings and NuGet.config
 * keep them (<add key="DbPassword" value="x" />).
 *
 * A scanner: each "<" is read up to its ">" or the next "<", and an element's text up to the next
 * "<" (or a CDATA section's end), so the whole costs the length of the text.
 */
function hideXml(text: string): string {
  const out: string[] = [];
  let copied = 0;
  const hide = (from: number, to: number) => {
    if (to <= from || text.slice(from, to) === HIDDEN) return;
    out.push(text.slice(copied, from), HIDDEN);
    copied = to;
  };
  // Once a CDATA section is known to have no end, none after it has either.
  let cdataEnds = true;
  for (let i = text.indexOf("<"); i >= 0; i = text.indexOf("<", i + 1)) {
    if (i < copied) continue;
    let at = i + 1;
    while (at < text.length && at - i <= 81 && XML_NAME_CHAR.test(text[at]!)) at++;
    const name = text.slice(i + 1, at);
    if (!name || !/^[A-Za-z_]/.test(name) || at - i > 81) continue;
    // The attributes, each a name, "=" and a quoted value.
    const attributes: { name: string; from: number; to: number }[] = [];
    let closed = false;
    let selfClosing = false;
    while (at < text.length && at - i < XML_TAG_REACH) {
      while (at < text.length && XML_SPACE.test(text[at]!)) at++;
      const c = text[at];
      if (c === ">") {
        closed = true;
        at++;
        break;
      }
      if (c === "/" && text[at + 1] === ">") {
        closed = selfClosing = true;
        at += 2;
        break;
      }
      const nameFrom = at;
      while (at < text.length && at - nameFrom < 80 && XML_NAME_CHAR.test(text[at]!)) at++;
      if (at === nameFrom) break;
      const attribute = text.slice(nameFrom, at);
      while (at < text.length && XML_SPACE.test(text[at]!)) at++;
      if (text[at] !== "=") continue;
      at++;
      while (at < text.length && XML_SPACE.test(text[at]!)) at++;
      const quote = text[at];
      if (quote !== '"' && quote !== "'") break;
      let end = at + 1;
      while (end < text.length && end - i < XML_TAG_REACH && text[end] !== quote && text[end] !== "<" && text[end] !== "\n") end++;
      if (text[end] !== quote) break;
      attributes.push({ name: attribute.toLowerCase(), from: at + 1, to: end });
      at = end + 1;
    }
    // A key named like a secret: its value, before or after it.
    const key = attributes.find((one) => one.name === "key");
    const value = attributes.find((one) => one.name === "value");
    if (key && value && key.to - key.from <= 120 && XML_SECRET_KEY.test(text.slice(key.from, key.to)) && value.to - value.from >= 3) hide(value.from, value.to);
    if (!closed || selfClosing || name.length > 80 || !XML_SECRET_NAME.test(name)) continue;
    // The element's text: up to the next "<", which must close it, or a CDATA section first.
    const next = text.indexOf("<", at);
    const before = text.slice(at, next < 0 ? text.length : next);
    if (next >= 0 && !before.trim() && text.startsWith("<![CDATA[", next)) {
      const inner = next + 9;
      let end = cdataEnds ? text.indexOf("]]>", inner) : -1;
      if (end < 0) {
        cdataEnds = false;
        end = text.indexOf("\n", inner);
        if (end < 0) end = text.length;
      }
      hide(inner, end);
      i = end;
      continue;
    }
    if (next < 0 || text.slice(next, next + 2 + name.length).toLowerCase() !== `</${name.toLowerCase()}`) continue;
    const after = text[next + 2 + name.length];
    if (after !== ">" && !(after && XML_SPACE.test(after))) continue;
    const lead = before.length - before.trimStart().length;
    const trail = before.length - before.trimEnd().length;
    if (before.trim().length >= 3) hide(at + lead, next - trail);
    i = next;
  }
  if (!out.length) return text;
  out.push(text.slice(copied));
  return out.join("");
}

/** The last words of a flag's name that say it takes a secret: --token, --db-password, --registry_token. */
const FLAG_SECRET_WORDS = new Set(["token", "password", "passwd", "passphrase", "secret", "apikey"]);
/** Names that are only the secret's own word(s): their value may start with a dash. */
const FLAG_SECRET_ALONE = new Set(["token", "password", "passwd", "passphrase", "secret", "apikey", "api-key", "auth-token", "access-token", "client-secret", "pass"]);
const FLAG_NAME_CHAR = /[A-Za-z0-9_-]/;
/** The words before "key" that make a flag take a key: --api-key, --secret-key, --access-key, --private-key. */
const FLAG_KEY_WORDS = new Set(["api", "secret", "access", "private"]);
/** Words that follow a flag's name in a sentence, not as its value. */
const FLAG_PROSE = new Set(["flag", "flags", "option", "options", "argument", "arguments", "parameter", "switch", "and", "or", "to", "is", "are", "with", "for", "when", "if", "in", "on", "the", "a", "an", "as", "of", "must", "should", "can", "will", "which", "that", "instead", "too", "also"]);

/**
 * Command-line flags that take a secret: --token x, --password=x, and the same names after words of
 * their own (--db-password x, --db_password x, --registry-token=x), and --pass x. Not a switch that
 * turns one off (--no-password), a name that goes on past the secret's word (--password-file path,
 * --pass-through), nor the next option after a long name. A value may follow a line continuation
 * (a "\" or a "`" at the end of the line).
 *
 * A scanner: each flag's name is read once, from its first dash, and the scan goes on after it.
 */
function hideFlags(text: string): string {
  const out: string[] = [];
  let copied = 0;
  for (let i = text.indexOf("-"); i >= 0 && i < text.length; i = text.indexOf("-", i + 1)) {
    if (i > 0 && FLAG_NAME_CHAR.test(text[i - 1]!)) continue;
    const dashes = text[i + 1] === "-" ? 2 : 1;
    let at = i + dashes;
    if (!/[A-Za-z0-9]/.test(text[at] ?? "")) continue;
    while (at < text.length && FLAG_NAME_CHAR.test(text[at]!)) at++;
    const name = text.slice(i + dashes, at).toLowerCase();
    const flagStart = i;
    i = at - 1;
    // Most flags end in no secret's word: passed over before their name is taken apart.
    if (!/(?:token|password|passwd|passphrase|secret|apikey|key|pass)$/.test(name)) continue;
    const words = name.split(/[-_]+/).filter(Boolean);
    const last = words.at(-1) ?? "";
    const alone = FLAG_SECRET_ALONE.has(name.replace(/_/g, "-"));
    const secret = words[0] !== "no" && (FLAG_SECRET_WORDS.has(last) || (last === "key" && FLAG_KEY_WORDS.has(words.at(-2) ?? "")) || (last === "pass" && dashes === 2));
    if (!secret) continue;
    // What parts the name from its value: "=", or spaces, perhaps over a line continuation; in a
    // list of arguments, the flag's closing quote, a comma and the value's opening quote
    // (["--token", "x"]).
    let value = at;
    if (text[value] === "=") value++;
    else if ((text[value] === '"' || text[value] === "'") && flagStart > 0 && text[flagStart - 1] === text[value]) {
      let next = value + 1;
      while (text[next] === " " || text[next] === "\t") next++;
      if (text[next] !== ",") continue;
      next++;
      while (next < text.length && next - value < 200 && XML_SPACE.test(text[next]!)) next++;
      if (text[next] !== '"' && text[next] !== "'") continue;
      value = next;
    } else {
      for (;;) {
        const before = value;
        while (text[value] === " " || text[value] === "\t") value++;
        if ((text[value] === "\\" || text[value] === "`" || text[value] === "^") && (text[value + 1] === "\n" || (text[value + 1] === "\r" && text[value + 2] === "\n"))) {
          value += text[value + 1] === "\r" ? 3 : 2;
          continue;
        }
        if (value === before) break;
      }
      // Nothing more on the flag's line: the value is the first word of the next one (--token
      // followed by a line break and the token), unless that is another option.
      let next = value;
      if (text[next] === "\r") next++;
      if (text[next] === "\n") {
        next++;
        while (text[next] === " " || text[next] === "\t") next++;
        if (next < text.length && text[next] !== "-" && !XML_SPACE.test(text[next]!)) value = next;
      }
      if (value === at) continue;
    }
    const c = text[value];
    if (c === undefined || c === "\n" || c === "\r" || XML_SPACE.test(c) || text.startsWith(HIDDEN, value)) continue;
    if (c === "-" && !alone) continue;
    // A subexpression gives the value (-Password (ConvertTo-SecureString ...), --token $(cat f)): what it holds is read by the other rules.
    if (c === "(" || (c === "$" && text[value + 1] === "(")) continue;
    let end: number;
    if (c === '"' || c === "'") {
      end = value + 1;
      while (end < text.length && text[end] !== c && text[end] !== "\n") end++;
      end = text[end] === c ? end + 1 : end;
    } else {
      end = value;
      while (end < text.length && !XML_SPACE.test(text[end]!)) end++;
    }
    // Two-pass encoding (x264 --pass 1) names a pass, not a password.
    if (last === "pass" && /^\d{1,2}$/.test(text.slice(value, end))) continue;
    // Where the tool reads it from, as apksigner and openssl name it: --ks-pass env:NAME, file:path, stdin.
    if (/^(?:(?:env|file|fd):[^\s"']+|stdin)$/.test(text.slice(value, end))) continue;
    // Prose that names the flag: "use the --token flag to sign in".
    if (FLAG_PROSE.has(text.slice(value, end).toLowerCase())) continue;
    out.push(text.slice(copied, value), HIDDEN);
    copied = end;
    i = end - 1;
  }
  if (!out.length) return text;
  out.push(text.slice(copied));
  return out.join("");
}

/**
 * A value that stands for one to be filled in: empty, xxx, changeme, <your key>, ${X}, %X%,
 * your-key-here, made-up, fake-token, the name of what it stands for (password, token), a word in
 * brackets ([stored]), or text left out (password=…). Sentence marks after it
 * (API_TOKEN=<your-token>.) are read as the sentence's, and so is the backquote that ends code in
 * Markdown (`API_TOKEN=<your-token>`).
 */
export function placeholderValue(value: string): boolean {
  let text = value.trim();
  // Taken off one by one from the end: a long run of them is read once.
  let end = text.length;
  while (end > 1 && ".,;:!?`".includes(text[end - 1]!)) end--;
  if (end < text.length && end > 0) text = text.slice(0, end);
  if (!text || /^(.)\1*$/s.test(text)) return true;
  if (/^(?:<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|%[^%\s]+%|\$[A-Za-z_]\w*|\$\([^)]*\)|\[[A-Za-z][A-Za-z _-]{0,40}\])$/.test(text)) return true;
  if (/^(?:hidden|masked|stored|secret|password|passwd|pass|pwd|pw|token|unset)$/i.test(text)) return true;
  // The words between "your" and "here" are read 40 characters far at most: a long run of "your"
  // would otherwise be read to its end from each one.
  return /change[-_ ]?me|replace[-_ ]?me|your[-_ ]?\w{0,40}?[-_ ]?here|^your[-_ ]|placeholder|dummy|example|sample|redacted|xxxx|\*\*\*\*|todo|fixme|fake|made[-_ ]?up|…|\.\.\./i.test(text);
}

// ---------------- values set in other ways ----------------

/** Whether a name in the environment's style (API_TOKEN, DB_PASSWORD, OPENAI_KEY) says it holds a secret, as the rule for API_TOKEN=x reads it. */
function secretEnvName(name: string): boolean {
  const upper = name.toUpperCase().replace(/-/g, "_");
  if (upper.length > 120 || ABOUT_SECRET.test(upper)) return false;
  return /TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL/.test(upper) || /(?:^|_)(?:KEY|PASS|PASSPHRASE|SK|PAT|PW|PWD|DSN|AUTH)$/.test(upper);
}

/**
 * YAML's block values: a name that says it holds a secret, then "|" or ">" (with "-", "+" or a
 * number), and the value on the lines after it that are indented further. Each of those lines is
 * hidden, its indent kept, so the text keeps its lines. Read a line at a time, once.
 */
function hideYamlBlocks(text: string): string {
  if (!/:[ \t]*[|>]/.test(text)) return text;
  const lines = text.split("\n");
  let changed = false;
  for (let at = 0; at < lines.length; at++) {
    const head = /^([ \t]*)(?:-[ \t]+)?(["']?)([\w.-]{1,80})\2[ \t]*:[ \t]*[|>][-+]?\d?[ \t]*(?:#.*)?\r?$/.exec(lines[at]!.length > 300 ? "" : lines[at]!);
    if (!head || !secretEnvName(head[3]!)) continue;
    const indent = head[1]!.length;
    let next = at + 1;
    for (; next < lines.length; next++) {
      const line = lines[next]!;
      const body = line.replace(/\r$/, "");
      if (!body.trim()) continue;
      const own = body.length - body.trimStart().length;
      if (own <= indent) break;
      if (body.trim() !== HIDDEN) {
        lines[next] = `${body.slice(0, own)}${HIDDEN}${line.endsWith("\r") ? "\r" : ""}`;
        changed = true;
      }
    }
    at = next - 1;
  }
  return changed ? lines.join("\n") : text;
}

/** How many lines of a triple-quoted value are hidden at most. */
const TRIPLE_REACH = 200;

/**
 * A value in three quotes over several lines after a secret's name (Python's SECRET = """ at the end
 * of a line, TOML's password = '''): each line after the opening quotes and what stands before the
 * closing ones are hidden, indents kept, so the text keeps its lines. Read a line at a time, once.
 */
function hideTripleQuoted(text: string): string {
  if (!text.includes('"""') && !text.includes("'''")) return text;
  const lines = text.split("\n");
  let changed = false;
  const hideLine = (at: number, from: number, to: number) => {
    const line = lines[at]!;
    const part = line.slice(from, to);
    if (!part.trim() || part.trim() === HIDDEN) return;
    const lead = part.length - part.trimStart().length;
    const trail = part.length - part.trimEnd().length;
    lines[at] = `${line.slice(0, from + lead)}${HIDDEN}${line.slice(to - trail)}`;
    changed = true;
  };
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    if (line.length > 400) continue;
    const double = line.indexOf('"""');
    const single = line.indexOf("'''");
    const open = double < 0 ? single : single < 0 ? double : Math.min(double, single);
    if (open < 0) continue;
    const quotes = line.slice(open, open + 3);
    // Closed on its own line, the rules for a value on one line read it; and the quotes must end
    // the line that opens the value, so prose that names them ("SECRET = ''' then the lines") is no value.
    if (line.slice(open + 3).trim()) continue;
    const head = /([A-Za-z_][\w-]{0,100})["']?\]?[ \t]*(?::[ \t]*[\w.[\], ]{1,60})?[:=][ \t]*[rbuRBU]{0,2}$/.exec(line.slice(0, open));
    if (!head || !secretEnvName(head[1]!)) continue;
    let next = at + 1;
    for (; next < lines.length && next - at <= TRIPLE_REACH; next++) {
      const body = lines[next]!.replace(/\r$/, "");
      const close = body.indexOf(quotes);
      hideLine(next, 0, close >= 0 ? close : body.length);
      if (close >= 0) break;
    }
    at = next;
  }
  return changed ? lines.join("\n") : text;
}

/** A Dockerfile's ENV in its older form, name and value parted by spaces: ENV DB_PASSWORD x. */
function hideDockerEnv(text: string): string {
  if (!text.includes("ENV")) return text;
  return text.replace(/^([ \t]*ENV[ \t]+)([A-Za-z_][\w.-]{0,100})([ \t]+)(?![ \t]|\[redacted\])([^\n]*?)(\r?)$/gm, (all, env: string, name: string, gap: string, value: string, cr: string) =>
    (value.trim() && !value.startsWith("$") && secretEnvName(name) ? `${env}${name}${gap}${HIDDEN}${cr}` : all));
}

/**
 * Secrets put into the environment or a program's settings by a command or a call: Windows' setx
 * NAME value; SetEnvironmentVariable("NAME", "value") in .NET and PowerShell; os.Setenv, os.putenv,
 * os.environ.setdefault, std::env::set_var, System.setProperty("db.password", "x"); PHP's
 * define('DB_PASSWORD', 'x'); PowerShell's Set-Item Env:NAME -Value "x".
 */
function hideSetEnvironment(text: string): string {
  return text
    .replace(/(\bsetx(?:\.exe)?[ \t]+(?:\/m[ \t]+)?("?)([A-Za-z_][\w.-]{0,100})\2[ \t]+)(?!\[redacted\])("[^"\n]*"|[^\s"]+)/gi, (all, head: string, _q: string, name: string) =>
      (secretEnvName(name) ? `${head}${HIDDEN}` : all))
    .replace(/(\b(?:SetEnvironmentVariable|Setenv|setenv|putenv|setdefault|set_var|setProperty|setEnv|set_env|define)[ \t]*\([ \t]*(["'])([A-Za-z_][\w.-]{0,100})\2[ \t]*,[ \t]*)(?!\[redacted\])("[^"\n]*"|'[^'\n]*')/g, (all, head: string, _q: string, name: string, value: string) =>
      (secretEnvName(name) && value.length > 2 && !placeholderValue(value.slice(1, -1)) ? `${head}${HIDDEN}` : all))
    .replace(/(\b(?:Set-Item|New-Item|Set-Content|Add-Content)[ \t]+(?:-Path[ \t]+)?(["']?)Env:([A-Za-z_][\w.-]{0,100})\2[ \t]+(?:-Value[ \t]+)?)(?!\[redacted\])("[^"\n]*"|'[^'\n]*'|[^\s"'$(-][^\s"']*)/gi, (all, head: string, _q: string, name: string, value: string) =>
      (secretEnvName(name) && value.length > 2 ? `${head}${HIDDEN}` : all));
}

/** Where a role's or a user's options are read for its password: to the end of the statement, at most this far. */
const SQL_ROLE_REACH = 300;

/**
 * SQL that sets a password: WITH PASSWORD 'x', IDENTIFIED BY 'x', SET PASSWORD FOR u = 'x' and
 * = PASSWORD('x'), N'x' (SQL Server), and PostgreSQL's options after a role or a user in any order
 * (CREATE ROLE app WITH LOGIN PASSWORD 'x', ALTER ROLE app PASSWORD 'x').
 */
function hideSql(text: string): string {
  if (!/password|identified/i.test(text)) return text;
  const set = text.replace(/(\b(?:WITH[ \t]+(?:(?:ENCRYPTED|UNENCRYPTED)[ \t]+)?PASSWORD|IDENTIFIED[ \t]+(?:WITH[ \t]+\w{1,40}[ \t]+)?BY|SET[ \t]+PASSWORD(?:[ \t]+FOR[ \t]+[^\s=]{1,200})?)[ \t]*=?[ \t]*(?:(?:OLD_)?PASSWORD[ \t]*\([ \t]*)?N?)(?!\[redacted\])('[^'\n]+'|"[^"\n]+")/gi, `$1${HIDDEN}`);
  // PostgreSQL: the word PASSWORD and a quoted value among a role's options, read word by word.
  const roles = /\b(?:CREATE|ALTER)[ \t]+(?:ROLE|USER|GROUP)\b/gi;
  const out: string[] = [];
  let copied = 0;
  for (let found = roles.exec(set); found; found = roles.exec(set)) {
    let at = found.index + found[0].length;
    const limit = Math.min(set.length, at + SQL_ROLE_REACH);
    while (at < limit && set[at] !== ";" && set[at] !== "\n") {
      if (/[Pp]/.test(set[at]!) && /^password\b/i.test(set.slice(at, at + 9)) && !/[\w]/.test(set[at - 1] ?? "")) {
        let value = at + 8;
        while (set[value] === " " || set[value] === "\t") value++;
        const quote = set[value];
        if ((quote === "'" || quote === '"') && value > at + 8 && !set.startsWith(HIDDEN, value + 1)) {
          const close = set.indexOf(quote, value + 1);
          const line = set.indexOf("\n", value);
          if (close > value + 1 && (line < 0 || close < line)) {
            out.push(set.slice(copied, value), HIDDEN);
            copied = close + 1;
            at = close + 1;
            continue;
          }
        }
      }
      // A name in quotes is passed whole: "my;role".
      if (set[at] === '"' || set[at] === "'") {
        const close = set.indexOf(set[at]!, at + 1);
        at = close > at && close < limit ? close + 1 : at + 1;
        continue;
      }
      at++;
    }
    roles.lastIndex = Math.max(roles.lastIndex, at);
  }
  if (!out.length) return set;
  out.push(set.slice(copied));
  return out.join("");
}

/** A header's name as code names it to set one: X-Api-Key, Authorization, Cookie. */
function secretHeaderName(name: string): boolean {
  return (name.includes("-") && HEADER_SECRET_NAME.test(name)) || /^(?:authorization|cookie|apikey|api_key|token)$/i.test(name);
}

/** A template in backquotes, or an f-string, that holds nothing but the values put into it and a scheme: `Bearer ${token}`. */
function interpolationOnly(value: string): boolean {
  if (!/^[fF]?[`"']/.test(value)) return false;
  const inner = value.replace(/^[fF]?[`"']|[`"']$/g, "");
  if (!/\$?\{[^}]*\}/.test(inner)) return false;
  return !inner.replace(/\$?\{[^}\n]*\}/g, "").replace(/^\s*(?:bearer|basic|token|digest)\b/i, "").trim();
}

/**
 * A header named and set in one call, whatever case the call is written in: headers.Add("X-Api-Key",
 * "x"), setRequestHeader('X-Auth-Token', 'x'), Go's Header.Set("Authorization", "x"), RestSharp's
 * AddHeader. A scheme alone ("Bearer ", with the token added after it) is no value.
 */
function hideHeaderPairs(text: string): string {
  if (!/\(\s*["']/.test(text)) return text;
  return text.replace(/(\b(?:setRequestHeader|setHeader|addHeader|header|append|set|add|TryAddWithoutValidation|put)[ \t]*\([ \t]*(["'])([\w-]{1,128})\2[ \t]*,[ \t]*)(?!\[redacted\])("[^"\n]*"|'[^'\n]*'|`[^`\n]*`)/gi, (all, head: string, _q: string, name: string, value: string) =>
    (secretHeaderName(name) && value.length > 2 && !interpolationOnly(value) && !/^.\s*(?:bearer|basic|token|digest)\s*.$/i.test(value) ? `${head}${HIDDEN}` : all));
}

/** One argument before the one that matters: a string or a name (a variable, a member). */
const ARGUMENT = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[\w$.]{1,200})`;

/**
 * A user and a password given together to a call: new NetworkCredential("me", "x"), PSCredential,
 * Apache's UsernamePasswordCredentials, Java's PasswordAuthentication, requests' HTTPBasicAuth, and
 * a login with both (smtp.login(user, "x")). The password, a string, is hidden.
 */
const CREDENTIAL_PAIR = new RegExp(String.raw`(\b(?:NetworkCredential|PSCredential|UsernamePasswordCredentials|UsernamePasswordAuthenticationToken|PasswordAuthentication|HTTPBasicAuth|HTTPDigestAuth|HttpBasicAuth|BasicAuth)[ \t]*\([ \t]*${ARGUMENT}[ \t]*,[ \t]*|\.login[ \t]*\([ \t]*${ARGUMENT}[ \t]*,[ \t]*)(?!\[redacted\])("[^"\n]*"|'[^'\n]*')`, "g");

function hideCredentialPairs(text: string): string {
  if (!/Credential|Auth|\.login/.test(text)) return text;
  return text.replace(CREDENTIAL_PAIR, (all, head: string, value: string) => (value.length > 2 && !placeholderValue(value.slice(1, -1)) ? `${head}${HIDDEN}` : all));
}

/** curl's cookies given on the command line: -b "session=…", --cookie "a=…; b=…". A value without "=" names a file of them, which is left. */
function hideCurlCookies(text: string): string {
  if (!text.includes("curl")) return text;
  return text.replace(/(\bcurl\b[^\n|;&]{0,300}?\s(?:-b|--cookie)(?:[ \t]+|=))(?!\[redacted\])("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g, (all, head: string, value: string) =>
    (value.includes("=") && !placeholderValue(value.replace(/^["']|["']$/g, "")) ? `${head}${HIDDEN}` : all));
}

// ---------------- every literal of a secret's value ----------------
//
// CODE_SECRET hides the first part of what a secret's name is set to. What comes after it may be
// the secret too: a default after the setting it reads (process.env.PW || "x", os.getenv("X") or
// "x"), a choice (cond ? "x" : ""), the value given to a call or put in brackets (String("x"),
// Buffer.from("x", "base64"), ["x"]), a pair (auth=("me", "x")). Each string there is looked at.

/** A name that says it holds a secret, and what sets it: an assignment, a key, or a setter's call (setPassword(...)). */
const ASSIGNED = new RegExp(String.raw`(?:` + SECRET_NAME + String.raw`|(?<![\w-])_?auth(?![\w-]))(?:["']\]?)?[ \t]*(?:=>|<-|::=|:=|\?\?=|\|\|=|\?=|\+=|=(?!=)|:(?![:=])|\()`, "iy");
/** How far after its name a value is read. */
const RHS_REACH = 400;
/**
 * A string that names something rather than holding a secret: words with a short number after each,
 * joined by _ . : - / (api_key, X-Api-Key, utf-8, base64, eu-west-1), and an encoding's name with a
 * word after its number (base64url, utf16le, base32hex).
 */
const NAME_LIKE = /^(?:[A-Za-z]+(?:\d{1,3}(?:url|le|be|hex))?\d{0,3}|\d{1,3})(?:[_.:/-](?:[A-Za-z]+\d{0,3}|\d{1,3}))*$/;

interface Literal { from: number; to: number; said: string }

/** Where `what` is in `text` from `from` on, ending by `limit` and before the line ends; -1 when it is not. Reads no further than `limit`. */
function findBefore(text: string, what: string, from: number, limit: number): number {
  const part = text.slice(from, limit);
  const at = part.indexOf(what);
  const line = part.indexOf("\n");
  return at < 0 || (line >= 0 && line < at) ? -1 : from + at;
}

/** A letter, digit, "_" or "$": what a word of code is made of. */
function wordCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57) || code === 95 || code === 36;
}

/**
 * The string that starts at `at`, if one does: its span (with its prefix and quotes) and what it
 * says, values put into it (${x}, {x}) taken out. Undefined when none starts there; null when one
 * starts and does not end on its line before `limit`.
 */
function literalAt(text: string, at: number, limit: number): Literal | undefined | null {
  let quote = at;
  let interpolates = false;
  let raw = false;
  const c = text[at]!;
  if (/[A-Za-z]/.test(c)) {
    let end = at;
    while (end < limit && wordCode(text.charCodeAt(end))) end++;
    const word = text.slice(at, end);
    if (word === "r" && text[end] === "#") {
      let hashes = 0;
      while (text[end + hashes] === "#" && hashes < 4) hashes++;
      if (text[end + hashes] !== '"') return undefined;
      const closing = `"${"#".repeat(hashes)}`;
      const close = findBefore(text, closing, end + hashes + 1, limit);
      if (close < 0) return null;
      return { from: at, to: close + closing.length, said: text.slice(end + hashes + 1, close) };
    }
    if (end - at > 2 || !/^[rbuf]{1,2}$/i.test(word) || (text[end] !== '"' && text[end] !== "'")) return undefined;
    interpolates = /f/i.test(word);
    raw = /r/i.test(word);
    quote = end;
  } else if ((c === "@" || c === "$") && (text[at + 1] === '"' || ((text[at + 1] === "@" || text[at + 1] === "$") && text[at + 2] === '"'))) {
    quote = text[at + 1] === '"' ? at + 1 : at + 2;
    interpolates = text.slice(at, quote).includes("$");
    raw = text.slice(at, quote).includes("@");
  }
  const q = text[quote];
  if (q !== '"' && q !== "'" && q !== "`") return undefined;
  if (q !== "`" && text[quote + 1] === q && text[quote + 2] === q) {
    const close = findBefore(text, q.repeat(3), quote + 3, limit);
    if (close < 0) return null;
    const inner = text.slice(quote + 3, close);
    return { from: at, to: close + 3, said: interpolates ? inner.replace(/\{[^}\n]*\}/g, "") : inner };
  }
  let said = "";
  let i = quote + 1;
  while (i < limit) {
    const d = text[i]!;
    if (d === "\n" || d === "\r") return null;
    if (d === q) return { from: at, to: i + 1, said };
    if (d === "\\" && !raw) { said += text.slice(i, i + 2); i += 2; continue; }
    if ((q === "`" && d === "$" && text[i + 1] === "{") || (interpolates && d === "{" && text[i + 1] !== "{")) {
      // A value put in: skipped to its end, braces inside it counted.
      let depth = 0;
      let j = q === "`" ? i + 1 : i;
      for (; j < limit; j++) {
        const e = text[j];
        if (e === "\n") return null;
        if (e === "{") depth++;
        else if (e === "}" && --depth === 0) break;
      }
      if (j >= limit) return null;
      i = j + 1;
      continue;
    }
    said += d;
    i++;
  }
  return null;
}

/**
 * Whether a string after the first part of a secret's value is hidden: a default (after ||, ??, ?,
 * or, :, or after the name of the setting it is read from) by the rule for a value, any other only
 * when it looks made up of random letters and digits. A package's version or hash (bun.lock's
 * "jsonwebtoken@9.0.2", "sha512-...") is neither.
 */
function hidesHere(literal: Literal, previous: string, depth: number): boolean {
  const said = literal.said.trim();
  if (said.length < 6 || /\s/.test(said) || said.includes(HIDDEN) || placeholderValue(said) || dependencyValue(said)) return false;
  if (/^[\d.,_:+-]+$/.test(said) && said.replace(/\D/g, "").length < 8) return false;
  if (/^(?:~|\.{1,2})?[\\/][^\s:]*$|^[A-Za-z]:[\\/]|^[a-z][a-z0-9+.-]*:\/\/[^@\s]*$/i.test(said)) return false;
  // A host and its port: localhost:3000, db.example.org:5432.
  if (/^[A-Za-z][\w.-]{0,200}:\d{1,5}$/.test(said)) return false;
  if (previous === "||" || previous === "??" || previous === "?" || previous === "or" || (previous === ":" && depth === 0)) return true;
  return !NAME_LIKE.test(said) && /[A-Za-z]/.test(said) && /\d/.test(said) && !/[[\]{}()^$\\*?|<>%]/.test(said);
}

/**
 * The strings to hide in what a secret's name is set to, from `from` to the end of the statement:
 * a line break, a ";" or "," outside brackets, a bracket closing one opened before, a comment.
 * The first part, which CODE_SECRET judged, is left alone. Returns where it stopped.
 */
function valueLiterals(text: string, from: number, spans: [number, number][]): number {
  let i = from;
  while (text[i] === " " || text[i] === "\t") i++;
  const start = i;
  const limit = Math.min(text.length, from + RHS_REACH);
  let depth = 0;
  let previous = "";
  // The depth of a call whose first argument names a setting in the environment's style
  // (os.getenv("API_KEY", "x"), ENV.fetch("TOKEN", "x"), config("JWT_SECRET", default="x")): what
  // follows it there is the setting's default.
  let setting = -1;
  while (i < limit) {
    const c = text[i]!;
    if (c === "\n" || c === "\r") break;
    if ((c === ";" || c === ",") && depth === 0) break;
    if (c === "(" || c === "[" || c === "{") { depth++; previous = c; i++; continue; }
    if (c === ")" || c === "]" || c === "}") { if (depth === 0) break; depth--; if (depth < setting) setting = -1; previous = c; i++; continue; }
    if (c === " " || c === "\t") { i++; continue; }
    if (c === "/" && text[i + 1] === "/") break;
    if (c === "#" && i > start && /\s/.test(text[i - 1]!)) break;
    if (c === "/" && text[i + 1] === "*") {
      const close = findBefore(text, "*/", i + 2, limit);
      if (close < 0) break;
      i = close + 2;
      continue;
    }
    const literal = literalAt(text, i, limit);
    if (literal === null) break;
    if (literal) {
      const defaults = setting === depth && (previous === "," || previous === "=");
      if (literal.from !== start && hidesHere(literal, defaults ? "||" : previous, depth)) spans.push([literal.from, literal.to]);
      if (previous === "(" && /^[A-Z][A-Z0-9_]{2,100}$/.test(literal.said)) setting = depth;
      previous = "literal";
      i = literal.to;
      continue;
    }
    if (wordCode(text.charCodeAt(i))) {
      let j = i;
      while (j < limit && wordCode(text.charCodeAt(j))) j++;
      previous = text.slice(i, j);
      i = j;
      continue;
    }
    let j = i;
    while (j < limit && "|?&!:+-*<>=%^~.@".includes(text[j]!)) j++;
    if (j === i) j = i + 1;
    previous = text.slice(i, j);
    i = j;
  }
  return i;
}

/**
 * Whether the call whose name starts at `at` and whose "(" is at `open` sets a secret:
 * setPassword(...), with_token(...); and given a string first, a builder's .password("x") or one
 * alone at the start of its line (password("x")).
 */
function setterCall(text: string, at: number, open: number): boolean {
  if (/(?:^|[^\w$])(?:set|with)_?$/i.test(text.slice(Math.max(0, at - 6), at))) return true;
  let first = open + 1;
  while (text[first] === " " || text[first] === "\t") first++;
  if (!/^(?:[rbuf@$]{0,2})["'`]/i.test(text.slice(first, first + 3))) return false;
  if (text[at - 1] === ".") return true;
  let back = at;
  while (back > 0 && at - back < 200 && (text[back - 1] === " " || text[back - 1] === "\t")) back--;
  return back === 0 || text[back - 1] === "\n";
}

/** Every string past the first in what a name that says it holds a secret is set to, hidden when it may be one (hidesHere). */
function hideMoreLiterals(text: string): string {
  const spans: [number, number][] = [];
  const keywords = new RegExp(SECRET_KEYWORD.source, "gi");
  const near = nearOperator(text);
  for (let found = keywords.exec(text); found; found = keywords.exec(text)) {
    if (!near(found.index)) continue;
    ASSIGNED.lastIndex = found.index;
    const match = ASSIGNED.exec(text);
    let from = match ? match.index + match[0].length : -1;
    // A call is read only when it sets the secret: setPassword(...), withToken(...), a builder's
    // .password(...), and one alone on its line as Gradle's Kotlin writes it (password("x")).
    if (match && match[0].endsWith("(")) from = setterCall(text, match.index, from - 1) ? from - 1 : -1;
    if (from < 0) {
      keywords.lastIndex = found.index + 1;
      continue;
    }
    keywords.lastIndex = Math.max(valueLiterals(text, from, spans), found.index + 1);
  }
  if (!spans.length) return text;
  let out = "";
  let at = 0;
  for (const [from, to] of spans) {
    if (from < at) continue;
    out += text.slice(at, from) + HIDDEN;
    at = to;
  }
  return out + text.slice(at);
}

/** The rules that look at a line or so at a time, over one piece of text. */
function redactPiece(text: string): string {
  return redactPieceAfterNetrc(hideNetrc(redactPieceBeforeNetrc(text)));
}

/**
 * Go's and MySQL's addresses without a scheme: user:password@tcp(host:3306)/db. Read back from each
 * "@tcp(" to the start of its word, so a long text costs its length. The password is hidden up to
 * that "@", the last before the host, as it may hold "@", "/" or "(" itself; a word that starts
 * inside brackets (Open(user:password@tcp(...)) is read from the bracket. A value put in (%s,
 * ${x}, {x}) is no password written here.
 */
function hideDsnPasswords(text: string): string {
  if (!/@(?:tcp|udp|unix)\(/.test(text)) return text;
  const word = " \t\r\n\"'`<>";
  const part = `${word}@/()`;
  let out = "";
  let done = 0;
  for (const found of text.matchAll(/@(?:tcp|udp|unix)\(/g)) {
    const at = found.index;
    const back = (stops: string) => {
      let start = at;
      while (start > done && at - start < 400 && !stops.includes(text[start - 1]!)) start--;
      return start;
    };
    for (const start of [back(word), back(part)]) {
      // user:password, the user a plain name, the password anything up to the "@".
      const colon = text.indexOf(":", start);
      if (colon < 0 || colon >= at - 1 || !/^[\w.-]{1,100}$/.test(text.slice(start, colon))) continue;
      const password = text.slice(colon + 1, at);
      if (/^[%{$]/.test(password) || password.startsWith(HIDDEN)) break;
      out += text.slice(done, colon + 1) + HIDDEN;
      done = at;
      break;
    }
  }
  return out + text.slice(done);
}

function redactPieceBeforeNetrc(text: string): string {
  const hidden = HIDDEN;
  // Well-known token shapes, wherever they appear; then a JSON web token, signed or not: an
  // unsigned one ends in a bare dot and still carries its claims (jwtSpans).
  const shown = hideDsnPasswords(hideJwts(text.replace(TOKEN_SHAPES, hidden), hidden))
    // Webhook addresses are the secret themselves: anyone holding one can post as the app.
    .replace(/(https?:\/\/(?:hooks\.slack\.com\/(?:services|workflows|triggers)|(?:[\w-]+\.)?discord(?:app)?\.com\/api\/webhooks|[\w-]+\.webhook\.office\.com\/webhookb2)\/)[^\s"'<>)]+/gi, `$1${hidden}`)
    // The sign-in part of an address, up to the last "@" before the path, since a password may
    // itself hold an "@" (postgres://user:…@…@host): its password, with a user or without one
    // (redis://:password@host), or a token given as the user (https://<token>@dev.azure.com).
    .replace(/\b([a-z][a-z0-9+.-]{0,30}:\/\/)([^\s/?#'"<>]*)@/gi, (all, scheme: string, userinfo: string) => {
      const colon = userinfo.indexOf(":");
      const user = colon < 0 ? userinfo : userinfo.slice(0, colon);
      if (user.includes(hidden)) return all;
      if (tokenLike(user)) return `${scheme}${hidden}@`;
      return colon < 0 || colon === userinfo.length - 1 || userinfo.slice(colon + 1).startsWith(hidden) ? all : `${scheme}${user}:${hidden}@`;
    })
    // A Telegram bot's token in its address: /bot<id>:<token>/sendMessage. The id is not the secret.
    .replace(/(\/bot\d{6,}:)[A-Za-z0-9_-]{30,}/g, `$1${hidden}`)
    // npm's token set from the command line, its value after a space: npm config set //registry/:_authToken x.
    .replace(/((?:^|[\s"'/:])_authToken[ \t]+)(?![$%]|\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"']+)/g, `$1${hidden}`)
    // A shared access signature in an address: ...?sv=2022&sig=….
    .replace(/([?&;]sig=)[^\s&"'<>;]+/gi, `$1${hidden}`)
    // A signed address of Google Cloud Storage or S3 works for anyone who holds it, until it ends.
    .replace(/([?&]x-(?:goog|amz)-signature=)(?!\[redacted\])[^\s&#"'<>]+/gi, `$1${hidden}`)
    // A key or token given as a query parameter of an address: ?key=..., &access_token=..., &code=...
    .replace(/([?&](?:key|api[_-]?key|access[_-]?token|id[_-]?token|token|auth|signature|code|client[_-]?secret|secret|password|pwd)=)(?!\[redacted\])[^\s&#"'<>]+/gi, `$1${hidden}`)
    // Headers: "Authorization: Bearer x", "x-switchyard-token: x", "X-Api-Key: x". An x- name is
    // only looked at from its start, so a long run of "x-x-x-" is read once, not once per "x-".
    // A cookie header carries every cookie to the end of its value (a=b; session=x): all of it is
    // hidden. Only a cookie's value counts, pairs or one random-looking value: not a comparison
    // (cookie == null), a package's version ("cookie": "^0.7.1") or a cookie's name (COOKIE = "app_session").
    .replace(/\b((?:set-)?cookie)(["'`]?[ \t]*[:=](?![=>])[ \t]*["'`]?)(?!\[redacted\])([^\n"'`}]*)/gi, (all, name: string, gap: string, value: string) => {
      let end = value.length;
      while (end > 0 && " \t\r,;".includes(value[end - 1]!)) end--;
      const kept = value.slice(0, end);
      if (!kept || interpolationOnly(`\`${kept}\``) || !(cookiePairs(kept) || randomLooking(kept))) return all;
      return `${name}${gap}${hidden}${value.slice(kept.length)}`;
    })
    // In a template (`Bearer ${token}`) a value put in is code, not the secret: it is left as it is.
    // An x- name in the sign-in part of an address (https://x-access-token:T@github.com) is a user
    // name; the rule for addresses above hid its password.
    .replace(/\b(authorization|proxy-authorization|(?<![\w-])x-[\w-]*(?:token|key|secret)(?<!:\/\/[^\s/@]{0,200})|api-key)(["'`]?\s*[:=]\s*["'`]?)((?:(?:bearer|basic|token)\s+)?)([^\s"'`,;]+)/gi, (all, name: string, gap: string, scheme: string, value: string) =>
      (gap.endsWith("`") && /^(?:\$\{[^}]*\})+$/.test(value) ? all : `${name}${gap}${hidden}`))
    // A token after its scheme on the same line, with a digit in it: "Bearer authentication" in prose
    // and YAML's "scheme: bearer" before the next line are words.
    .replace(/\b(bearer[ \t]+)([A-Za-z0-9._~+/=-]{12,})/gi, (all, scheme: string, token: string) => (/\d/.test(token) ? `${scheme}${hidden}` : all))
    // Headers in a "headers" object, under any name that says what they hold: {"X-Custom-Auth": "x"},
    // headers: { "Session-Id": "x" }, and Python's headers = {...} and headers={...}. Only the
    // object's own level is read, so it costs its length.
    .replace(/((?:["']headers["']|\bheaders)\s*[:=]\s*\{)([^{}]{0,20000})\}/gi, (all, open: string, inner: string) =>
      `${open}${inner.replace(HEADER_SECRET, (one, head: string, _quote: string, name: string, value: string) =>
        (!HEADER_SECRET_NAME.test(name) || value.slice(1, -1) === hidden || !value.slice(1, -1) ? one : `${head}${value[0]}${hidden}${value[0]}`))}}`);
  // A user and password together, as Docker's config.json ("auth": "<user:password in base64>") and npm's
  // .npmrc ("_auth": "...", _auth=...) keep them: the name alone, so "author" and "oauth" stay.
  // Looked for only where "auth" is: tried at every place, the pattern costs more than most.
  return /auth/i.test(shown) ? shown.replace(/((?<![\w-])["']?_?auth["']?\s*[:=]\s*)(?!\[redacted\])("[^"\n]{3,}"|'[^'\n]{3,}'|`[^`\n]{3,}`|[^\s"'`,}\n]{3,})/gi, (all, head: string, value: string) => (plainCodeValue(head, value, "") || interpolationOnly(value) ? all : `${head}${hidden}`)) : shown;
}

function redactPieceAfterNetrc(text: string): string {
  const hidden = HIDDEN;
  // PowerShell's plain text made secure first: ConvertTo-SecureString "x" -AsPlainText, or -String
  // "x". Read after the rules below, the command itself would be taken for the value of the name
  // before it ($password = ConvertTo-SecureString "x") or of a flag (-Password (ConvertTo-...)).
  const secure = text.replace(/(\bConvertTo-SecureString\b(?:\s+-(?:AsPlainText|Force)\b)*\s+(?:-String\s+)?)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"'$(\-][^\s)]*)/gi, `$1${hidden}`);
  const settings = hideSetEnvironment(hideDockerEnv(hideYamlBlocks(hideTripleQuoted(secure))))
    // Settings in the environment's style: API_TOKEN=..., DB_PASSWORD: ..., PASSWORD := ... (Make),
    // and names whose last parts say what they hold: DB_PASS, OPENAI_KEY, STRIPE_SK, BASIC_AUTH.
    // AUTH and PWD count only as a whole last part (GIT_AUTHOR_NAME and the shell's PWD hold none),
    // and a name that says what the secret is like (PASSWORD_MIN_LENGTH, TOKEN_URL) holds none either.
    // The name is looked over first and then taken whole, so a long name costs no more than its length.
    .replace(/\b(?=[A-Z0-9_]*?(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL)|(?:[A-Z0-9]*_)+?(?:KEY|PASS|PASSPHRASE|SK|PAT|PW|PWD|DSN|AUTH)(?![A-Z0-9]))([A-Z][A-Z0-9_]*)(\s*(?:::=|:=|\?=|\+=|[=:])\s*)("[^"\n]*"|'[^'\n]*'|[^\s"'\n]+)/g,
      (all: string, name: string, separator: string, value: string, at: number, whole: string) => (plainEnvValue(name, value, whole.charAt(at + all.length)) ? all : `${name}${separator}${hidden}${statementEnd(value)}`));
  // And in code, JSON, ini files, connection strings and addresses: token=..., "password": "...",
  // ?api_key=..., aws_secret_access_key = ..., AccountKey=...;, Pwd=... (not the mark «secret:name»).
  // The name may carry a prefix (db_password, clientSecret) and a suffix (secretKey, password_hash).
  // A type named before the value first (password: str = "x"): the type alone would pass for a declaration.
  const named = (match: RegExpExecArray, whole: string) => {
    const [all, head, value] = match as unknown as [string, string, string];
    // The sign-in part of an address whose password is already hidden (https://x-access-token:…@github.com/x):
    // the host and path after it are no part of the value.
    if (value.startsWith(`${HIDDEN}@`)) return all;
    return plainCodeValue(head, value, whole.charAt(match.index - 1), whole, match.index, match.index + all.length) ? all : `${head}${hidden}${statementEnd(value)}`;
  };
  const coded = hideMoreLiterals(atKeywords(atKeywords(settings, TYPED_SECRET, named, true), CODE_SECRET, named));
  // Command-line flags (--token x, --db_password x) and XML settings (<password>x</password>,
  // <add key="DbPassword" value="x" />), each read by a scanner of its own.
  return hideCurlCookies(hideCredentialPairs(hideHeaderPairs(hideSql(hideXml(hideFlags(coded))))))
    // A user and password given together: curl -u me:pass, --user me:pass (not docker's -u 1000:1000).
    .replace(/((?:^|\s)(?:-u|--user|--proxy-user)(?:\s+|=)["']?(?!\d+:\d+\b)[^\s"':]+:)(?!\[redacted\])[^\s"']+/g, `$1${hidden}`)
    // A password glued to its flag: mysql -pPASS, and sshpass -p PASS.
    .replace(/(\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlsh|mariadb|mariadb-dump|mariadb-admin|mycli)\b[^\n|;&]{0,200}?\s-p)(?!\[redacted\])("[^"]*"|'[^']*'|[^\s"']+)/g, `$1${hidden}`)
    .replace(/(\bsshpass\s+-p\s*)(?!\[redacted\])("[^"]*"|'[^']*'|\S+)/g, `$1${hidden}`)
    // Tools whose password follows a short flag of their own. Each looks no further than its own command.
    // docker, podman, az login -p x; redis-cli -a x; ssh-keygen -N x (and -P, the old one); openssl -k x, -K x, -pass x.
    .replace(/(\b(?:docker|podman|nerdctl|az|oras)\s+login\b[^\n|;&]{0,200}?\s-p(?:\s+|=))(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"']+)/g, `$1${hidden}`)
    .replace(/(\bredis-cli\b[^\n|;&]{0,200}?\s-a\s+)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"']+)/g, `$1${hidden}`)
    .replace(/(\bssh-keygen\b[^\n|;&]{0,200}?\s-[NP]\s+)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"'\-][^\s"']*)/g, `$1${hidden}`)
    .replace(/(\bopenssl\b[^\n|;&]{0,300}?\s-(?:k|K|pass|passin|passout)\s+)(?!\[redacted\]|(?:env|file|fd|stdin)(?::|\s|$))("[^"\n]+"|'[^'\n]+'|[^\s"']+)/g, `$1${hidden}`)
    // sqlcmd and bcp -P x, zip and unzip -P x (a capital P in each); 7-Zip's glued -px.
    .replace(/(\b(?:sqlcmd|bcp|osql|isql|(?:un)?zip)\b[^\n|;&]{0,200}?\s-P\s*)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"'\-][^\s"']*)/g, `$1${hidden}`)
    .replace(/(\b7z[ar]?(?:\.exe)?\b[^\n|;&]{0,200}?\s-p)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"']+)/g, `$1${hidden}`)
    // Windows' net: net use \\srv\share <password> /user:x (also after a drive letter or its options),
    // and net user bob <password> /add. A "*" asks for it instead, and an option is no password.
    .replace(/(\bnet(?:\.exe)?\s+use\b(?:\s+(?:[A-Za-z]:|\*))?\s+(?:\\\\|\/\/)[^\s"']+(?:\s+\/[^\s"']+)*\s+)(?!\[redacted\]|\*(?:\s|$)|\/)("[^"\n]+"|'[^'\n]+'|[^\s"']+)/gi, `$1${hidden}`)
    .replace(/(\bnet(?:\.exe)?\s+user\s+(?!\/)(?:"[^"\n]+"|[^\s"']+)\s+)(?!\[redacted\]|\*(?:\s|$)|\/)("[^"\n]+"|'[^'\n]+'|[^\s"']+)/gi, `$1${hidden}`)
    // GitHub's command line setting a secret from its argument: gh secret set X --body <value>, -b <value>.
    .replace(/(\bgh\s+secret\s+set\b[^\n|;&]{0,200}?\s(?:--body|-b)(?:\s+|=))(?!\[redacted\])("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g, `$1${hidden}`)
    // OpenLDAP's tools: ldapsearch -w <password> (-W asks for it instead).
    .replace(/(\bldap(?:search|modify|add|delete|modrdn|passwd|whoami|compare|exop|url)\b[^\n|;&]{0,200}?\s-w\s+)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"']+)/g, `$1${hidden}`)
    // Java's keytool and jarsigner: -storepass, -keypass and their -src and -dest forms, each one of
    // them in the command (-storepass:env NAME names a variable, not the password).
    .replace(/\b(?:keytool|jarsigner)\b[^\n|;&]*/g, (command) =>
      command.replace(/(\s-(?:src|dest|new)?(?:storepass|keypass|pass)\s+)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"']+)/g, `$1${hidden}`))
    // Samba's tools take the password after the user: smbclient -U me%password.
    .replace(/(\b(?:smbclient|rpcclient|smbcacls|smbget|smbmap)\b[^\n|;&]{0,200}?\s(?:-U|--user)(?:\s+|=)["']?[^\s"'%]*%)(?!\[redacted\])([^\s"']+)/g, `$1${hidden}`)
    // MongoDB's tools: mongo -p <password> (-p alone, before another option, asks for it).
    .replace(/(\bmongo(?:sh|dump|restore|export|import|stat|top|files)?\b[^\n|;&]{0,200}?\s-p\s+)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"'\-][^\s"']*)/g, `$1${hidden}`)
    // Apache's htpasswd -b takes the password last: htpasswd -b file user <password>.
    .replace(/(\bhtpasswd(?:\.exe)?\s+(?:-[A-Za-z]+\s+)*?-[A-Za-z]*b[A-Za-z]*\s+(?:-[A-Za-z]+\s+)*(?:"[^"\n]+"|[^\s"']+)\s+(?:"[^"\n]+"|[^\s"']+)\s+)(?!\[redacted\])("[^"\n]+"|'[^'\n]+'|[^\s"']+)/g, `$1${hidden}`);
}

/** The ";" that ends a statement after a bare value (apiKey;): kept after what is hidden, as it is no part of the value. */
function statementEnd(value: string): string {
  if (/^["'`]/.test(value) || !value.endsWith(";")) return "";
  let end = value.length;
  while (end > 1 && value[end - 1] === ";") end--;
  return value.slice(end);
}

/** Whether a cookie header's value holds a cookie: a name, "=" and a value (session=x). */
function cookiePairs(value: string): boolean {
  return /[\w.-]=[^\s;,=]/.test(value);
}

/** Whether a value looks made up of random letters and digits: twelve or more, both mixed, no spaces, no name's shape. */
function randomLooking(value: string): boolean {
  return value.length >= 12 && /^[\w+/=.~-]+$/.test(value) && /[A-Za-z]/.test(value) && /\d/.test(value) && !NAME_LIKE.test(value) && !dependencyValue(value);
}

/**
 * Whether the user part of an address is a token rather than a name: a long run of letters and
 * digits mixed, such as a personal access token given as the user (https://<token>@dev.azure.com).
 * Shapes known by their prefix (ghp_, glpat-) are hidden before this by TOKEN_SHAPES.
 */
function tokenLike(user: string): boolean {
  if (user.length < 20 || !/^[A-Za-z0-9_~+=%-]+$/.test(user)) return false;
  if (!/\d/.test(user) || !/[A-Za-z]/.test(user)) return false;
  // Names are made of words: a token's characters are spread far more evenly.
  const counts = new Map<string, number>();
  for (const char of user) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) bits -= (count / user.length) * Math.log2(count / user.length);
  return bits >= 3.5;
}

/**
 * Tokens, keys and passwords in commands and outputs, replaced by "[redacted]". Reports are kept,
 * exported and sent to phones, so nothing that grants access may be written into one. Errs on the
 * side of hiding: a setting that merely looks like a secret is hidden too, unless what it is set to
 * plainly is not one (a type, a number of characters, a reference to another setting).
 *
 * Known values and private keys are looked for in the whole text; everything else in pieces of
 * REDACT_CHUNK, so the time it takes grows with the length of the text and no faster.
 */
export function redact(text: string): string;
export function redact(text: string | undefined): string | undefined;
export function redact(text: string | undefined): string | undefined {
  if (!text) return text;
  if (text.length > MAX_SECRET_SCAN) text = text.slice(0, MAX_SECRET_SCAN);
  const whole = hideKnown(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, "[redacted private key]");
  return pieces(whole, REDACT_CHUNK).map(redactPiece).join("");
}

/**
 * Text redacted and then cut to `max` characters. Cutting first could split a secret and leave a
 * piece too short to be known for one; only a little past the cut is read, so a huge text costs
 * no more than a short one.
 */
export function redactCut(text: string | undefined | null, max: number, cutter: (text: string, max: number) => string = (value, most) => value.slice(0, most)): string {
  const value = text ?? "";
  if (!value) return "";
  const margin = max + 4096;
  const clean = redact(value.length > margin ? value.slice(0, margin) : value);
  // What lay past the margin was not read; it is counted (as filler past the cut), never shown.
  const longer = value.length > margin && clean.length > max ? clean + " ".repeat(value.length - margin) : clean;
  return cutter(longer, max);
}

/** Files whose whole point is to hold secrets: their text is never kept in a report, redacted or not. */
const SECRET_FILE = /(?:^|[\\/])(?:\.env(?:\.[\w.-]*)?|[\w.-]*\.env|\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|\.pgpass|\.dockercfg|(?:credentials|secrets?)(?:\.(?:json|ya?ml|toml|ini|txt|csv|xml))?|id_(?:rsa|dsa|ecdsa|ed25519)\w*|[^\\/]*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg|tfvars|tfstate))$/i;
/** A file larger than this is named in a report, but its text is not kept. */
export const MAX_KEPT_FILE = 200_000;

export function secretFile(path: string): boolean {
  return SECRET_FILE.test(path);
}

/**
 * A file change as a report may keep it: secret-looking files and large files are named only, and
 * the text of the others has its secrets taken out, before and after alike, so a diff of the two
 * still lines up.
 */
export function keptChange<T extends { path: string; oldText: string | null; newText: string; truncated?: boolean; secret?: boolean }>(change: T): T {
  if (secretFile(change.path)) return { ...change, oldText: "", newText: "", truncated: true, secret: true };
  if (change.truncated || (change.oldText?.length ?? 0) > MAX_KEPT_FILE || change.newText.length > MAX_KEPT_FILE) return { ...change, oldText: "", newText: "", truncated: true };
  return { ...change, oldText: change.oldText === null ? null : redact(change.oldText), newText: redact(change.newText) };
}

// ---------------- the kind of work ----------------

const DOC_FILE = /(?:^|\/)(?:docs?\/|readme|changelog|license|contributing|security)|\.(?:md|mdx|txt|rst|adoc)$/i;
const VISIBLE_FILE = /\.(?:tsx|jsx|vue|svelte|astro|html?|css|scss|sass|less|styl|ejs|hbs|njk|liquid|erb|cshtml|razor|webmanifest)$|(?:^|\/)(?:components?|pages|views|screens|layouts?|ui|public|static|styles?|templates|app\/(?!api\/))\/|(?:^|\/)(?:manifest\.json|sw\.js|service-worker\.[jt]s)$/i;

/** Commands that put the work somewhere: a deploy, a release, a publish, a server restart. */
const DEPLOY_COMMAND = new RegExp([
  String.raw`\bvercel\b(?:[^\n|;&]*\s--prod\b|\s+(?:deploy|promote|--prod)\b)`,
  String.raw`\bnetlify\s+deploy\b`,
  String.raw`\bwrangler\s+(?:pages\s+)?(?:deploy|publish)\b`,
  String.raw`\bfly(?:ctl)?\s+deploy\b`,
  String.raw`\bfirebase\s+deploy\b`,
  String.raw`\b(?:npm|pnpm|bun|cargo)\s+publish\b`, String.raw`\byarn\s+(?:npm\s+)?publish\b`,
  String.raw`\bdocker\s+(?:push|stack\s+deploy)\b`, String.raw`\bdocker[- ]compose\b[^\n]*\bup\b`,
  String.raw`\bkubectl\s+(?:apply|rollout|set\s+image)\b`, String.raw`\bhelm\s+(?:upgrade|install)\b`,
  String.raw`\bterraform\s+apply\b`, String.raw`\bpulumi\s+up\b`, String.raw`\brailway\s+up\b`, String.raw`\bgit\s+push\s+heroku\b`,
  String.raw`\b(?:serverless|sls)\s+deploy\b`, String.raw`\bansible-playbook\b`, String.raw`\beas\s+(?:submit|update)\b`,
  String.raw`\bsystemctl\s+(?:--user\s+)?(?:restart|reload|start|enable)\b`, String.raw`\bpm2\s+(?:restart|reload|start|deploy)\b`,
  String.raw`(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?|make\s+|just\s+|\.\/|bash\s+|sh\s+|pwsh\s+(?:-\w+\s+)*|powershell\s+(?:-\w+\s+)*)[\w./\\-]*(?:deploy|release|publish|promote)[\w.-]*`,
  String.raw`\bscp\s`, String.raw`\brsync\s[^\n]*\s[\w.@-]+:\S`,
  String.raw`\bssh\s[^\n]*\b(?:git\s+pull|docker|systemctl|pm2|deploy|restart|compose|install|nginx|caddy|service\s)`,
].join("|"), "i");
const RELEASE_COMMAND = /\bgh\s+release\s+(?:create|upload|edit)\b|\bgit\s+push\b[^\n]*(?:--tags|--follow-tags|\s(?:refs\/tags\/)?v\d[\w.-]*)|\bgit\s+tag\s+(?:-a\s+|-s\s+)?v?\d/i;
const PUSH_COMMAND = /\bgit\s+push\b/i;
const PR_COMMAND = /\bgh\s+pr\s+(?:create|merge)\b|\bglab\s+mr\s+create\b/i;
const SERVER_COMMAND = /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:dev|start|serve|preview)\b|\bvite(?:\s+(?:dev|preview|serve))?\b|\bnext\s+(?:dev|start)\b|\bastro\s+(?:dev|preview)\b|\bpython\d*\s+-m\s+http\.server\b|\bnpx\s+(?:serve|http-server)\b/i;

/** What kind of command it is, when it is one worth listing in a report. */
export function commandKind(command: string): NotableCommand["kind"] | undefined {
  if (/\bgh\s+release\b|\bgit\s+tag\b/i.test(command) || RELEASE_COMMAND.test(command)) return "release";
  if (DEPLOY_COMMAND.test(command)) return "deploy";
  if (PR_COMMAND.test(command)) return "pr";
  if (PUSH_COMMAND.test(command)) return "push";
  if (SERVER_COMMAND.test(command)) return "server";
  return undefined;
}

const has = (rule: RegExp, ...texts: (string | undefined)[]) => texts.some((text) => text && rule.test(text));

/**
 * The kind of work, from what was asked, what changed, what ran and what the agent said, with the
 * reason in a few words. A deploy is told by its commands, not by the word alone; a fix by what was
 * asked; documentation by the files; a feature by new files, visible files or what was asked.
 */
export function detectKind(input: { prompt: string; finalMessage?: string; files: string[]; added?: string[]; commands: string[] }): { kind: WorkKind; why: string; visible: boolean } {
  const prompt = input.prompt.slice(0, 6000);
  const said = (input.finalMessage ?? "").slice(0, 6000);
  const files = input.files.map((file) => file.replace(/\\/g, "/"));
  const visible = files.some((file) => VISIBLE_FILE.test(file));
  const deploys = input.commands.filter((command) => DEPLOY_COMMAND.test(command) || RELEASE_COMMAND.test(command));
  const askedToShip = /\b(?:deploy(?:ed|ing|s)?|release|promote|publish|ship\s+it|go\s+live|roll\s*out|to\s+prod(?:uction)?|on\s+the\s+server|live\s+on)\b/i.test(prompt);
  if (deploys.length && (askedToShip || !files.length || deploys.some((command) => DEPLOY_COMMAND.test(command)))) {
    return { kind: "deploy", why: `it ran ${oneCommand(deploys[0]!)}`, visible };
  }
  if (askedToShip && input.commands.some((command) => PUSH_COMMAND.test(command))) return { kind: "deploy", why: "it was asked to ship the work and pushed it", visible };
  const fixWords = /\b(?:fix(?:es|ed|ing)?|bug(?:s|gy)?|broken|crash(?:es|ed|ing)?|error|regression|does(?:n't| not) work|not working|fails?|failing|wrong|exception|issue|glitch|flaky)\b/i;
  if (has(fixWords, prompt)) return { kind: "bugfix", why: "it was asked to fix something", visible };
  if (files.length && files.every((file) => DOC_FILE.test(file))) return { kind: "docs", why: "only documentation changed", visible: false };
  if (/\b(?:refactor(?:ing)?|clean\s*up|rename|restructure|simplif(?:y|ied)|tidy|reorgani[sz]e|extract|dedupe|move\s+\w+\s+to)\b/i.test(prompt)) return { kind: "refactor", why: "it was asked to restructure code", visible };
  if (/\b(?:add|build|create|implement|make|new|feature|page|screen|app|pwa|ui|design|redesign|support)\b/i.test(prompt) || (input.added?.length ?? 0) > 0 || visible) {
    return { kind: "feature", why: visible ? "it changed what people see" : input.added?.length ? "it added new files" : "it was asked to add something", visible };
  }
  if (has(fixWords, said) && files.length) return { kind: "bugfix", why: "the agent says it fixed something", visible };
  return { kind: "other", why: "", visible };
}

const oneCommand = (command: string) => {
  const flat = command.replace(/\s+/g, " ").trim();
  return flat.length > 60 ? `${flat.slice(0, 59)}…` : flat;
};

// ---------------- links ----------------

const URL_IN_TEXT = /\bhttps?:\/\/[^\s"'<>`\]\[{}|\\^]+/gi;
/** Addresses that are never what someone wants to open from a report. */
const JUNK_URL = /(?:json-schema\.org|w3\.org|schemas\.|xmlns|example\.(?:com|org)|localhost:\d+\/__|registry\.npmjs\.org|npmjs\.(?:com|org)\/(?:package\/)?npm|docs\.npmjs|nodejs\.org\/api|go\.microsoft\.com\/fwlink|aka\.ms\/|\$\{|%7B|\.git$|github\.com\/[^/\s]+\/[^/\s]+\/(?:blob|tree|raw)\/|githubusercontent\.com|gravatar|shields\.io|fonts\.(?:googleapis|gstatic)\.com|cdn\.jsdelivr|unpkg\.com)/i;
const LOCAL_HOST = /^(?:localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\]|[\w-]+\.localhost)$/i;
const LAN_HOST = /^(?:10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|[\w-]+\.local)$/i;
const DEPLOY_HOST = /\.(?:vercel\.app|netlify\.app|pages\.dev|workers\.dev|fly\.dev|herokuapp\.com|onrender\.com|railway\.app|up\.railway\.app|web\.app|firebaseapp\.com|github\.io|azurewebsites\.net|azurestaticapps\.net|cloudfront\.net|amplifyapp\.com|surge\.sh|deno\.dev|ts\.net|vercel\.sh|render\.com|glitch\.me|replit\.app|run\.app|appspot\.com)$/i;
const DASHBOARD = /^(?:vercel\.com|app\.netlify\.com|dash\.cloudflare\.com|fly\.io|console\.firebase\.google\.com|dashboard\.heroku\.com|dashboard\.render\.com|railway\.app|console\.cloud\.google\.com|portal\.azure\.com)$/i;
/** Words before an address that say it is the deployed thing. */
const LIVE_WORDS = /\b(?:production|prod|live|deployed|deployment complete|visit|website url|site url|available at|running at|is up at|now at|published|hosted|url:|domain|aliased|open it)\b/i;
const PREVIEW_WORDS = /\b(?:preview|unique deploy|staging|draft)\b/i;
const DASH_WORDS = /\b(?:inspect|logs?|build logs|dashboard|monitor|admin|settings)\b/i;

const RANK: Record<ReportLink["kind"], number> = { live: 0, release: 1, pr: 2, preview: 3, other: 4, commit: 5 };

/** One address cleaned of what sentences put around it: a closing bracket, a full stop, a quote. */
function cleanUrl(raw: string): string {
  let url = raw.replace(/[.,;:!?'"*_~]+$/, "");
  // A closing bracket belongs to the address only when it opened one.
  while (/[)\]]$/.test(url) && (url.match(/\(/g)?.length ?? 0) < (url.match(/\)/g)?.length ?? 0)) url = url.slice(0, -1).replace(/[.,;:!?'"*_~]+$/, "");
  // A site's root reads better without its slash; the address is the same.
  return /^https?:\/\/[^/]+\/$/i.test(url) ? url.slice(0, -1) : url;
}

const shortHost = (url: URL) => `${url.host}${url.pathname !== "/" ? url.pathname.replace(/\/$/, "") : ""}`.slice(0, 70);

/**
 * The links the work left, from the texts it produced: the agent's last message, the output of
 * its deploy and release commands, and any other command's output (where only pull requests,
 * releases and local servers count; everything else there is mostly noise). Each address once,
 * the deployed ones first.
 */
export function extractLinks(sources: { text: string; from: "message" | "deploy" | "command" | "server" }[], options: { deploying?: boolean } = {}): ReportLink[] {
  const found = new Map<string, ReportLink & { order: number }>();
  let order = 0;
  for (const source of sources) {
    for (const line of source.text.slice(0, 400_000).split("\n")) {
      if (!line.includes("http")) continue;
      for (const match of line.matchAll(URL_IN_TEXT)) {
        const url = cleanUrl(match[0]);
        if (JUNK_URL.test(url) || url.length > 400) continue;
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          continue;
        }
        const before = line.slice(0, match.index).slice(-60);
        const link = classify(parsed, url, before, source.from, options.deploying === true);
        if (!link) continue;
        const key = url.replace(/\/$/, "").toLowerCase();
        const known = found.get(key);
        if (!known || RANK[link.kind] < RANK[known.kind]) found.set(key, { ...link, order: known?.order ?? order++ });
      }
    }
  }
  return [...found.values()].sort((a, b) => RANK[a.kind] - RANK[b.kind] || a.order - b.order).slice(0, 14).map(({ order: _order, ...link }) => link);
}

function classify(url: URL, href: string, before: string, from: string, deploying: boolean): ReportLink | undefined {
  const host = url.hostname.toLowerCase();
  const path = url.pathname;
  const port = url.port ? ` (port ${url.port})` : "";
  if (LOCAL_HOST.test(host)) return { url: href, kind: "preview", label: `This computer${port}`, from };
  if (LAN_HOST.test(host)) return { url: href, kind: from === "message" || from === "deploy" ? "live" : "preview", label: `${url.host} on your network`, from };
  if (/^(?:github\.com|gitlab\.com|bitbucket\.org)$/.test(host)) {
    const release = path.match(/\/releases\/tag\/([^/]+)/);
    if (release) return { url: href, kind: "release", label: `Release ${decodeURIComponent(release[1]!)}`, from };
    if (/\/releases\/?$/.test(path)) return { url: href, kind: "release", label: "Releases", from };
    const pr = path.match(/\/(?:pull|merge_requests|pull-requests)\/(\d+)/);
    if (pr) return { url: href, kind: "pr", label: `Pull request #${pr[1]}`, from };
    const opening = path.match(/\/pull\/new\/(.+)$/);
    if (opening) return { url: href, kind: "other", label: `Open a pull request for ${decodeURIComponent(opening[1]!)}`, from };
    const commit = path.match(/\/commit\/([0-9a-f]{7,40})/i);
    if (commit) return { url: href, kind: "commit", label: `Commit ${commit[1]!.slice(0, 8)}`, from };
    const run = path.match(/\/actions\/runs\/(\d+)/);
    if (run) return { url: href, kind: "other", label: "Build run", from };
    // A repository's own page, named in passing, is not worth a link unless the agent wrote it.
    return from === "message" ? { url: href, kind: "other", label: shortHost(url), from } : undefined;
  }
  if (DASHBOARD.test(host) || (DASH_WORDS.test(before) && !LIVE_WORDS.test(before))) {
    return from === "message" || from === "deploy" ? { url: href, kind: "other", label: `${DASHBOARD.test(host) ? "Dashboard" : "Logs"}: ${shortHost(url)}`, from } : undefined;
  }
  if (from === "command") return undefined;
  if (DEPLOY_HOST.test(host) || /\.ts\.net$/.test(host) || from === "deploy" || LIVE_WORDS.test(before) || (deploying && from === "message")) {
    const preview = PREVIEW_WORDS.test(before) || /--/.test(host.split(".")[0] ?? "");
    return { url: href, kind: "live", label: `${preview ? "Deploy preview: " : ""}${shortHost(url)}`, from };
  }
  return { url: href, kind: "other", label: shortHost(url), from };
}

// ---------------- where each file changed ----------------

/** The stretches of lines each file in a unified diff changed, numbered as in the file after it. */
export function hunkLocations(diff: string): ReportLocation[] {
  const out: ReportLocation[] = [];
  let path = "";
  let newLine = 0;
  let current: ReportLocation | undefined;
  let gap = 0;
  let inHunk = false;
  const close = () => {
    if (current) out.push(current);
    current = undefined;
  };
  for (const line of diff.split("\n")) {
    const file = line.match(/^diff --git a\/.+? b\/(.+)$/);
    if (file) {
      close();
      path = file[1]!;
      inHunk = false;
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      close();
      newLine = Number(hunk[1]);
      gap = 0;
      inHunk = true;
      continue;
    }
    // The file's header (names, modes) comes before its first hunk.
    if (!path || !inHunk) continue;
    const type = line[0];
    if (type === "+" || type === "-") {
      // Changes a few unchanged lines apart are one place, not two.
      if (current && gap > 3) close();
      const at = Math.max(1, newLine);
      current ??= { path, start: at, end: at, added: 0, removed: 0 };
      if (type === "+") {
        current.added++;
        current.end = Math.max(current.end, newLine);
        newLine++;
      } else {
        current.removed++;
        current.end = Math.max(current.end, at);
      }
      gap = 0;
    } else if (type === " ") {
      newLine++;
      gap++;
    }
  }
  close();
  return out.slice(0, 120);
}

/** "src/a.ts:12-30, 45" for each file, in the order of the diff. */
export function locationText(locations: ReportLocation[]): string[] {
  const byFile = new Map<string, string[]>();
  for (const at of locations) byFile.set(at.path, [...(byFile.get(at.path) ?? []), at.start === at.end ? `${at.start}` : `${at.start}-${at.end}`]);
  return [...byFile].map(([path, ranges]) => `${path}:${ranges.join(", ")}`);
}

// ---------------- commands ----------------

/** A minimal view of the activity record, so this file needs nothing from the report itself. */
interface ActivityLike {
  t: number;
  ev: string;
  id?: string;
  title?: string;
  kind?: string;
  status?: string;
  input?: string;
  output?: string;
  exitCode?: number;
}

const LOOKS_LIKE_COMMAND = /^(?:[\w./\\-]+\s|cd\s|git\s|gh\s|npm\s|npx\s|bun\s|bunx\s|pnpm\s|yarn\s|ssh\s|scp\s|docker\s|kubectl\s|python|node\s|cargo\s|go\s|make\s|curl\s|powershell|pwsh)/i;

/** The shell commands among an agent's tool calls, each with its output and how it ended. */
export function commandsFrom(activity: ActivityLike[]): CommandRun[] {
  const ends = new Map(activity.filter((a) => a.ev === "tool_end" && a.id).map((a) => [a.id!, a]));
  const out: CommandRun[] = [];
  for (const call of activity) {
    if (call.ev !== "tool") continue;
    const input = (call.input ?? "").trim();
    const isCommand = call.kind === "execute" || (input && !input.startsWith("{") && LOOKS_LIKE_COMMAND.test(input));
    if (!isCommand || !input) continue;
    const end = call.id ? ends.get(call.id) : undefined;
    out.push({ id: call.id, command: input, output: end?.output ?? "", exitCode: end?.exitCode, status: end?.status ?? call.status, at: call.t, durationMs: end ? end.t - call.t : undefined });
  }
  return out;
}

const outcomeOf = (run: CommandRun): NotableCommand["outcome"] =>
  typeof run.exitCode === "number" ? (run.exitCode === 0 ? "passed" : "failed")
  : run.status === "failed" ? "failed"
  : /\b(?:error|failed|fatal|denied|rejected)\b/i.test(run.output.slice(-2000)) && !/\b0 (?:errors?|failed)\b/i.test(run.output.slice(-2000)) ? "failed"
  : run.status === "completed" ? "passed" : "unknown";

/** The commands that shipped, pushed or served something: what a reader of the report needs to know ran. */
export function notableCommands(runs: CommandRun[]): NotableCommand[] {
  const out: NotableCommand[] = [];
  for (const run of runs) {
    const kind = commandKind(run.command);
    if (!kind) continue;
    out.push({ command: redact(run.command).slice(0, 400), outcome: outcomeOf(run), kind, output: run.output ? redact(run.output.slice(-1500)) : undefined });
  }
  return out.slice(-20);
}

// ---------------- deploys ----------------

const PLATFORMS: [RegExp, string][] = [
  [/\bvercel\b/i, "Vercel"], [/\bnetlify\b/i, "Netlify"], [/\bwrangler\b/i, "Cloudflare"], [/\bfly(?:ctl)?\s+deploy\b/i, "Fly.io"],
  [/\bfirebase\b/i, "Firebase"], [/\bgh\s+release\b/i, "GitHub Releases"], [/\bnpm\s+publish\b|\bpnpm\s+publish\b|\byarn\s+(?:npm\s+)?publish\b|\bbun\s+publish\b/i, "npm"],
  [/\bcargo\s+publish\b/i, "crates.io"], [/\bdocker\s+push\b/i, "a container registry"], [/\bkubectl\b|\bhelm\b/i, "Kubernetes"], [/\brailway\b/i, "Railway"],
  [/\bheroku\b/i, "Heroku"], [/\bterraform\b/i, "Terraform"],
];

/** What a deploy put where: the version, the tags pushed, the servers and platforms, and how to see it is live. */
export function deployFacts(runs: CommandRun[], links: ReportLink[], diff = ""): DeployFacts {
  const tags = new Set<string>();
  const where = new Set<string>();
  const check: string[] = [];
  const services: { host: string; unit: string; tool: string }[] = [];
  for (const run of runs) {
    const command = run.command;
    for (const match of command.matchAll(/\bgit\s+tag\s+(?:-[as]\s+)?(?:-m\s+(?:"[^"]*"|'[^']*'|\S+)\s+)?(v?\d[\w.+-]*)/gi)) tags.add(match[1]!);
    for (const match of command.matchAll(/\bgit\s+push\b[^\n;&|]*?\s(?:refs\/tags\/)?(v\d[\w.+-]*)\b/gi)) tags.add(match[1]!);
    for (const match of command.matchAll(/\bgh\s+release\s+create\s+(v?\d[\w.+-]*)/gi)) tags.add(match[1]!);
    for (const match of run.output.matchAll(/\[new tag\]\s+(\S+)/g)) tags.add(match[1]!);
    for (const [rule, name] of PLATFORMS) if (rule.test(command) && (DEPLOY_COMMAND.test(command) || RELEASE_COMMAND.test(command))) where.add(name);
    // A server reached over ssh, scp or rsync, by the name the user gave it.
    const ssh = command.match(/\bssh\s+(?:-\w+(?:\s+(?!-)[^\s@]+)?\s+)*(?:[\w.-]+@)?([\w.-]+)/i);
    if (ssh && DEPLOY_COMMAND.test(command)) where.add(`the server "${ssh[1]}"`);
    const copy = command.match(/\b(?:scp|rsync)\b[^\n]*?\s(?:[\w.-]+@)?([\w.-]+):\S/i);
    if (copy) where.add(`the server "${copy[1]}"`);
    const unit = command.match(/\bsystemctl\s+(?:--user\s+)?(?:restart|reload|start)\s+([\w@.-]+)/i);
    if (unit) services.push({ host: ssh?.[1] ?? "", unit: unit[1]!, tool: "systemctl" });
    const pm2 = command.match(/\bpm2\s+(?:restart|reload|start)\s+([\w@.-]+)/i);
    if (pm2) services.push({ host: ssh?.[1] ?? "", unit: pm2[1]!, tool: "pm2" });
    if (/\bdocker[- ]compose\b[^\n]*\bup\b/i.test(command)) services.push({ host: ssh?.[1] ?? "", unit: "", tool: "docker" });
  }
  // A version the diff set, when no tag says it.
  const bumped = diff.match(/^\+\s*"version"\s*:\s*"([^"]+)"/m)?.[1] ?? diff.match(/^\+\s*version\s*=\s*"([^"]+)"/m)?.[1];
  const version = [...tags].find((tag) => /^v?\d+\.\d+/.test(tag))?.replace(/^v/, "") ?? bumped;
  for (const link of links) {
    if (link.kind !== "live") continue;
    try {
      const host = new URL(link.url).host;
      if (![...where].some((place) => place.includes(host))) where.add(host);
    } catch {
      // not an address after all
    }
  }
  const live = links.filter((link) => link.kind === "live").slice(0, 2);
  for (const link of live) check.push(`Open ${link.url} and check it shows the change${version ? ` (version ${version})` : ""}.`);
  if (live[0]) check.push(`Or from a terminal: curl -sI ${live[0].url} (expect HTTP 200).`);
  for (const service of services.slice(0, 2)) {
    const on = service.host ? `ssh ${service.host} ` : "";
    if (service.tool === "systemctl") check.push(`See that the service runs: ${on}systemctl status ${service.unit}`);
    else if (service.tool === "pm2") check.push(`See that the process runs: ${on}pm2 status ${service.unit}`);
    else check.push(`See that the containers run: ${on}docker ps`);
  }
  const release = links.find((link) => link.kind === "release");
  if (release) check.push(`Open the release page and check its notes and files: ${release.url}`);
  if (where.has("npm")) check.push("Check the published version: npm view <package> version");
  if (!check.length && tags.size) check.push(`Check the tag reached the remote: git ls-remote --tags origin ${[...tags][0]}`);
  return { version, tags: [...tags].slice(0, 6), where: [...where].slice(0, 6), check: check.slice(0, 5) };
}

// ---------------- what the agent said ----------------

const sentences = (text: string) => text.replace(/```[\s\S]*?```/g, " ").split(/(?<=[.!?])\s+|\n+/).map((s) => s.replace(/^[\s>#*\-•\d.)]+/, "").replace(/\*\*|__|`/g, "").trim()).filter((s) => s.length > 12);

/** What the agent said caused a bug, when it said so. */
export function causeFrom(text: string): string | undefined {
  const found = sentences(text).find((s) => /\b(?:root cause|the cause|caused by|was caused|because|the (?:bug|problem|issue) was|due to|happened when|the reason)\b/i.test(s));
  return found ? (found.length > 400 ? `${found.slice(0, 399)}…` : found) : undefined;
}

/** What the agent said it left open, could not do, or wants checked. */
export function openFrom(text: string): string[] {
  return sentences(text).filter((s) => /\b(?:todo|not yet|left open|remaining|still need|could not|couldn't|can't|cannot|didn't|did not|wasn't able|unable|skipped|manual(?:ly)?|follow-?up|known issue|risk|caveat|warning|be aware|untested|not tested|needs? (?:a )?(?:review|check|restart))\b/i.test(s))
    .slice(0, 5).map((s) => (s.length > 300 ? `${s.slice(0, 299)}…` : s));
}
