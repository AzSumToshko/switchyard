// The .netrc rule (src/reportkit.ts hideNetrc, netrcPasswordAt) as the round 10 review asked for it:
// an entry is read word by word from "machine <host>" or "default", and counts only when its
// keywords follow one another. Prose that uses the same words passes, in a report and in a commit.
import "./home";
import { describe, expect, test } from "bun:test";
import { redact } from "../src/reportkit";
import { secretsInPatch } from "../src/toolbox/git/change";
import { holdsSecret } from "../src/toolbox/git/scan";

const inPatch = (text: string, file = "README.md") => secretsInPatch(`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1,0 +1 @@\n+${text.split("\n").join("\n+")}\n`).length > 0;

/** Sentences from docs and READMEs about machines, logins, passwords, tokens and keys. */
const PROSE = [
  "Each build machine has a login shell; password prompts are disabled.",
  "On a new machine, login with your account and the password provided by IT.",
  "By default login uses password authentication.",
  "The default password is required.",
  "This machine needs a password reset.",
  "Set the machine name, login name, and password in the installer.",
  "Each machine login password must be rotated every 90 days.",
  "The default login admin password admin combination is insecure and must be changed.",
  "On the build machine example.com login is disabled for root.",
  "The machine example.com password policy requires rotation.",
  "Store your API key in a secrets manager, never in the repository.",
  "Tokens expire after one hour; refresh tokens last thirty days.",
  "Your access token is shown once, so copy it before closing the page.",
  "Use a password manager to generate a unique password for every machine.",
  "Log in to the machine with your account, then run the setup script.",
  "If the login fails three times, the account is locked for ten minutes.",
  "The default account has no password until you set one.",
  "Rotate the signing key whenever someone with access leaves the team.",
  "Never share your private key; the public key is safe to publish.",
  "A machine account authenticates with a certificate, not a password.",
  "Pass the token in the Authorization header as a bearer token.",
  "The secret is read from the environment at start-up.",
  "Keys are stored encrypted at rest and decrypted only in memory.",
  "Machine learning models need a lot of data and a GPU.",
  "Use the default port unless another service is already listening on it.",
  "The password must be at least 12 characters long and contain a digit.",
  "A login token is issued after you confirm the code sent by email.",
  "Ask an administrator to reset the password of a service account.",
  "Your machine should have at least 16 GB of memory.",
  "Each default machine image ships with login disabled and password auth off.",
  "Use the account page to change your password or add a passkey.",
  "SSH keys let you log in to a remote machine without typing a password.",
  "The default login page redirects to the dashboard after sign-in.",
  "In a .netrc file, each machine line names a host, a login and a password.",
  "The login command prints a one-time code; paste it into the browser.",
  "When a machine joins the domain, its account password changes automatically.",
  "Every machine and default config needs review.",
  "a state machine with password hashing",
];

/** Code that uses the same words. */
const CODE = [
  "const { machine, login, password } = options;",
  "def login(machine, password=None):",
  "switch (kind) { default: login = true; break; }",
  "if (machine.login && machine.password) connect(machine);",
  "machine_id = os.hostname()",
  "ssh machine login",
  "for machine in machines: print(machine.login)",
];

describe(".netrc entries are read word by word", () => {
  test("prose and code with the same words pass unchanged, in a report and in a commit", () => {
    expect(PROSE.length).toBeGreaterThanOrEqual(30);
    for (const text of [...PROSE, ...CODE]) {
      expect(redact(text), text).toBe(text);
      expect([text, holdsSecret(text, "README.md"), holdsSecret(text)]).toEqual([text, false, false]);
      expect([text, inPatch(text)]).toEqual([text, false]);
    }
    // All of them at once, one after another, as a README would have them.
    const page = PROSE.join("\n");
    expect(redact(page)).toBe(page);
    expect(holdsSecret(page, "README.md")).toBe(false);
  });

  test("real entries are hidden: escapes of JSON, printf and PowerShell, quotes, accounts", () => {
    const leaking: [string, string][] = [
      ['Set-Content ~/_netrc "machine h.example.com`nlogin me`npassword Mad3upPs01"', "Mad3upPs01"],
      ["\"machine h.example.com`tlogin`tme`tpassword`tMad3upPs02\"", "Mad3upPs02"],
      ['machine example.com login me password ab"Mad3upQ03', "Mad3upQ03"],
      ["machine example.com login me password 'Mad3up Q04 runs on", "Mad3up Q04 runs on"],
      ['machine example.com login me password "Mad3up Q05 and no end', "Q05 and no end"],
      ["machine example.com login me password x1Mad3up account Mad3upAcct06", "Mad3upAcct06"],
      ["machine example.com\nlogin me\naccount Mad3upAcct07\npassword Mad3upPw07", "Mad3upAcct07"],
      ["machine example.com\nlogin me\naccount Mad3upAcct07\npassword Mad3upPw07", "Mad3upPw07"],
      ["default login anon account Mad3upAcct08", "Mad3upAcct08"],
      ["machine example.com login me password ab\\ncdMad3up09", "cdMad3up09"],
      ['{"x":"machine example.com\\nlogin me\\npassword \\"Mad3up Q10\\"\\n"}', "Mad3up Q10"],
      ["> machine example.com\n> login me\n> password Mad3upMd11", "Mad3upMd11"],
      ["`machine example.com login me password Mad3upBt12`", "Mad3upBt12"],
      ["machine example.com login me password Mad3upNr13 # the laptop", "Mad3upNr13"],
      ["echo 'machine h login u password Mad3upNr14' >> ~/.netrc", "Mad3upNr14"],
      ["     1→machine github.com\n     2→  login me\n     3→  password Mad3upNr15", "Mad3upNr15"],
      ["machine example.com login me password Mad3up\\\"Nr16", "Nr16"],
      ["Use the default login admin password Mad3upNr17", "Mad3upNr17"],
    ];
    for (const [text, secret] of leaking) {
      const clean = redact(text);
      expect(clean, text).not.toContain(secret);
      expect(clean, text).toContain("[redacted]");
    }
    // Only the values: the rest of the entry, and what is around it, stays.
    expect(redact("machine example.com login me password Mad3upNr18 # the laptop")).toBe("machine example.com login me password [redacted] # the laptop");
    expect(redact('echo "machine h.io login u password Mad3upNr19" >> ~/.netrc')).toBe('echo "machine h.io login u password [redacted]" >> ~/.netrc');
    expect(redact("printf 'machine h.io\\nlogin u\\npassword Mad3upNr20\\n' > ~/.netrc")).toBe("printf 'machine h.io\\nlogin u\\npassword [redacted]\\n' > ~/.netrc");
  });

  test("a commit that writes an entry is refused, whatever separates its words", () => {
    for (const text of [
      'Set-Content ~/_netrc "machine h.example.com`nlogin me`npassword hunter2abc"',
      "machine example.com\nlogin me\naccount hunter2acct",
      'machine example.com login me password "hunter two"',
      "machine example.com login me password hun\"ter22",
    ]) {
      expect([text, holdsSecret(text, "setup.ps1")]).toEqual([text, true]);
      expect([text, inPatch(text, "setup.ps1")]).toEqual([text, true]);
    }
  });

  test("reading costs the length of the text, and a real entry after a long run of near misses is still hidden", () => {
    const shapes = [
      "machine ", "default ", "machine a.b login ", "`n", "\\n", "machine a.b password \"", "password `", "login \\\"", "machine a.b login u password x ",
      "default login a password ", "\\\\n", "machine\\t", "machine a.b\n> ", "  1→machine ", "macdef ", "account ", "x.machine ", "\"machine ", "'machine a.b login ",
      "machine a.b login u password\\t", "machine a.b login u password `", "machine a.b login u password \\\"x", "machine `nmachine ", "machine a.b account \\n",
      "login password account port ", "machine " + "a".repeat(500) + " ", "\\nx\\nx", "`tlogin`t",
    ];
    for (const shape of shapes) {
      const prefix = shape.repeat(Math.ceil(40_000 / shape.length)).slice(0, 40_000);
      const text = `${prefix}\nmachine example.com login me password Mad3upNr99\n`;
      let started = performance.now();
      const clean = redact(text);
      expect(performance.now() - started, shape).toBeLessThan(400);
      expect(clean, shape).not.toContain("Mad3upNr99");
      started = performance.now();
      holdsSecret(text, "notes.md");
      expect(performance.now() - started, shape).toBeLessThan(1500);
    }
  });
});
