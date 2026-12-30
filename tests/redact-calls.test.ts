// What the twelfth review found the secret rules missing or wrongly refusing (src/reportkit.ts
// redact, src/toolbox/git/judge.ts holdsSecret), both ways: defaults behind upper-case names,
// secrets set by a call (the environment, SQL, PHP's define, a header, a credential, a builder) and
// values over several lines are caught by the commit scan and hidden in reports; versions, hashes,
// signatures, public key tokens and labels pass. Each changed rule is also given long adversarial input.
import "./home";
import { describe, expect, test } from "bun:test";
import { redact } from "../src/reportkit";
import { holdsSecret } from "../src/toolbox/git/scan";

// The processor time this test's process spent, in milliseconds, rather than the time on the clock:
// other programs busy on the machine stretch the one but not the other, and a rule that read its
// input again from each place still costs seconds of it.
function cpuTime(work: () => unknown): number {
  const once = () => {
    const started = process.cpuUsage();
    work();
    return process.cpuUsage(started).user / 1000;
  };
  // The process's own time includes the collector's threads, which a shared build server can stall
  // for seconds at a time: a slow first measure is taken again, and the quicker one counts.
  const first = once();
  return first < 1000 ? first : Math.min(first, once());
}

/** A random-looking secret: the value most "caught" cases below carry. */
const S = "Xk9mQ2vL7pRt4Wz8";

/** [file, line, the secret in it]: each holds a secret, which the scan finds and redact() hides. */
const CAUGHT: [string, string, string][] = [
  // A default behind an upper-case name (1).
  ["settings.py", 'SECRET_KEY = os.environ.get("SECRET_KEY", "django-insecure-k9#m2v!l7p_rt4wz8q0a")', "django-insecure-k9#m2v!l7p_rt4wz8q0a"],
  ["a.py", `API_KEY = os.getenv("API_KEY", "${S}")`, S],
  ["a.py", 'API_KEY = os.getenv("API_KEY", "hunterhunter")', "hunterhunter"],
  ["a.py", `DB_PASSWORD = os.environ.get("DB_PASSWORD") or "${S}"`, S],
  ["a.cs", `var JWT_SECRET = Environment.GetEnvironmentVariable("JWT_SECRET") ?? "${S}";`, S],
  ["a.rb", `SECRET_TOKEN = ENV.fetch("SECRET_TOKEN", "${S}")`, S],
  ["a.go", `var API_TOKEN = getEnv("API_TOKEN", "${S}")`, S],
  ["settings.py", `JWT_SECRET = config("JWT_SECRET", default="${S}")`, S],
  // SQL, PHP and the environment set by a call (6).
  ["a.sql", `CREATE ROLE app WITH LOGIN PASSWORD '${S}';`, S],
  ["a.sql", `ALTER ROLE app PASSWORD '${S}';`, S],
  ["a.sql", `CREATE ROLE "app" LOGIN CREATEDB ENCRYPTED PASSWORD '${S}' VALID UNTIL 'infinity';`, S],
  ["a.sql", `ALTER LOGIN sa WITH PASSWORD = N'${S}';`, S],
  ["wp-config.php", `define('DB_PASSWORD', '${S}');`, S],
  ["wp-config.php", "define( 'AUTH_KEY', 'k9$#mQ2vL7pRt4Wz8_x!a' );", "k9$#mQ2vL7pRt4Wz8_x!a"],
  ["a.go", `os.Setenv("X_TOKEN", "${S}")`, S],
  ["a.py", `os.putenv("DB_PASSWORD", "${S}")`, S],
  ["a.py", `os.environ.setdefault("API_TOKEN", "${S}")`, S],
  ["a.rs", `std::env::set_var("API_TOKEN", "${S}");`, S],
  ["A.java", `System.setProperty("db.password", "${S}");`, S],
  ["a.ps1", `Set-Item Env:API_TOKEN -Value "${S}"`, S],
  ["a.ps1", `Set-Item -Path Env:API_TOKEN -Value '${S}'`, S],
  // Headers, cookies, builders and credentials (7).
  ["a.go", `req.Header.Set("Authorization", "Bearer ${S}")`, S],
  ["a.cs", `request.AddHeader("X-Api-Key", "${S}");`, S],
  ["a.sh", `curl -b "session=${S}" https://example.org`, S],
  ["a.sh", `curl --cookie "sid=${S}; theme=dark" https://example.org`, S],
  ["A.java", `DataSourceBuilder.create().username("sa").password("${S}").build();`, S],
  ["build.gradle.kts", `    password("${S}")`, S],
  ["a.cs", `var cred = new NetworkCredential("svc", "${S}");`, S],
  ["a.py", `smtp.login(user, "${S}")`, S],
  ["a.py", `server.login("me@example.org", "${S}")`, S],
  // Left visible inside redacted text before (8).
  ["a.sql", `SET PASSWORD FOR 'app'@'%' = PASSWORD('${S}');`, S],
  ["a.py", `SECRET = """\n${S}\n"""`, S],
  ["a.py", `password = '''\n    ${S}\n'''`, S],
  ["config.toml", `api_token = """\n${S}\n"""`, S],
];

/** [file, line]: ordinary code, manifests and labels, which the scan passes. */
const PASSES: [string, string][] = [
  // Manifests and lock files (2).
  ["package.json", '    "jsonwebtoken": "^9.0.2",'],
  ["package.json", '    "@types/jsonwebtoken": "^9.0.6",'],
  ["package.json", '    "@octokit/auth-token": "^5.1.1",'],
  ["package.json", '    "cookie": "~0.7.2",'],
  ["package.json", '    "tough-cookie": "^4.1.4",'],
  ["package.json", '    "csrf-token": ">= 1.0.0 < 2",'],
  ["package.json", '    "token-utils": "github:example/token-utils#v1.4.2",'],
  ["package.json", '    "secret-sauce": "git+https://github.com/example/secret-sauce.git#semver:^2.0.0",'],
  ["package.json", '    "my-token": "workspace:*",'],
  ["package.json", '    "test:token": "node --test test/token.test.js",'],
  ["package-lock.json", '        "cookie": "0.7.1",'],
  ["bun.lock", '    "jsonwebtoken": ["jsonwebtoken@9.0.2", "", { "dependencies": { "jws": "^3.2.2" } }, "sha512-PRp66vJ865SSqOlgqS8hujT5U4AOgMfhrwYIuIhfKaoSCZcirrmASQr8CX7cUg+RMih+hgznrjp99o+W4pJLHQ=="],'],
  ["pnpm-lock.yaml", "      jsonwebtoken: 9.0.2(supports-color@8.1.1)"],
  ["pnpm-lock.yaml", "      '@octokit/auth-token':\n        specifier: ^5.1.1\n        version: 5.1.1"],
  ["build.gradle.kts", 'implementation("io.jsonwebtoken:jjwt-api:0.12.6")'],
  ["build.gradle", "    implementation 'io.jsonwebtoken:jjwt-api:0.12.6'"],
  ["Cargo.toml", 'jsonwebtoken = "9.3.0"'],
  // Typed signatures (3).
  ["a.ts", "function login(user: string, password: string): Promise<Session> {"],
  ["a.ts", "  async refresh(refreshToken: string): Promise<Tokens> {"],
  ["a.ts", "  forget(token: string): void {"],
  ["a.ts", "const check = (secret: string): boolean => secret.length > 0;"],
  ["a.kt", "fun login(user: String, password: String): Boolean {"],
  ["build.gradle.kts", "    val signingPassword: String? by project"],
  // New in 0.23.4 (4).
  ["a.ts", 'const token = randomBytes(32).toString("base64url");'],
  ["a.ts", 'const secret = Buffer.from(raw, "base64url");'],
  ["Api.java", 'if (cookie == null) throw new Failure(401, "This phone is not paired. Open the app.");'],
  ["a.js", 'if (cookie === undefined) return res.status(401).send("Not signed in");'],
  ["a.py", 'cookie = request.cookies.get("session_id")'],
  ["a.ts", 'const COOKIE = "switchyard_session";'],
  // .NET's public key token (5).
  ["web.config", '<assemblyIdentity name="System.Memory" publicKeyToken="cc7b13ffcd2ddd51" culture="neutral" />'],
  ["a.csproj", '<Reference Include="log4net, Version=2.0.8.0, Culture=neutral, PublicKeyToken=669e0ddf0bb1aa2a, processorArchitecture=MSIL">'],
  // Labels (9).
  ["en.json", '{ "password": "Password", "forgotPassword": "Forgot your password?" }'],
  ["de.json", '  "password": "Passwort",'],
  ["en.yml", "  password: Password"],
  ["a.ts", 'const KINDS = { password: "Password", api_key: "API key", token: "Token", login: "User name and password" };'],
  ["a.ts", 'const NAMES = { notify_token: "Access token for the phone" };'],
  // Code this repository writes.
  ["a.ts", "const SECRET_KEY = /pass(?:word|wd|phrase)?$|token|secret|api[-_]?key/i;"],
  ["a.ts", "const TOKEN_PATTERN = /^gh[pousr]_[A-Za-z0-9]{36}$/;"],
  ["a.ts", 'process.env.GIT_CONFIG_KEY_0 = "core.fsmonitor";'],
  ["a.ts", 'export const NOTIFY_TOKEN_STORED = "[stored]";'],
  ["a.ts", 'if (parsed.password) parsed.password = "hidden";'],
  ["a.ts", 'setOpen({ kind: "screen", token: nextKey++ });'],
  ["a.ts", "const { ANTHROPIC_AUTH_TOKEN: _token, ...rest } = env;"],
  ["a.ts", "const API_TOKEN = myToken;"],
  ["a.ts", 'const type = part === "username" ? "password" : "username";'],
  ["a.ts", 'headers.set("Authorization", "Bearer " + token);'],
  ["a.ts", "// A stored secret is shown as «secret:name», token=… stands for the rest."],
  ["a.ts", 'secret({ name: "shop-admin", hosts: ["localhost:3000"], ask: true });'],
  ["release.yml", "        run: apksigner sign --ks app.jks --ks-pass env:KS_PASSWORD app.apk"],
  ["release.yml", '          $env:KEYSTORE_PASSWORD = [guid]::NewGuid().ToString("N")'],
  ["openapi.yaml", "          scheme: bearer\n          bearerFormat: JWT"],
  ["a.ts", 'const demo = { env: { GITHUB_TOKEN: "made-up" }, url: "postgres://shop:made-up-password@db/shop" };'],
];

describe("secrets the twelfth review found missed", () => {
  for (const [file, line, secret] of CAUGHT) {
    test(`${file}: ${line.slice(0, 70)}`, () => {
      expect(holdsSecret(line, file)).toBe(true);
      // Hidden in reports too: the value never remains visible.
      expect(redact(line)).not.toContain(secret);
    });
  }
});

describe("ordinary code the twelfth review found refused", () => {
  for (const [file, line] of PASSES) {
    test(`${file}: ${line.slice(0, 70)}`, () => {
      expect(holdsSecret(line, file)).toBe(false);
    });
  }
  test("versions, package hashes and labels are not hidden in reports either", () => {
    for (const line of [
      '    "jsonwebtoken": "^9.0.2",',
      '    "cookie": "^0.7.1",',
      '    "jsonwebtoken": ["jsonwebtoken@9.0.2", "", {}, "sha512-PRp66vJ865SSqOlgqS8hujT5U4AOgMfhrwYIuIhfKaoSCZcirrmASQr8CX7cUg+RMih+hgznrjp99o+W4pJLHQ=="],',
      "    resolution: {integrity: sha512-PRp66vJ865SSqOlgqS8hujT5U4AOgMfhrwYIuIhfKaoSCZcirrmASQr8CX7cUg+RMih+hgznrjp99o+W4pJLHQ==}",
      'const token = randomBytes(32).toString("base64url");',
      '{ "password": "Password", "forgotPassword": "Forgot your password?" }',
      '<assemblyIdentity name="System.Memory" publicKeyToken="cc7b13ffcd2ddd51" culture="neutral" />',
      "function login(user: string, password: string): Promise<Session> {",
    ]) {
      expect(redact(line), line).toBe(line);
    }
  });
  test("a capitalised word that is no label, and a version that hides a secret, still count", () => {
    expect(holdsSecret('"password": "Abcdefgh"', "a.json")).toBe(true);
    expect(holdsSecret(`"token": "1.2.3(${S})"`, "a.json")).toBe(true);
    expect(holdsSecret(`password: ${S}?`, "a.kts")).toBe(true);
    expect(holdsSecret('"password": "Correct Horse Battery Staple"', "a.json")).toBe(true);
  });
});

describe("no input makes the rules this review changed slow", () => {
  // Each unit repeated into a long text, the shapes the changed rules look for. A rule that read its
  // input again from each place would take seconds at these sizes; each takes a tenth of its budget
  // or less.
  const units = [
    "CREATE ROLE a ", "ALTER ROLE x PASSWORD ", "CREATE ROLE a PASSWORD '", "SET PASSWORD FOR a = PASSWORD(", "WITH PASSWORD = N",
    'SECRET = """\n', "password = '''\nx\n", '"""', 'os.Setenv("A_TOKEN", ', "define('DB_PASSWORD', ", "Set-Item -Path Env:",
    'new NetworkCredential("a", ', ".login(a, ", "curl -b a=b ", 'Header.Set("Authorization", ', "cookie == ", "cookie: a=b;",
    '"token": "^1.2.3", ', '"token": "1 - ', '"token": "a@', '"token": "9.0.2(a@', '"password": "Forgot your password?", ', '"token": "Token", ',
    "f(password: string): ", "password: String?) ", "API_TOKEN = /^(", 'API_TOKEN = os.getenv("API_TOKEN", ', '.password("', '\npassword("',
    'publicKeyToken="', '? "password" : ', "--ks-pass env:", "token=made-up ", "«secret:a» token=x ", "bearer bearerFormat ",
  ];
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  test("redact(), half a megabyte of each", () => {
    for (const unit of units) {
      const text = fill(unit, 500_000);
      const spent = cpuTime(() => redact(text));
      expect(spent, JSON.stringify(unit)).toBeLessThan(1500);
    }
  }, 180_000);
  test("the commit scan, a quarter of a megabyte of each, as code and as settings", () => {
    for (const unit of units) {
      const text = fill(unit, 250_000);
      for (const file of ["a.ts", "a.json"]) {
        const spent = cpuTime(() => holdsSecret(text, file));
        expect(spent, `${JSON.stringify(unit)} ${file}`).toBeLessThan(1500);
      }
    }
  }, 180_000);
});
