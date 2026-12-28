// The facts a report is made of (src/reportkit.ts): what kind of work it was, which links it
// printed and which of them are live, where each change is, and that no secret reaches a report.
import "./home";
import { describe, expect, test } from "bun:test";
import { commandKind, commandsFrom, deployFacts, detectKind, extractLinks, hunkLocations, jwtSpans, locationText, notableCommands, redactCut, redact, type CommandRun } from "../src/reportkit";

describe("kind of work", () => {
  test("a deploy command makes it a deploy, whatever was asked", () => {
    expect(detectKind({ prompt: "Fix the header and ship it", files: ["src/Header.tsx"], commands: ["npm run build", "vercel deploy --prod"] }).kind).toBe("deploy");
    expect(detectKind({ prompt: "Promote staging to prod", files: [], commands: ["ssh home 'cd app && git pull && systemctl restart app'"] }).kind).toBe("deploy");
    expect(detectKind({ prompt: "Cut a release", files: ["package.json"], commands: ["gh release create v1.2.0 --notes x"] }).kind).toBe("deploy");
  });

  test("a bug fix is told from the prompt, and its files do not make it a feature", () => {
    const kind = detectKind({ prompt: "The cart total is wrong when a coupon is applied, fix it", files: ["src/cart.ts", "src/Cart.tsx"], commands: ["bun test"] });
    expect(kind.kind).toBe("bugfix");
    expect(kind.visible).toBe(true);
  });

  test("a new page is a feature people can see; docs only are docs; plain code is a refactor or other", () => {
    const feature = detectKind({ prompt: "Build a hangout planner PWA", files: ["index.html", "src/app.tsx", "public/manifest.json"], added: ["index.html", "src/app.tsx"], commands: ["npm install"] });
    expect(feature).toMatchObject({ kind: "feature", visible: true });
    expect(detectKind({ prompt: "Update the readme", files: ["README.md", "docs/setup.md"], commands: [] }).kind).toBe("docs");
    expect(detectKind({ prompt: "Refactor the store into smaller modules", files: ["src/store.ts", "src/store/read.ts"], commands: [] }).kind).toBe("refactor");
    expect(detectKind({ prompt: "Tidy up", files: ["src/util.ts"], commands: [] }).visible).toBe(false);
  });
});

describe("links", () => {
  const deploy = (text: string) => extractLinks([{ text, from: "deploy" }], { deploying: true });

  test("the address each host prints after a deploy is the live link", () => {
    const vercel = deploy("Vercel CLI 37.0.0\n🔍  Inspect: https://vercel.com/me/hangout/9xYz [2s]\n✅  Production: https://hangout-pwa.vercel.app [3s]");
    expect(vercel[0]).toMatchObject({ url: "https://hangout-pwa.vercel.app", kind: "live" });
    const netlify = deploy("Deploy is live!\n\nLogs:              https://app.netlify.com/sites/hangout/deploys/abc\nUnique deploy URL: https://abc123--hangout.netlify.app\nWebsite URL:       https://hangout.netlify.app");
    expect(netlify.find((link) => link.url === "https://hangout.netlify.app")?.kind).toBe("live");
    expect(netlify.find((link) => link.url === "https://abc123--hangout.netlify.app")?.label).toMatch(/preview/i);
    const cloudflare = deploy("✨ Success! Uploaded 12 files\n✨ Deployment complete! Take a peek over at https://4f2a.hangout.pages.dev");
    expect(cloudflare[0]?.url).toBe("https://4f2a.hangout.pages.dev");
    expect(cloudflare[0]?.kind).toBe("live");
    const worker = deploy("Uploaded api (2.1 sec)\nDeployed api triggers (0.4 sec)\n  https://api.someone.workers.dev\nCurrent Version ID: 1234");
    expect(worker[0]).toMatchObject({ url: "https://api.someone.workers.dev", kind: "live" });
    const fly = deploy("Visit your newly deployed app at https://hangout.fly.dev/");
    expect(fly[0]).toMatchObject({ url: "https://hangout.fly.dev", kind: "live" });
  });

  test("release pages, pull requests and pushed tags are named for what they are", () => {
    const links = extractLinks([
      { text: "https://github.com/me/app/releases/tag/v1.4.0", from: "deploy" },
      { text: "https://github.com/me/app/pull/42", from: "deploy" },
      { text: "remote: Create a pull request for 'fix' on GitHub by visiting:\nremote:      https://github.com/me/app/pull/new/fix", from: "command" },
    ]);
    expect(links.find((l) => l.kind === "release")?.label).toContain("v1.4.0");
    expect(links.find((l) => l.kind === "pr")?.label).toContain("#42");
    expect(links.some((l) => l.url.endsWith("/pull/new/fix"))).toBe(true);
    // Live first, then releases and pull requests.
    const mixed = extractLinks([{ text: "See https://github.com/me/app/pull/42 and the site at https://hangout.someone.dev", from: "message" }], { deploying: true });
    expect(mixed[0]?.url).toBe("https://hangout.someone.dev");
    const facts = deployFacts([{ command: "git push origin v1.4.0", output: " * [new tag]         v1.4.0 -> v1.4.0", at: 0 }], [], "");
    expect(facts.tags).toContain("v1.4.0");
    expect(facts.version).toBe("1.4.0");
  });

  test("links are kept once, local servers are named by port, and noise is dropped", () => {
    const links = extractLinks([
      { text: "Open http://localhost:5173/ to see it. Also http://localhost:5173", from: "message" },
      { text: "npm warn see https://docs.npmjs.com/cli/v10 and https://registry.npmjs.org/react", from: "command" },
      { text: "Local:   http://localhost:5173/", from: "server" },
    ]);
    expect(links.filter((l) => l.url.startsWith("http://localhost:5173"))).toHaveLength(1);
    expect(links[0]).toMatchObject({ kind: "preview" });
    expect(links[0]?.label).toContain("5173");
    expect(links.some((l) => l.url.includes("npmjs"))).toBe(false);
  });

  test("a deploy to a server says where it runs and how to check it", () => {
    const runs: CommandRun[] = [{ command: "ssh home 'cd /srv/app && git pull && sudo systemctl restart hangout'", output: "", exitCode: 0, at: 0 }];
    const facts = deployFacts(runs, [{ url: "https://hangout.example.com", label: "Live site", kind: "live", from: "message" }], '+  "version": "2.3.0",');
    expect(facts.where.join(" ")).toContain("home");
    expect(facts.version).toBe("2.3.0");
    expect(facts.check.join(" ")).toContain("https://hangout.example.com");
    expect(facts.check.join(" ")).toMatch(/systemctl status hangout/);
  });
});

describe("places changed", () => {
  test("each hunk gives the new lines it covers, close changes merged", () => {
    const diff = [
      "diff --git a/src/cart.ts b/src/cart.ts", "--- a/src/cart.ts", "+++ b/src/cart.ts",
      "@@ -10,7 +10,8 @@ export function total()", " a", " b", " c", "-  return sum;", "+  const off = coupon ? sum * coupon.rate : 0;", "+  return sum - off;", " d", " e", " f",
      "@@ -80,3 +81,3 @@", " x", "-old", "+new", " y",
      "diff --git a/README.md b/README.md", "new file mode 100644", "--- /dev/null", "+++ b/README.md", "@@ -0,0 +1,2 @@", "+# Hi", "+there",
    ].join("\n");
    const locations = hunkLocations(diff);
    expect(locations[0]).toMatchObject({ path: "src/cart.ts", start: 13, end: 14, added: 2, removed: 1 });
    expect(locations[1]).toMatchObject({ path: "src/cart.ts", start: 82, end: 82 });
    expect(locations[2]).toMatchObject({ path: "README.md", start: 1, end: 2 });
    expect(locationText(locations)).toEqual(["src/cart.ts:13-14, 82", "README.md:1-2"]);
  });
});

describe("secrets", () => {
  test("tokens and keys are taken out of commands and output", () => {
    const text = [
      "curl -H 'Authorization: Bearer abcdefghijklmnop1234567890' https://api.example.com",
      "export GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "git push https://me:hunter2secret@github.com/me/app.git",
      "OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz123456",
      "npm publish --otp 123456 --token npm_abcdefghijklmnopqrstuvwxyz0123456789",
      '{"password": "correct horse battery staple"}',
      "aws AKIAABCDEFGHIJKLMNOP",
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");
    const clean = redact(text);
    for (const secret of ["abcdefghijklmnop1234567890", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "hunter2secret", "sk-proj-abcdefghijklmnopqrstuvwxyz123456", "npm_abcdefghijklmnopqrstuvwxyz0123456789", "correct horse battery staple", "AKIAABCDEFGHIJKLMNOP", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ"]) {
      expect(clean).not.toContain(secret);
    }
    expect(clean).toContain("[redacted]");
    // What is not a secret stays readable.
    expect(clean).toContain("https://api.example.com");
    expect(clean).toContain("github.com/me/app.git");
    expect(redact("bun test src/token.test.ts && echo done")).toBe("bun test src/token.test.ts && echo done");
  });

  test("a secret's name may carry a prefix, and a long word costs no time", () => {
    for (const line of ["db_password=hunter22x", 'github_token: "abcdef123456"', '"clientSecret": "s3cr3tvalue"', 'myApiKey = "k-12345678"', "accessToken=xyz12345"]) {
      expect(redact(line)).toContain("[redacted]");
    }
    expect(redact("const tokenizer = 3; max_tokens: 4096")).toBe("const tokenizer = 3; max_tokens: 4096");
    const started = Date.now();
    redact(`${"a".repeat(20_000)}!`);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("the shapes the 0.18 audit found leaking are hidden", () => {
    const cases: [string, string][] = [
      ["eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjM0NTY3ODkwIn0.", "eyJzdWIiOiIxMjM0NTY3ODkwIn0"],
      ["DefaultEndpointsProtocol=https;AccountName=me;AccountKey=Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA==;EndpointSuffix=core.windows.net", "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MA=="],
      ["Endpoint=sb://x.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=abcDEF123456ghiJKL789=", "abcDEF123456ghiJKL789="],
      ["https://acct.blob.core.windows.net/c/f.txt?sv=2022-11-02&ss=b&sig=AbC%2Bdef123456%3D&se=2027", "AbC%2Bdef123456%3D"],
      ["Server=db;Database=app;Uid=sa;Pwd=Hunter2Hunter2;", "Hunter2Hunter2"],
      ["curl -u admin:s3cretPassw0rd https://api.example.com", "s3cretPassw0rd"],
      ["mysql -h db -u root -pTopSecret99 app", "TopSecret99"],
      ["sshpass -p 'Hunter22' ssh me@host", "Hunter22"],
      ["[default]\naws_access_key_id = AKIAIOSFODNN7EXAMPLE\naws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"],
      ['{"AccessKeyId": "ASIAABCDEFGHIJKLMNOP", "SecretAccessKey": "abcdEFGHijklMNOPqrst1234567890"}', "abcdEFGHijklMNOPqrst1234567890"],
      ['{"AccessKeyId": "ASIAABCDEFGHIJKLMNOP"}', "ASIAABCDEFGHIJKLMNOP"],
      ["DB_PASS=correcthorse", "correcthorse"],
      ["OPENAI_KEY=sk1234567890abcdefgh", "sk1234567890abcdefgh"],
      ["STRIPE_SK=rk9876543210zyxw", "rk9876543210zyxw"],
      ["SENTRY_DSN=https://abc123@o1.ingest.sentry.io/42", "abc123"],
      ["https://hooks.slack.com/services/T0000000/B0000000/XXXXXXXXXXXXXXXXXXXXXXXX", "XXXXXXXXXXXXXXXXXXXXXXXX"],
      ["https://discord.com/api/webhooks/123456789012345678/abcDEFghiJKLmnoPQRstu", "abcDEFghiJKLmnoPQRstu"],
      ["whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw"],
      ["SG." + "ngeVfQFYQlKU0ufo8x5d1A.TwL2iGABf9DHoTf-09kqeF8tAmbihYzrnopKc-1s5cr", "TwL2iGABf9DHoTf-09kqeF8tAmbihYzrnopKc-1s5cr"],
      ["ya29.a0AfH6SMBx3kLmNoPqRsTuVwXyZ1234567890", "a0AfH6SMBx3kLmNoPqRsTuVwXyZ1234567890"],
      ["GOCSPX-1a2B3c4D5e6F7g8H9i0JkLmNoPq", "1a2B3c4D5e6F7g8H9i0JkLmNoPq"],
      ['const secretKey = "abc123def456"', "abc123def456"],
      ["password_hash: 9f86d081884c7d659a2feaa0c55ad015", "9f86d081884c7d659a2feaa0c55ad015"],
    ];
    for (const [text, secret] of cases) expect(redact(text), text).not.toContain(secret);
    // What only looks close stays as it was.
    for (const plain of ["docker run -u 1000:1000 node", "git push -u origin main", "bypass: true", "tests passed: 12", "TASK_SKIP=1", "mysql -h db -P 3306 -p app", "«secret:github»"]) {
      expect(redact(plain)).toBe(plain);
    }
  });

  test("a password in an address that holds an \"@\" is hidden whole", () => {
    expect(redact("postgres://u:p@ss@h/db")).toBe("postgres://u:[redacted]@h/db");
    expect(redact("git clone https://me:p@ss@w0rd@github.com/me/app.git and https://x.example/a@b")).toBe("git clone https://me:[redacted]@github.com/me/app.git and https://x.example/a@b");
    // Only what comes before the path signs in: an "@" further on is the address's own.
    expect(redact("https://host:8080/users/@me")).toBe("https://host:8080/users/@me");
    const started = performance.now();
    redact(`a://b:${"c".repeat(100_000)}`);
    redact("a://b:c/".repeat(20_000));
    expect(performance.now() - started).toBeLessThan(500);
  });

  test("an address whose sign-in has no user, or a token for its user, is hidden too (0.23.1 review)", () => {
    expect(redact("redis://:S3cret@localhost:6379")).toBe("redis://:[redacted]@localhost:6379");
    expect(redact("amqp://:pw@rabbit")).toBe("amqp://:[redacted]@rabbit");
    expect(redact("https://:token@bitbucket.org/x")).toBe("https://:[redacted]@bitbucket.org/x");
    // A personal access token given as the user, with a prefix that names it or none at all.
    expect(redact("https://ghp_abcdefghijklmnopqrstuvwxyz0123@dev.azure.com/org/repo")).toBe("https://[redacted]@dev.azure.com/org/repo");
    expect(redact("git clone https://k3x9qz7mw2p4r8t6v1y5n0b3c7d2f9gh4j6l8s1a5e0u@dev.azure.com/org/_git/repo")).toBe("git clone https://[redacted]@dev.azure.com/org/_git/repo");
    expect(redact("https://glpat-abcdefghijklmnop1234@gitlab.com/g/p.git")).not.toContain("glpat-abcdefghijklmnop1234");
    // What only looks like one stays: a plain user, an e-mail address, ssh's forms, an empty password.
    for (const plain of [
      "https://user@host.com/x", "ssh://git@github.com/me/repo", "git@github.com:me/repo.git", "write to bob@example.com", "https://john.smith2024@host.example/x",
      "https://firstname-lastname-builder@host.example", "https://me:@host.example/x", "https://host.example/users/@me", "mailto:bob@example.com",
    ]) {
      expect(redact(plain), plain).toBe(plain);
    }
  });

  test("no input makes the patterns slow", () => {
    for (const unit of ["a", "a-", "a:/", "A_", "A_KEY_", "A_TOKEN_", "eyJ", "pass_", "secret_key", " -u a:", "mysql -p", "token=", "«a-", "https://hooks.slack.com/", "SG.", "x="]) {
      const text = unit.repeat(Math.ceil(20_000 / unit.length));
      const started = performance.now();
      redact(text);
      expect(performance.now() - started, unit).toBeLessThan(500);
    }
  });

  test("a long run of x- is read once, not once per x- (0.20 audit: 100k characters took 12 s)", () => {
    for (const unit of ["x-", "X-", "x-a", "a-", "pass_", "A_TOKEN_", "?key=", "PASS: "]) {
      const text = unit.repeat(Math.ceil(100_000 / unit.length));
      const started = performance.now();
      redact(text);
      expect(performance.now() - started, unit).toBeLessThan(1000);
    }
    // The header rule still finds a real one.
    expect(redact("x-api-key: abcd1234efgh")).toBe("x-api-key: [redacted]");
    expect(redact("curl -H 'X-Auth-Token: abcd1234efgh' https://api.example.com")).not.toContain("abcd1234efgh");
  });

  test("a long text is redacted in pieces, and nothing is lost or let through where they meet", () => {
    const line = "an ordinary line of output that says nothing secret at all\n";
    const filler = line.repeat(Math.ceil(70_000 / line.length));
    const secrets = ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "API_TOKEN=\nabc123def456", "password: correct-horse-battery"];
    const text = `${filler}${secrets.join("\n")}\n${filler}${secrets[0]}\n${filler}`;
    const clean = redact(text);
    expect(clean).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(clean).not.toContain("abc123def456");
    expect(clean).not.toContain("correct-horse-battery");
    expect(clean.split("\n").length).toBe(text.split("\n").length);
  });

  test("a line longer than a piece is never cut between a secret's name and its value (0.22 audit)", () => {
    // Each secret is placed so its name ends just where the old cut (the last space before 64,000) fell.
    for (const [lead, secret] of [
      ['"password": ', '"Correct-Horse-9"'],
      ["Authorization: Bearer ", "abcdefghijklmnopqrstu123"],
      ["--token ", "tok-value-123456"],
      ["password => ", '"ruby-secret-99"'],
      ["password : ", "spaced-secret-77"],
    ] as [string, string][]) {
      const filler = "word ".repeat(Math.ceil((64_000 - lead.length) / 5));
      const at = 64_000 - lead.length - 1;
      const text = `${filler.slice(0, at)} ${lead}${secret} ${"tail ".repeat(5000)}`;
      expect(redact(text).includes(secret.replace(/"/g, "")), lead).toBe(false);
      expect(redact(text).length).toBeLessThan(text.length);
    }
    // Still linear: a whole line of names with nothing to cut between them.
    for (const unit of ["a: ", "--x ", "Bearer ", "a = "]) {
      const text = unit.repeat(Math.ceil(300_000 / unit.length));
      const started = performance.now();
      redact(text);
      expect(performance.now() - started, unit).toBeLessThan(1500);
    }
  });

  test("a line longer than a piece is never cut inside a quoted secret", () => {
    for (const [lead, secret] of [
      [' API_TOKEN="', 'Sup3r Secr3tValue"'],
      [' password: "', 'Sup3r Secr3tValue"'],
      [" db_password = '", "Sup3r Secr3tValue'"],
      [' --password "', 'Sup3r Secr3tValue"'],
      [' {"clientSecret":"', 'Sup3r Secr3t Value with spaces"}'],
    ] as [string, string][]) {
      // The space inside the quotes falls just before where the old cut (the last space before 64,000) was made.
      for (const shift of [0, 3, 10, 40]) {
        const text = `${"x".repeat(63_980 - shift)}${lead}${secret} ${"tail ".repeat(5000)}`;
        const clean = redact(text);
        expect(clean.includes("Secr3t"), `${lead} ${shift}`).toBe(false);
        expect(clean.includes("Sup3r"), `${lead} ${shift}`).toBe(false);
      }
    }
    // A quoted value longer than a piece cannot be kept whole, but the text is still all there.
    const long = `password: "${"a b ".repeat(40_000)}" end`;
    expect(redact(long).endsWith(" end")).toBe(true);
    // Still linear, with quoted values everywhere on one line and none closed.
    for (const unit of ['a="b ', "a='b c ", 'x: "y', '--p "q ', '{"k":"v",']) {
      const text = unit.repeat(Math.ceil(300_000 / unit.length));
      const started = performance.now();
      redact(text);
      expect(performance.now() - started, unit).toBeLessThan(1500);
    }
  });

  test("a quoted password after a command or glued to its flag is not cut either (0.23.1 review)", () => {
    for (const lead of [" ConvertTo-SecureString \"", " mysql -p\"", " 7z a out.7z -p\"", " ConvertTo-SecureString -AsPlainText -Force \""]) {
      // The space inside the quotes falls right at the piece's end, and a few characters either side of it.
      for (const shift of [-2, -1, 0, 1, 2, 7]) {
        const before = 64_000 - lead.length - "Hunter2".length - shift;
        const text = `${"x".repeat(before)}${lead}Hunter2 Pass" ${"tail ".repeat(5000)}`;
        const clean = redact(text);
        expect(clean.includes("Hunter2"), `${lead} ${shift}`).toBe(false);
        expect(clean.includes("Pass\""), `${lead} ${shift}`).toBe(false);
      }
    }
  });

  test("a value with digits is no type, and Python's typed, Ruby's and R's settings are read (0.22 audit)", () => {
    for (const [text, secret] of [
      ["password: Hunter2;", "Hunter2"], ["token: Abc123)", "Abc123"], ['password: str = "pyhunter22"', "pyhunter22"],
      ["api_key: Optional[str] = 'opt-secret-1'", "opt-secret-1"], ['apiKey: string = "ts-secret-22"', "ts-secret-22"],
      [':password => "ruby-secret-1"', "ruby-secret-1"], ['"token" => "ruby-secret-2"', "ruby-secret-2"],
      ['password <- "r-secret-11"', "r-secret-11"], ["db_password<-'r-secret-22'", "r-secret-22"],
    ] as [string, string][]) {
      expect(redact(text), text).not.toContain(secret);
    }
    for (const plain of ["size: Int32;", "data: Uint8Array,", "token: SecretStr;", "password: str = None", "token: str = ${TOKEN}"]) {
      expect(redact(plain), plain).toBe(plain);
    }
  });

  describe("Windows and command-line forms", () => {
    const hides = (text: string, secret: string) => {
      const clean = redact(text);
      expect(clean, text).not.toContain(secret);
      expect(clean, text).toContain("[redacted]");
    };
    test("PowerShell's ConvertTo-SecureString", () => {
      hides('$p = ConvertTo-SecureString "Hunter2x" -AsPlainText -Force', "Hunter2x");
      hides("ConvertTo-SecureString -String 'Hunter2y' -AsPlainText -Force", "Hunter2y");
      hides("ConvertTo-SecureString -AsPlainText -Force Hunter2z", "Hunter2z");
    });
    test("docker login -p", () => hides("docker login -u me -p Dck3rSecret registry.example.com", "Dck3rSecret"));
    test("az login -p", () => hides("az login --service-principal -u app-id -p Az5ecret99 --tenant t", "Az5ecret99"));
    test("sqlcmd -P", () => hides("sqlcmd -S db -U sa -P SqlS3cret!", "SqlS3cret!"));
    test("Go's password := \"x\"", () => {
      hides('password := "goHunter22"', "goHunter22");
      hides("dbToken := `raw-token-1`", "raw-token-1");
    });
    test("redis-cli -a", () => hides("redis-cli -h cache -a R3disPass ping", "R3disPass"));
    test("zip -P", () => hides("zip -P Z1pPass out.zip notes.txt", "Z1pPass"));
    test("7z -p", () => hides("7z a -pS3venZip archive.7z folder", "S3venZip"));
    test("ssh-keygen -N", () => hides("ssh-keygen -t ed25519 -N Phr4seKey -f id_new", "Phr4seKey"));
    test("openssl -k", () => {
      hides("openssl enc -aes-256-cbc -k Opn55lPass -in a -out b", "Opn55lPass");
      hides("openssl pkcs12 -export -passout pass:Pkcs12Pass -out c.p12", "Pkcs12Pass");
    });
    test("a capitalised word set under a secret's name", () => {
      for (const [text, secret] of [["password: Abcdefgh;", "Abcdefgh"], ["password: Abcdefgh,", "Abcdefgh"], ["token: Sunshine", "Sunshine"], ['"password": "Abcdefgh"', "Abcdefgh"]]) hides(text!, secret!);
    });
    test("net use with a password", () => {
      hides("net use \\\\srv\\share Hunter2net /user:me", "Hunter2net");
      hides("net use Z: \\\\srv\\share /persistent:no Hunter3net /user:me", "Hunter3net");
    });
    test("net user with a password", () => hides("net user bob Hunter2usr /add", "Hunter2usr"));
    test("gh secret set --body", () => {
      hides("gh secret set DEPLOY_KEY --body Gh5ecretVal", "Gh5ecretVal");
      hides('gh secret set X -b "Gh5ecret two"', "Gh5ecret two");
    });
    test("ldapsearch -w", () => hides("ldapsearch -x -D cn=admin -w Ld4pPass -b dc=x", "Ld4pPass"));
    test("keytool -storepass and -keypass", () => {
      const clean = redact("keytool -genkey -alias a -storepass St0rePass -keypass K3yPass -keystore k.jks");
      expect(clean).not.toContain("St0rePass");
      expect(clean).not.toContain("K3yPass");
    });
    test("smbclient -U user%password", () => hides("smbclient //srv/share -U me%Smb5ecret", "Smb5ecret"));
    test("mongo -p", () => hides("mongo -u admin -p M0ngoPass --authenticationDatabase admin", "M0ngoPass"));
    test("htpasswd -b", () => {
      hides("htpasswd -b .htpasswd bob Htp4sswd", "Htp4sswd");
      hides("htpasswd -cbB /etc/nginx/.htpasswd bob Htp4sswd2", "Htp4sswd2");
    });
    test("Set-Secret keeps the name it is given, and hides the secret", () => {
      expect(redact("Set-Secret -Name GitHubToken -Secret Hunter2ps")).toBe("Set-Secret -Name GitHubToken -Secret [redacted]");
      expect(redact("Set-Secret -Name MyKey -Vault Local")).toBe("Set-Secret -Name MyKey -Vault Local");
      expect(redact("Get-Secret -Name MyKey -AsPlainText")).toBe("Get-Secret -Name MyKey -AsPlainText");
    });
    test("and what only looks like them stays", () => {
      for (const plain of [
        "password: string;", "secret: Secret;", "token: SecretStr;", "password: Password;", "key: Token;", "size: Int32;", "data: Uint8Array,", "apiKey: Option<String>,",
        'password := os.Getenv("DB_PASSWORD")', "ssh-keygen -t ed25519 -N \"\" -f key", "docker login --password-stdin registry.example.com",
        "openssl enc -aes-256-cbc -pass env:PW -in a", "ConvertTo-SecureString $plain -AsPlainText -Force", "zip -r out.zip folder", "gzip -P 4 big.log",
        "redis-cli ping", "docker run -p 8080:80 nginx", "7z x archive.7z -oout",
        "net use \\\\srv\\share * /user:me", "net use Z: \\\\srv\\share /persistent:no", "net user bob /domain", "net user", "ldapsearch -x -W -b dc=x",
        "keytool -list -storepass:env STOREPASS -keystore k.jks", "mongo -u admin -p --authenticationDatabase admin", "htpasswd .htpasswd bob", "gh secret set X < file.txt",
      ]) {
        expect(redact(plain), plain).toBe(plain);
      }
    });
    test("and none of them makes the patterns slow", () => {
      for (const unit of ["docker login ", "openssl -k", "7z -p", "sqlcmd -P", "ssh-keygen ", "password := ", "ConvertTo-SecureString ", "redis-cli -a", "net use \\\\a ", "net user a ", "keytool -storepass ", "htpasswd -b a ", "smbclient -U a%", "mongo -p ", "https://:a", "https://a@"]) {
        const text = unit.repeat(Math.ceil(100_000 / unit.length));
        const started = performance.now();
        redact(text);
        expect(performance.now() - started, unit).toBeLessThan(1000);
      }
    });
  });

  test("the shapes the 0.23.1 review found leaking are hidden: Docker's and npm's auth, .netrc, custom headers", () => {
    const leaking: [string, string][] = [
      ['{"auths":{"registry.example.com":{"auth":"bWFkZXVwOm5vdHJlYWw="}}}', "bWFkZXVwOm5vdHJlYWw="],
      ['{\n  "_auth": "bWFkZXVwOnNlY3JldA=="\n}', "bWFkZXVwOnNlY3JldA=="],
      ["_auth=bWFkZXVwOnNlY3JldA==", "bWFkZXVwOnNlY3JldA=="],
      ["_auth = bWFkZXVwOnNlY3JldA==", "bWFkZXVwOnNlY3JldA=="],
      ["machine example.com login someone password Mad3upNetrc", "Mad3upNetrc"],
      ["machine example.com\n  login someone\n  password Mad3upNetrc2\ndefault login anon password Mad3upNetrc3", "Mad3upNetrc"],
      ['{"headers":{"X-Custom-Auth":"madeupvalue123","Accept":"application/json"}}', "madeupvalue123"],
      ['fetch(url, { headers: { "Session-Id": "madeupsession9", "X-Request-Cookie": \'madeupcookie9\' } })', "madeupsession9"],
      ['fetch(url, { headers: { "Session-Id": "madeupsession9", "X-Request-Cookie": \'madeupcookie9\' } })', "madeupcookie9"],
      ['{"headers": {"X-Partner-Key": "madeuppartner1", "X-Trace": "t1"}}', "madeuppartner1"],
    ];
    for (const [text, secret] of leaking) {
      const clean = redact(text);
      expect(clean, text).not.toContain(secret);
      expect(clean, text).toContain("[redacted]");
    }
    // What only names them, or is no secret, stays.
    for (const plain of ['"auth": true', '"author": "Jane Doe"', "oauth=enabled", '{"headers":{"Accept":"application/json","X-Trace":"t1"}}', "machine learning needs data"]) {
      expect(redact(plain), plain).toBe(plain);
    }
    const header = redact('{"headers":{"X-Custom-Auth":"madeupvalue123","X-Trace":"t1"}}');
    expect(header).toContain('"X-Trace":"t1"');
    for (const unit of ['"headers":{', "machine a ", '"auth":"', "headers: { a-auth: 'x', "]) {
      const text = unit.repeat(Math.ceil(100_000 / unit.length));
      const started = performance.now();
      redact(text);
      expect(performance.now() - started, unit).toBeLessThan(1000);
    }
  });

  test("headers are found in Python's dictionaries too, and a name full of secret words costs its length", () => {
    const leaking: [string, string][] = [
      ['headers = {"X-Session-Id": "madeupsess1", "Accept": "text/html"}', "madeupsess1"],
      ["requests.get(url, headers={'X-Partner-Token': 'madeuptok2'})", "madeuptok2"],
      ['{"headers": {"X-Session-Id": "madeupsess3"}}', "madeupsess3"],
    ];
    for (const [text, secret] of leaking) expect(redact(text), text).not.toContain(secret);
    expect(redact('headers = {"Accept": "text/html"}')).toBe('headers = {"Accept": "text/html"}');
    // The 0.23.2 review's shape: one long name made of the words, which once cost its length squared.
    for (const text of [`headers: { ${"key".repeat(6600)} }`, `headers: { "${"key".repeat(6600)} }`, `headers: { ${"key".repeat(6600)} }\n`.repeat(3)]) {
      const started = performance.now();
      redact(text);
      expect(performance.now() - started).toBeLessThan(400);
    }
  });

  test("the .netrc rule reads machine and default only where the file has them, not in a sentence", () => {
    for (const plain of ["The default password is required", "Note: default password policy applies", "This machine needs a password reset"]) {
      expect(redact(plain), plain).toBe(plain);
    }
    expect(redact("default login anon password Mad3upNetrc4")).not.toContain("Mad3upNetrc4");
    expect(redact("  machine example.com login me password Mad3upNetrc5")).not.toContain("Mad3upNetrc5");
    expect(redact("printf 'machine example.com login me password Mad3upNetrc6\\n' > ~/.netrc")).not.toContain("Mad3upNetrc6");
  });

  test(".netrc text is hidden wherever it appears: numbered, escaped, several on a line, quoted, listed (0.23.2 review)", () => {
    const leaking: [string, string][] = [
      ["     1→machine github.com login me password Mad3upNr01", "Mad3upNr01"],
      ["     1\tmachine github.com login me password Mad3upNr02", "Mad3upNr02"],
      ["     1→machine github.com\n     2→  login me\n     3→  password Mad3upNr03", "Mad3upNr03"],
      ['{"content":"# creds\\nmachine api.heroku.com\\n  login me@example.com\\n  password Mad3upNr04\\n"}', "Mad3upNr04"],
      ['"machine api.heroku.com\\n  login me\\n  password Mad3upNr05"', "Mad3upNr05"],
      ["machine a.example.com login u password Mad3upNr06 machine b.example.com login v password Mad3upNr07", "Mad3upNr06"],
      ["machine a.example.com login u password Mad3upNr06 machine b.example.com login v password Mad3upNr07", "Mad3upNr07"],
      ["echo machine h login u password Mad3upNr08 >> ~/.netrc", "Mad3upNr08"],
      ["> machine example.com login me password Mad3upNr09", "Mad3upNr09"],
      ["- machine example.com login me password Mad3upNr10", "Mad3upNr10"],
      ["* default login anon password Mad3upNr11", "Mad3upNr11"],
      ["machine example.com password Mad3upNr12", "Mad3upNr12"],
      ["machine 10.0.0.5\n\tlogin admin\n\tpassword \"Mad3up Nr13\"", "Mad3up Nr13"],
      ['echo "machine example.com login me password Mad3upNr14" >> ~/.netrc', "Mad3upNr14"],
      ["machine example.com password Mad3upNr15 login me", "Mad3upNr15"],
      ["MACHINE example.com LOGIN me PASSWORD Mad3upNr16", "Mad3upNr16"],
      ["machine\\texample.com\\tlogin\\tme\\tpassword\\tMad3upNr17", "Mad3upNr17"],
    ];
    for (const [text, secret] of leaking) {
      const clean = redact(text);
      expect(clean, text).not.toContain(secret);
      expect(clean, text).toContain("[redacted]");
    }
    // Sentences with the same words stay as they are.
    for (const plain of [
      "The default password is required", "Note: default password policy applies", "This machine needs a password reset",
      "machine learning needs a password manager", "Set a default password for new users.", "Use the default: password must be 12 characters",
      "a state machine with password hashing", "Every machine and default config needs review",
    ]) {
      expect(redact(plain), plain).toBe(plain);
    }
  });

  test("the .netrc rule costs the length of its text, and a real entry after a long run of near misses is still hidden", () => {
    const shapes = ["machine ", "default ", "machine x ", "machine a.b ", "login a ", "password ", "machine a.b password ", "\\nmachine ",
      "machine a.b login u password\\t", "default login ", "machine a.b " + "login ".repeat(60), "password \"", "password \\\"", "machine a.b login u password \"x"];
    for (const shape of shapes) {
      const prefix = shape.repeat(Math.ceil(40_000 / shape.length)).slice(0, 40_000);
      const started = performance.now();
      const clean = redact(`${prefix}\nmachine example.com login me password Mad3upNr99\n`);
      expect(performance.now() - started, shape).toBeLessThan(400);
      expect(clean, shape).not.toContain("Mad3upNr99");
    }
  });

  test("XML settings, long flags and code after a .netrc entry are hidden; a switch that turns one off is not (round 9)", () => {
    for (const [text, secret] of [
      ["<password>Mad3upXml01</password>", "Mad3upXml01"], ['<server><id>x</id><password type="plain">Mad3upXml02</password></server>', "Mad3upXml02"],
      ["<ApiToken>Mad3upXml03</ApiToken>", "Mad3upXml03"], ['<add key="DbPassword" value="Mad3upXml04" />', "Mad3upXml04"],
      ['<add key="ClearTextPassword" value="Mad3upXml05"/>', "Mad3upXml05"], ["az acr login --registry-password Mad3upFlag6", "Mad3upFlag6"],
      ["tool --db-password=Mad3upFlag7", "Mad3upFlag7"], ["machine api.example.com\npassword = \"Mad3upCode8\"", "Mad3upCode8"],
      // A real entry after a long run of near misses.
      [`${"<password>".repeat(3000)}<password>Mad3upXml09</password>`, "Mad3upXml09"], [`${"--db-".repeat(5000)} --db-password Mad3upFlag10`, "Mad3upFlag10"],
      [`${"eyJ-".repeat(10_000)} eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.c2lnbmF0dXJl`, "eyJzdWIiOiIxMjM0"],
    ]) {
      const started = performance.now();
      expect(redact(text!), text!.slice(-60)).not.toContain(secret);
      expect(performance.now() - started, text!.slice(-60)).toBeLessThan(400);
    }
    for (const plain of ["pg_dump --no-password --verbose shop", "<password-policy>strict</password-policy>", '<add key="Theme" value="dark" />', "<token/>", "--password-file /run/secrets/db"]) {
      expect(redact(plain), plain).toBe(plain);
    }
  });

  // Round 10: a JSON web token glued after a "-" or "_" (x-eyJ..., token_eyJ...) was not seen.
  test("a JSON web token is hidden after a hyphen too, and nothing that only looks a little like one", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl";
    for (const [text, kept] of [
      [jwt, ""], [`x-${jwt}`, "x-"], [`X-Trace: x-${jwt}`, "X-Trace: x-"], [`a-b-${jwt} end`, "a-b-"], [`--trace=-${jwt}`, "--trace=-"], [`token_${jwt}`, "token_"],
      [`see ${jwt}, then`, "see "], [`"${jwt}"`, '"'], [`foo.${jwt}`, "foo."], ["eyJhbGciOiJub25lIn0.eyJzdWIiOiIxMjM0NTY3ODkwIn0.", ""],
    ] as const) {
      const hidden = redact(text);
      expect([text, hidden.includes("eyJzdWIiOiIxMjM0NTY3ODkwIn0"), hidden.startsWith(`${kept}[redacted]`)]).toEqual([text, false, true]);
    }
    for (const plain of [
      "eyJ-is-a-prefix.eyJ-too", "x-eyJshort.eyJshort.sig", "package-eyJ.eyJ", "eyJhbGciOiJIUzI1NiJ9 alone", "file.eyJ.txt", "aeyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig",
      "The build ran the tests and printed what passed.", "my-component.tsx imports eyJ-utils",
    ]) expect([plain, jwtSpans(plain)]).toEqual([plain, []]);
    // Each place is read a few times at most, whatever the text is made of.
    for (const unit of ["eyJ-", "-eyJ", ".eyJ", "-eyJaaaaaaaa.", ".eyJaaaaaaaaaa", "eyJaaaaaaaaa.eyJ-", "a-", "eyJaaaaaaaaaaaa.eyJ", "x-eyJaaaaaaaaaaa"]) {
      const text = unit.repeat(Math.ceil(1_000_000 / unit.length));
      const started = performance.now();
      jwtSpans(text);
      jwtSpans(`${text}.eyJbbbbbbbbbbb.sig`);
      expect([unit, performance.now() - started < 500]).toEqual([unit, true]);
    }
  });

  test("every rule costs the length of what it reads, whatever the text is made of", () => {
    // Pieces of what the rules look for, each repeated into a long text in several ways: alone, as
    // one long word, between separators, almost a match. A rule that backtracks over its input would
    // take many times longer than plain prose of the same length.
    const atoms = [
      "key", "token", "auth", "secret", "password", "passwd", "pass", "pwd", "session", "cookie", "KEY", "_KEY", "TOKEN", "_PASS", "A_", "_",
      "machine", "default", "headers", "headers: {", '"headers": {', "headers = {", "x-", "x-token", "authorization", "bearer ", "Bearer aaaaaaaaaaaa",
      "-p", "-u ", "--user ", "--token", "docker login", "mysql", "net use \\\\s\\x ", "net user ", "keytool", "-storepass ", "eyJ", "eyJaaaaaaaaa.",
      "https://", "http://a:b@", "@", ":", "=", '"', "'", "`", "{", "}", "_auth", "PASSWORD=", "machine x ", "password ", "sshpass -p",
      "redis-cli", "ssh-keygen", "openssl", "sqlcmd", "7z", "gh secret set", "ldapsearch", "smbclient -U a%", "mongo", "htpasswd -b ",
      "ConvertTo-SecureString", "?key=", "&sig=", "hooks.slack.com/services/", "\u00ab", "\u00absecret:", "password: str = ", "password: ",
      "secretKey", "api_key", "access_token", "password := ", "1000:1000", "ghp_", "sk-", "AKIA",
      "eyJ-", "eyJaaaaaaaaa.eyJ-", "<password>", "<password ", "<a:password>", '<add key="password" value="', 'key="', "--db-", "--db-password ", "--no-password ",
    ];
    const size = 32_000;
    const fill = (unit: string) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
    const time = (text: string) => {
      const started = performance.now();
      redact(text);
      return performance.now() - started;
    };
    const prose = fill("The build ran the tests and printed what passed and what failed. ");
    time(prose);
    const plain = Math.min(time(prose), time(prose), time(prose));
    // Several times plain prose, and never under a floor that a busy computer's pauses stay below.
    const budget = Math.max(150, plain * 6);
    const slow: string[] = [];
    for (const atom of atoms) {
      for (const text of [fill(atom), fill(`${atom} `), fill(`${atom}a`), fill(`${atom}:`), fill(`${atom}=`), fill(`${atom}\n`), `headers: { ${fill(atom).slice(0, 19_000)} }`]) {
        const took = time(text);
        if (took > budget && time(text) > budget) slow.push(`${JSON.stringify(text.slice(0, 30))}: ${Math.round(took)} ms`);
      }
    }
    expect(slow, `plain prose took ${Math.round(plain)} ms`).toEqual([]);
  }, 300_000);

  test("a text cut short is redacted before the cut, so no half secret is left", () => {
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const text = `${"a ".repeat(45)}${token} and more`;
    // Cut after 100 characters, the token's first ten characters would be too short to be known for one.
    expect(redact(text.slice(0, 100))).toContain("ghp_abcdef");
    expect(redactCut(text, 100)).not.toContain("ghp_abcdef");
    expect(redactCut(text, 100).length).toBeLessThanOrEqual(100);
    expect(redactCut("x".repeat(50_000), 10, (value, max) => `${value.slice(0, max)} (${value.length - max} more)`)).toBe(`${"x".repeat(10)} (49990 more)`);
  });

  test("what only names a secret, or says what it is like, stays readable (0.20 audit)", () => {
    for (const plain of [
      "password: string;", "  token?: string;", "token: string", "secret: Secret;", "apiKey: Option<String>,", "password: str = None",
      "--- PASS: TestLogin (0.00s)", "PASS: 12 tests", "GIT_AUTHOR_NAME=Me", "GIT_AUTHOR_EMAIL=me@example.com", "PWD=/home/me", "export PWD=C:\\work", "OLDPWD=/tmp",
      "PASSWORD_MIN_LENGTH=8", "TOKEN_TTL=3600", "JWT_SECRET_FILE=/run/secrets/jwt", "AUTH_URL=https://auth.example.com", "NEXTAUTH_URL=https://app.example.com",
      "OAUTH_PROVIDER=github", "API_TOKEN=${API_TOKEN}", "DB_PASSWORD=%DB_PASSWORD%", "REQUIRE_PASSWORD=true", "max_tokens: 4096", "author: Ada",
    ]) {
      expect(redact(plain), plain).toBe(plain);
    }
    // And the same names with a secret in them are still hidden.
    for (const [text, secret] of [
      ["password: Hunter2Hunter2", "Hunter2Hunter2"], ["DB_PASS: hunter22", "hunter22"], ["DB_PWD=hunter22", "hunter22"], ["BASIC_AUTH=user:pw123", "user:pw123"],
      ["DRIVER={x};UID=sa;PWD=secret99;", "secret99"], ["pass: hunter22", "hunter22"], ["API_TOKEN=abc123def456", "abc123def456"],
      ["https://maps.example.com/api?key=AbCdEf123456&q=x", "AbCdEf123456"], ["https://app.example.com/cb?code=4/0AbCdEf&state=1", "4/0AbCdEf"],
    ] as [string, string][]) {
      expect(redact(text), text).not.toContain(secret);
    }
  });

  test("the commands a report lists are redacted too", () => {
    const runs = commandsFrom([
      { t: 1, ev: "tool", id: "a", kind: "execute", input: "VERCEL_TOKEN=abc123def456ghi789jkl vercel deploy --prod" },
      { t: 2, ev: "tool_end", id: "a", output: "Production: https://x.vercel.app", exitCode: 0 },
    ]);
    const notable = notableCommands(runs);
    expect(notable[0]).toMatchObject({ kind: "deploy", outcome: "passed" });
    expect(notable[0]?.command).not.toContain("abc123def456ghi789jkl");
    expect(commandKind("git push origin main")).toBe("push");
    expect(commandKind("bun test")).toBeUndefined();
  });
});
