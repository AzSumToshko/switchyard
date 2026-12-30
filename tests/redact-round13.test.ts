// What the thirteenth review found the secret rules missing or wrongly refusing (src/reportkit.ts
// redact, src/toolbox/git/judge.ts holdsSecret), both ways: addresses without a scheme, tokens
// set after a space, in an address's path or in a signed address, and more prefixed tokens are
// caught and hidden; a field set from a variable in a constructor, and placeholders in docs and
// templates, pass. A report of a very large diff counts all its files and says it was cut.
import "./home";
import { describe, expect, test } from "bun:test";
import { keptDiff } from "../src/report";
import { redact } from "../src/reportkit";
import { holdsSecret } from "../src/toolbox/git/scan";

// The processor time this test's process spent, in milliseconds (see redact-calls.test.ts).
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

/** A random-looking secret, made up. */
const S = "Xk9mQ2vL7pRt4Wz8";
const LONG = "Xk9mQ2vL7pRt4Wz8Yb3nQ7r2T9w4Z0abcdEFGH";

/** [file, line, the secret in it]: each holds a secret, which the scan finds and redact() hides. */
const CAUGHT: [string, string, string][] = [
  // Go's and MySQL's addresses without a scheme.
  ["db.go", `db, err := sql.Open("mysql", "admin:${S}@tcp(db:3306)/shop")`, S],
  ["db.go", `dsn := "app:hunterhunter@tcp(127.0.0.1:3306)/shop?parseTime=true"`, "hunterhunter"],
  ["README.md", `DATABASE_DSN app:${S}@unix(/var/run/mysqld.sock)/shop`, S],
  // npm's token after a space, as CI scripts set it.
  ["ci.sh", `npm config set //registry.npmjs.org/:_authToken ${S}Ab12`, `${S}Ab12`],
  ["build.txt", `pnpm config set //npm.pkg.github.com/:_authToken "${S}"`, S],
  // A Telegram bot's token in its address.
  ["bot.py", `requests.post("https://api.telegram.org/bot123456789:AAH${LONG}/sendMessage", data=msg)`, `AAH${LONG}`],
  // Signed addresses of Google Cloud Storage and S3.
  ["notes.md", "https://storage.googleapis.com/b/o?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Date=20261229T000000Z&X-Goog-Expires=604800&X-Goog-SignedHeaders=host&X-Goog-Signature=8f3a9c0d1e2b4f5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4", "8f3a9c0d1e2b4f5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4"],
  ["notes.md", "https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=8f3a9c0d1e2b4f5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4", "8f3a9c0d1e2b4f5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4"],
  // Prefixed tokens, with no name before them.
  ["notes.md", `linear: lin_api_${LONG}`, `lin_api_${LONG}`],
  ["notes.md", `slack app xapp-1-A0123456789-1234567890123-${LONG}`, `xapp-1-A0123456789-1234567890123-${LONG}`],
  ["notes.md", `vault login hvs.CAES${LONG}`, `hvs.CAES${LONG}`],
  ["notes.md", `register with glrt-${LONG}`, `glrt-${LONG}`],
  // A real-looking key in a template of settings is still a key.
  [".env.example", `STRIPE_SECRET_KEY=sk_test_51Hx${S}Yb3nQ`, `sk_test_51Hx${S}Yb3nQ`],
  [".env.example", `GITHUB_TOKEN=ghp_${LONG}`, `ghp_${LONG}`],
  // A field set to a literal in code still counts.
  ["client.py", `        self.api_key = "${S}"`, S],
  ["Client.java", `        this.apiKey = "${S}";`, S],
  ["README.md", `spring.datasource.password=${S}`, S],
  ["README.md", "Set `API_TOKEN=" + S + "` in `.env`.", S],
  ["README.md", "Use `--token " + S + "` to sign in.", S],
];

describe("secrets the thirteenth review found missed", () => {
  for (const [file, line, secret] of CAUGHT) {
    test(`${file}: ${line.slice(0, 70)}`, () => {
      expect(holdsSecret(line, file)).toBe(true);
      expect(redact(line)).not.toContain(secret);
    });
  }
});

/** Near misses of the new rules: neither refused nor hidden. */
const LEFT: string[] = [
  'dsn := fmt.Sprintf("%s:%s@tcp(%s)/%s", user, pass, host, name)',
  'dsn := "root:@tcp(127.0.0.1:3306)/test"',
  'dsn := user + ":" + pass + "@tcp(" + host + ")/" + name',
  "https://api.telegram.org/bot<token>/sendMessage",
  "https://api.telegram.org/bot123/getMe",
  "      run: npm config set //registry.npmjs.org/:_authToken $NPM_TOKEN",
  "      run: npm config set //registry.npmjs.org/:_authToken ${NPM_TOKEN}",
  "//registry.npmjs.org/:_authToken=${NPM_TOKEN}",
  "see https://example.com/x-api-key-docs and https://x.com/?x-goog-signature-info",
  "hvs is a word here, as are lin_api_ and xapp- alone, and gldt- too",
];

describe("near misses of the new rules", () => {
  for (const line of LEFT) {
    test(line.slice(0, 70), () => {
      expect(redact(line)).toBe(line);
      expect(holdsSecret(line, "a.go")).toBe(false);
      expect(holdsSecret(line, "ci.yml")).toBe(false);
    });
  }
  test("a placeholder in an address without a scheme is hidden in reports but not refused", () => {
    for (const line of ['dsn := "user:password@tcp(localhost:3306)/db"', 'dsn := "user:<password>@tcp(localhost:3306)/db"']) {
      expect(redact(line)).not.toContain("password@");
      expect(holdsSecret(line, "a.go")).toBe(false);
    }
  });
});

describe("what is hidden keeps what is around it", () => {
  test("an address keeps its host and path when the token in it is hidden", () => {
    expect(redact(`git clone https://x-access-token:${S}Ab12@github.com/x/y.git`)).toBe("git clone https://x-access-token:[redacted]@github.com/x/y.git");
    expect(redact(`https://x-access-token:ghs_${LONG}@github.com/x/y.git`)).toBe("https://x-access-token:[redacted]@github.com/x/y.git");
    expect(redact(`https://oauth2:${S}@gitlab.com/x/y.git`)).toBe("https://oauth2:[redacted]@gitlab.com/x/y.git");
    // The header of that name is still hidden where it is a header.
    expect(redact(`curl -H "X-Access-Token: ${S}" https://x`)).not.toContain(S);
  });
  test("the ; after a hidden value stays", () => {
    expect(redact(`this.apiKey = ${S};`)).toBe("this.apiKey = [redacted];");
    expect(redact(`password = ${S};`)).toBe("password = [redacted];");
    expect(redact(`const API_TOKEN = ${S};`)).toBe("const API_TOKEN = [redacted];");
  });
});

/** Fields set from a variable, as constructors and setters write them: none holds a secret. */
const FIELDS: [string, string][] = [
  ["client.py", "        self.api_key = api_key"],
  ["client.py", "        self.secret_key = secret_key"],
  ["client.py", "        self.access_token = access_token"],
  ["client.py", "        self._api_key = api_key"],
  ["client.py", "        self.password = password"],
  ["client.py", "        self.api_key = api_key or os.environ['OPENAI_API_KEY']"],
  ["client.py", "        self.client_secret = client_secret if client_secret else None"],
  ["client.ts", "    this.apiKey = apiKey;"],
  ["client.ts", "this.accessToken = accessToken;"],
  ["client.ts", "    this.clientSecret = clientSecret;"],
  ["client.js", "  this.apiKey = options.apiKey;"],
  ["client.js", "  this.token = token || process.env.TOKEN;"],
  ["client.go", "\tc.apiKey = apiKey"],
  ["client.go", "\tclient.APIKey = apiKey"],
  ["client.go", "\tcfg.Password = password"],
  ["Client.cs", "        this.ApiKey = apiKey;"],
  ["Client.cs", "        _apiKey = apiKey;"],
  ["Client.cs", "        ApiKey = apiKey;"],
  ["Client.java", "        this.password = password;"],
  ["Client.java", "        this.apiSecret = apiSecret;"],
  ["Client.java", "        this.accessToken = accessToken;"],
  ["Client.kt", "        this.apiKey = apiKey"],
];

describe("ordinary constructor lines the thirteenth review found refused", () => {
  for (const [file, line] of FIELDS) {
    test(`${file}: ${line.trim()}`, () => {
      expect(holdsSecret(line, file)).toBe(false);
    });
  }
  test("in a patch of a whole class too", () => {
    const python = ["class Client:", "    def __init__(self, api_key, secret_key):", "        self.api_key = api_key", "        self.secret_key = secret_key", ""].join("\n");
    expect(holdsSecret(python, "client.py")).toBe(false);
  });
});

/** Placeholders in docs and templates. Key-shaped ones are put together at run time: GitHub's push protection takes the literal for a real key. */
const PLACEHOLDERS: [string, string][] = [
  ["README.md", "Set `API_TOKEN=<your-token>` in `.env`."],
  ["README.md", "Run `export GITHUB_TOKEN=<token>` first."],
  ["README.md", "Use `--token <TOKEN>` to sign in."],
  ["README.md", "Then `npm config set //registry.npmjs.org/:_authToken <token>`."],
  [".env.example", `STRIPE_SECRET_KEY=${["sk", "test", "x".repeat(24)].join("_")}`],
  [".env.example", `STRIPE_PUBLISHABLE_KEY=${["pk", "live", "X".repeat(24)].join("_")}`],
  [".env.example", "GITHUB_TOKEN=ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"],
  [".env.example", "OPENAI_API_KEY=sk-proj-your-key-here-xxxxxxxxxxxx"],
  ["README.md", "AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE"],
];

describe("placeholders the thirteenth review found refused", () => {
  for (const [file, line] of PLACEHOLDERS) {
    test(`${file}: ${line}`, () => {
      expect(holdsSecret(line, file)).toBe(false);
    });
  }
  test("a key of random characters behind a prefix is still a key, whatever word is in it", () => {
    // Put together here, so no scanner takes this file for one that holds a key.
    expect(holdsSecret(`STRIPE_SECRET_KEY=${["sk", "test", "51HxFakeK9mQ2vL7pRt4Wz8Yb"].join("_")}`, ".env.example")).toBe(true);
    expect(holdsSecret(`GITHUB_TOKEN=${["ghp", "Xk9mQ2vL7pRt4Wz8xxxxYb3nQ7r2T9w4Z0ab"].join("_")}`, ".env.example")).toBe(true);
    expect(holdsSecret(`KEYS="${["sk", "test", "x".repeat(16)].join("_")} ${["sk", "live", "RealKeyWithoutDigitsAbCdEf"].join("_")}"`, ".env.example")).toBe(true);
  });
});

describe("a report of a very large diff", () => {
  test("counts every file, says it was cut, and hides a secret the cut splits", () => {
    const file = (n: number) => `diff --git a/f${n}.txt b/f${n}.txt\n--- a/f${n}.txt\n+++ b/f${n}.txt\n@@ -0,0 +1,2000 @@\n${"+a line of ordinary text in the file, some fifty or so\n".repeat(2000)}`;
    const parts = Array.from({ length: 30 }, (_, n) => file(n));
    let diff = parts.join("");
    // A token where the diff is cut.
    const token = `ghp_${"Xk9mQ2vL7pRt4Wz8Yb3n".repeat(2)}`;
    const at = 1_990_000 - 12;
    diff = `${diff.slice(0, at)}\n+${token}\n${diff.slice(at)}`;
    expect(diff.length).toBeGreaterThan(2_000_000);
    const kept = keptDiff(diff);
    expect(kept.cut).toBe(true);
    expect(kept.files).toHaveLength(30);
    expect(kept.files.at(-1)).toMatchObject({ path: "f29.txt", added: 2000, removed: 0 });
    expect(kept.text.includes("ghp_")).toBe(false);
    expect(kept.text.includes("Xk9mQ2vL7p")).toBe(false);
    expect(kept.text.length).toBeLessThan(2_000_000);
  });
  test("a small diff is kept whole", () => {
    const kept = keptDiff(`diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -0,0 +1 @@\n+token = ${S}\n`);
    expect(kept.cut).toBe(false);
    expect(kept.files).toEqual([{ path: "a.txt", added: 1, removed: 0, change: "modified" }]);
    expect(kept.text).not.toContain(S);
  });
});

describe("no input makes the rules this review changed slow", () => {
  const units = [
    "a:b@tcp(", "a:@tcp(", "x:", "@tcp(", "/bot1234567:", "/bot1234567:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA ", "_authToken ", " _authToken x ",
    "&X-Goog-Signature=", "?x-amz-signature=a ", "https://x-access-token:", "//x-a-token:", "x-token: ", "lin_api_", "xapp-1-", "hvs.", "glrt-",
    "self.api_key = api_key\n", "this.apiKey = apiKey;\n", "a.b.c.d.e = f\n", "`API_TOKEN=<x>` ", ["sk", "test", "xxxx"].join("_"),
  ];
  const fill = (unit: string, size: number) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  test("redact(), half a megabyte of each", () => {
    for (const unit of units) {
      const text = fill(unit, 500_000);
      expect(cpuTime(() => redact(text)), JSON.stringify(unit)).toBeLessThan(1500);
    }
  }, 180_000);
  test("the commit scan, a quarter of a megabyte of each, as code and as settings", () => {
    for (const unit of units) {
      const text = fill(unit, 250_000);
      for (const file of ["a.ts", ".env"]) expect(cpuTime(() => holdsSecret(text, file)), `${JSON.stringify(unit)} ${file}`).toBeLessThan(1500);
    }
  }, 180_000);
});
