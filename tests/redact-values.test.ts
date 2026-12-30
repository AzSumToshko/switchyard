// What the eleventh review found the secret rules missing or wrongly refusing (src/reportkit.ts
// redact, src/toolbox/git/judge.ts holdsSecret), both ways: secrets written into code, scripts and
// settings are caught by the commit scan and hidden in reports, and ordinary code and prose pass.
// Every rule touched is also given long adversarial input, which must stay linear.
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

/** A random-looking secret: the value every "caught" case below carries. */
const S = "Xk9mQ2vL7pRt4Wz8";

/** [file, line]: each holds a secret, which the scan finds and redact() hides. */
const CAUGHT: [string, string][] = [
  // Defaults after the setting a value is read from, and other places a literal stands.
  ["a.ts", `const password = process.env.PW || "${S}";`],
  ["a.ts", `const creds = { username: "a", password: process.env.X ?? "${S}" }`],
  ["a.py", `password = os.environ.get("PW") or "${S}"`],
  ["a.ts", `const token = cond ? "${S}" : "";`],
  ["a.ts", `const token = ["${S}"];`],
  ["a.ts", `const token = String("${S}");`],
  ["a.ts", `const token = Buffer.from("${S}", "base64");`],
  ["a.ts", `const token = new String("${S}");`],
  ["a.ts", `const token = await Promise.resolve("${S}");`],
  ["a.ts", `const token = ("${S}");`],
  ["a.ts", `const token = /* x */ "${S}";`],
  ["a.ts", `const token = !"${S}";`],
  ["a.ts", "const token = `${\"\"}" + S + "`;"],
  ["a.ts", `setPassword("${S}")`],
  ["app.py", `requests.get(url, auth=("admin", "${S}"))`],
  ["a.py", "requests.get(url, auth=('me', 'Hunter2Hunter2'))"],
  // String prefixes.
  ["a.py", `secret = b"${S}"`],
  ["a.py", `secret = r"${S}"`],
  ["a.py", `secret = f"${S}"`],
  ["a.py", `secret = rb'${S}'`],
  ["a.py", `password = """${S}"""`],
  ["a.cs", `var secret = @"${S}";`],
  ["a.cs", `var token = $"${S}";`],
  ["a.rs", `let token = r#"${S}"#;`],
  // Rails, PowerShell, os.environ, SQL, header pairs.
  ["app.rb", `config.secret_key_base = '${S}'`],
  ["run.ps1", `$password = ConvertTo-SecureString "${S}" -AsPlainText -Force`],
  ["run.ps1", `New-LocalUser -Name x -Password (ConvertTo-SecureString '${S}' -AsPlainText -Force)`],
  ["a.py", `os.environ['OPENAI_API_KEY'] = '${S}'`],
  ["a.ts", `process.env["API_TOKEN"] = "${S}";`],
  ["run.cmd", `setx API_KEY ${S}`],
  ["run.ps1", `[Environment]::SetEnvironmentVariable('OPENAI_API_KEY', '${S}', 'User')`],
  ["a.sql", `ALTER USER u WITH PASSWORD '${S}';`],
  ["a.sql", `CREATE USER u IDENTIFIED BY '${S}';`],
  ["a.sql", `SET PASSWORD FOR 'u'@'h' = '${S}';`],
  ["a.cs", `client.DefaultRequestHeaders.Add("X-Api-Key", "${S}");`],
  ["a.js", `req.setRequestHeader('X-Auth-Token', '${S}')`],
  ["a.ts", "const h = { Authorization: `Bearer " + S + "abc` };"],
  ["a.txt", `Cookie: a=b; session=${S}`],
  ["a.txt", `-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBF0${S}\n-----END PGP PRIVATE KEY BLOCK-----`],
  ["values.yaml", `password: |\n  ${S}\n`],
  ["values.yaml", `db:\n  password: >-\n    ${S}\n`],
  // Shell and build files: a bare value is the value itself.
  ["deploy.sh", "password=supersecretvalue"],
  ["deploy.sh", "db_password=correctHorse9Battery"],
  ["deploy.sh", "export db_pass=hunterhunter"],
  ["deploy.bash", "TOKEN=hunterhunter2"],
  ["run.bat", "set PASSWORD=supersecretvalue"],
  ["Makefile", "PASSWORD := supersecretvalue"],
  ["Makefile", "password := supersecretvalue"],
  ["Makefile", "API_TOKEN ?= supersecretvalue"],
  ["build.mk", "API_TOKEN = supersecretvalue"],
  ["Dockerfile", "ENV DB_PASSWORD supersecretvalue"],
  ["Dockerfile", "ENV DB_PASSWORD=supersecretvalue"],
  ["Dockerfile", "ARG GITHUB_TOKEN=supersecretvalue"],
  // Argument lists and a flag's value on the next line.
  ["a.json", `{ "args": ["--token", "${S}"] }`],
  ["a.ts", `spawn("gh", ["auth", "--token", "${S}"])`],
  ["a.sh", `deploy --token\n  ${S}`],
  ["a.sh", `tool --secret-key ${S}`],
  ["a.sh", `tool --access-key ${S}`],
  ["a.sh", `tool --private-key ${S}`],
  // A key's name that also names where a token is kept, with a random value: still a secret.
  ["a.ts", `const TOKEN_KEY = "${S}";`],
];

/** [file, line]: ordinary code and prose, which the scan passes. */
const PASSES: [string, string][] = [
  ["a.ts", "const h = { Authorization: `Bearer ${token}` };"],
  ["a.ts", "fetch(url, { headers: { Authorization: `Bearer ${token}` } });"],
  ["a.ts", "config.headers.Authorization = `Bearer ${accessToken}`;"],
  ["a.ts", "headers: { \"Content-Type\": \"application/json\", Authorization: `Bearer ${token}` }"],
  ["a.ts", "const auth = `Bearer ${token}`;"],
  ["a.ts", "xhr.setRequestHeader('Authorization', `Bearer ${token}`);"],
  ["a.ts", "headers.set(\"Authorization\", `Bearer ${token}`);"],
  ["a.py", "headers = {'Authorization': f'Bearer {token}'}"],
  ["a.cs", 'client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);'],
  ["a.ts", 'const TOKEN_KEY = "auth_token";'],
  ["a.ts", 'const tokenStorageKey = "app.session.token";'],
  ["a.ts", 'const PASSWORD_KEY = "user-password";'],
  ["a.ts", 'const REFRESH_TOKEN_KEY = "auth:refresh-token";'],
  ["README.md", "Set `API_TOKEN` to your token, for example API_TOKEN=<your-token>."],
  ["README.md", "For example: PASSWORD=<password>, then run it."],
  ["a.ts", "const password = userPassword;"],
  ["a.ts", "const token = await getToken();"],
  ["a.ts", "const token = req.headers.authorization;"],
  ["a.ts", 'type Token = "access" | "refresh";'],
  ["a.ts", 'const token = localStorage.getItem("token");'],
  ["a.ts", 'const token = jwt.sign(payload, secretKey, { expiresIn: "1h" });'],
  ["a.ts", 'const secret = crypto.randomBytes(32).toString("hex");'],
  ["a.ts", 'const token = Buffer.from(raw, "base64").toString("utf-8");'],
  ["a.ts", "const token = tokens[0];"],
  ["a.ts", "let token = nextToken();"],
  ["a.ts", "password: z.string().min(8),"],
  ["a.ts", "secret: process.env.SECRET,"],
  ["a.ts", 'const password = process.env.PW || "";'],
  ["a.ts", 'const token = process.env.TOKEN ?? "development";'.replace("development", "dev")],
  ["a.ts", 'const label = isSecret ? "hidden" : "visible";'],
  ["a.ts", 'const password = input.match("^[a-z]{8,}$");'],
  ["a.ts", 'const apiKey = config.get("api_key", "default_key");'],
  ["a.py", 'password = getpass.getpass("Password: ")'],
  ["a.py", 'token = os.environ["GITHUB_TOKEN"]'],
  ["a.py", 'api_key = config.get("api_key")'],
  ["a.py", 'password = os.environ.get("DB_PASSWORD", "")'],
  ["a.py", 'secret = f"{prefix}{suffix}"'],
  ["a.cs", 'var password = Environment.GetEnvironmentVariable("DB_PASSWORD");'],
  ["a.cs", "public string Password { get; set; } = string.Empty;"],
  ["a.go", 'token := os.Getenv("TOKEN")'],
  ["a.rs", 'let token = std::env::var("TOKEN")?;'],
  ["a.yaml", "api_key: ${{ secrets.API_KEY }}"],
  ["a.yaml", "password: |\n  ${DB_PASSWORD}\n"],
  ["a.txt", "Error: token: unexpected EOF"],
  ["a.txt", "use the --token flag to authenticate"],
  ["a.txt", "machine learning login page password reset"],
  ["a.ts", "document.cookie = `session=${id}`;"],
  ["a.ts", "const cookie = req.headers.cookie;"],
  // Shell and build files: what the shell puts in, and PowerShell's commands.
  ["deploy.sh", "password=$(cat /run/secrets/db)"],
  ["deploy.sh", 'export TOKEN="$GITHUB_TOKEN"'],
  ["deploy.sh", "token=$1"],
  ["deploy.sh", "api_key=${API_KEY:?missing}"],
  ["deploy.sh", "token=`cat token.txt`"],
  ["deploy.sh", 'read -s -p "Password: " password'],
  ["deploy.sh", "deploy --token $(gh auth token)"],
  ["run.bat", "set PASSWORD=%1"],
  ["run.ps1", "$password = Read-Host -AsSecureString"],
  ["run.ps1", "$cred = Get-Credential; $password = $cred.Password"],
  ["run.ps1", "$token = $env:GITHUB_TOKEN"],
  ["Makefile", "TOKEN ?= $(shell cat token.txt)"],
  ["Dockerfile", "ENV TOKEN=${TOKEN}"],
  ["Dockerfile", "ARG GITHUB_TOKEN"],
  ["Dockerfile", "ENV PASSWORD_FILE /run/secrets/db"],
];

describe("secrets the eleventh review found missed", () => {
  for (const [file, line] of CAUGHT) {
    test(`${file}: ${line.slice(0, 70)}`, () => {
      expect(holdsSecret(line, file)).toBe(true);
      // Hidden in reports too, wherever it is written.
      const hidden = redact(line);
      for (const secret of [S, "supersecretvalue", "correctHorse9Battery", "hunterhunter", "Hunter2Hunter2"]) expect(hidden).not.toContain(secret);
    });
  }
});

describe("ordinary code the eleventh review found refused", () => {
  for (const [file, line] of PASSES) {
    test(`${file}: ${line.slice(0, 70)}`, () => {
      expect(holdsSecret(line, file)).toBe(false);
    });
  }
});

describe("what redact() leaves alone", () => {
  test("code that reads a value, a reference, prose", () => {
    for (const line of [
      "const tokens = text.split(' '); const token = tokens[0];",
      "let token = nextToken();",
      "password: z.string().min(8),",
      "secret: process.env.SECRET",
      "api_key: ${{ secrets.API_KEY }}",
      "Error: token: unexpected EOF",
      "use the --token flag to authenticate",
      "machine learning login page password reset",
      "const h = { Authorization: `Bearer ${token}` };",
      "xhr.setRequestHeader('Authorization', `Bearer ${token}`);",
      'password := os.Getenv("PW")',
    ]) {
      expect(redact(line), line).toBe(line);
    }
  });

  test("a flag's value is hidden, the next option is not", () => {
    expect(redact("--token\n  --verbose")).toBe("--token\n  --verbose");
    expect(redact("--token\n  abc123def456")).toBe("--token\n  [redacted]");
    expect(redact('args: ["--password", "Hunter2Hunter2"]')).toBe('args: ["--password", [redacted]]');
    expect(redact("--pass-through --password-file /run/secret")).toBe("--pass-through --password-file /run/secret");
  });

  test("PowerShell's secure string is hidden whatever stands before it", () => {
    expect(redact(`$password = ConvertTo-SecureString "${S}" -AsPlainText -Force`)).not.toContain(S);
    expect(redact(`-Password (ConvertTo-SecureString '${S}' -AsPlainText -Force)`)).not.toContain(S);
  });

  test("a YAML block value keeps its lines", () => {
    const text = `db:\n  password: |\n    ${S}\n    second\n  host: db\n`;
    expect(redact(text)).toBe("db:\n  password: |\n    [redacted]\n    [redacted]\n  host: db\n");
  });
});

describe("no input makes the changed rules slow", () => {
  const MB = 1_000_000;
  const units = [
    "pass_", "password := ", "token=abc ", "--token x ", "--token\n", "cookie=;", "Cookie: a=b; ", 'a = "', "token = (", "token = [[",
    "token = /*", 'token = r#"', 'token = """', "token = `${", 'token = f"{', "password: |\n", "password: |\n  x\n", "ENV A_TOKEN ", "setx A_TOKEN ",
    "SetEnvironmentVariable('A_TOKEN', ", "WITH PASSWORD ", 'h.add("x-token", ', '["--token", ', "token ||", "token ?", "password: x ", "password: str =",
    "TOKEN_KEY = ", "x://a:", "type ", "a.b.c(", "$(", "=\n",
  ];
  test("redact(), a megabyte of each", () => {
    for (const unit of units) {
      const text = unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
      const spent = cpuTime(() => redact(text));
      expect(spent, JSON.stringify(unit)).toBeLessThan(1500);
    }
  }, 180_000);

  // A quarter of a megabyte each, held to the same 2 s a megabyte: a megabyte of each took 20 to 40 s
  // in all, against the test's own time limit, while a rule that read its input again from each
  // place would still take seconds here.
  test("the commit scan, a quarter of a megabyte of each, as code and as a script", () => {
    const size = MB / 4;
    for (const unit of units) {
      const text = unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
      for (const file of ["a.ts", "deploy.sh"]) {
        const spent = cpuTime(() => holdsSecret(text, file));
        expect(spent, `${JSON.stringify(unit)} ${file}`).toBeLessThan(500);
      }
    }
  }, 120_000);
});

// An address without a scheme whose password holds "@", "/" or "(" (14th review): the password is
// hidden up to the "@" before the host, all of it, and the host stays.
describe("an address without a scheme, with signs in its password", () => {
  test("the whole password is hidden, up to the last @ before the host", () => {
    for (const password of ["p@ssXk9mQ2vL7pRt", "p/ssXk9mQ2vL7pRt", "p(ssXk9mQ2vL7pRt", "a:b@c/d(eXk9mQ2v"]) {
      for (const line of [`dsn := "admin:${password}@tcp(db:3306)/shop"`, `DATABASE_DSN admin:${password}@tcp(db:3306)/shop`, `db, err := sql.Open("mysql", "admin:${password}@unix(/run/mysqld.sock)/shop")`]) {
        const shown = redact(line);
        expect([line, shown.includes("Xk9mQ2v")]).toEqual([line, false]);
        expect(shown).toContain("admin:");
        expect(shown).toMatch(/@(?:tcp\(db:3306\)\/shop|unix\(\/run\/mysqld\.sock\)\/shop)/);
      }
    }
    // A word that starts inside brackets is still read from the bracket.
    expect(redact("Open(admin:Xk9mQ2vL7pRt@tcp(db:3306)/shop)")).not.toContain("Xk9mQ2v");
    // An address with no password, or one put in, is left as it was.
    expect(redact('dsn := "root:@tcp(127.0.0.1:3306)/test"')).toBe('dsn := "root:@tcp(127.0.0.1:3306)/test"');
    expect(redact('dsn := fmt.Sprintf("%s:%s@tcp(%s)/%s", user, pass, host, name)')).toBe('dsn := fmt.Sprintf("%s:%s@tcp(%s)/%s", user, pass, host, name)');
  });
  test("a long line of the signs costs its length", () => {
    const line = `x ${"a:b@c/(".repeat(20_000)}@tcp(db)/x`;
    const started = performance.now();
    redact(line);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
