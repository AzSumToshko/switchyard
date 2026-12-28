// XML settings, command-line flags and JSON web tokens in redaction (src/reportkit.ts hideXml,
// hideFlags, hideJwt), as the round 10 review found them leaking: each is a scanner now, so these
// check both directions and the time each takes on text made to slow it down.
import "./home";
import { describe, expect, test } from "bun:test";
import { redact } from "../src/reportkit";
import { holdsSecret } from "../src/toolbox/git/scan";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlTWFkM3Vw";

const LEAKING: [string, string][] = [
  ["<password><![CDATA[Mad3upX01]]></password>", "Mad3upX01"],
  ["<password>\n    <![CDATA[Mad3up X02 with spaces]]>\n</password>", "Mad3up X02"],
  ["<password>\n    Mad3upX03\n</password>", "Mad3upX03"],
  ["<settings>\n  <apiToken>\n    Mad3upX04\n  </apiToken>\n</settings>", "Mad3upX04"],
  ['<add value="Mad3upX05" key="DbPassword"/>', "Mad3upX05"],
  ["<add key='DbPassword' value='Mad3upX06'/>", "Mad3upX06"],
  ["<add value='Mad3upX07' key='ClearTextPassword' />", "Mad3upX07"],
  ['<add\n  key="ApiKey"\n  value="Mad3upX08" />', "Mad3upX08"],
  ["<password type='plain'>Mad3upX09</password>", "Mad3upX09"],
  ["<ns:Password>Mad3upX10</ns:Password>", "Mad3upX10"],
  ["<password><![CDATA[Mad3upX11 and no end", "Mad3upX11"],
  ["tool --db_password Mad3upF01 --verbose", "Mad3upF01"],
  ["tool --pass Mad3upF02", "Mad3upF02"],
  ["tool --db-pass Mad3upF03", "Mad3upF03"],
  ["tool --DB_PASSWORD=Mad3upF04", "Mad3upF04"],
  ["tool --api_key Mad3upF05", "Mad3upF05"],
  ["tool --password \\\n    Mad3upF06", "Mad3upF06"],
  ["tool --password `\r\n    Mad3upF07", "Mad3upF07"],
  ['tool --registry-token "Mad3up F08"', "Mad3up F08"],
  ["tool -password Mad3upF09", "Mad3upF09"],
  ["tool --password -Mad3upF10", "Mad3upF10"],
  [`token-${JWT}`, "eyJzdWIiOiIxMjM0NTY3ODkwIn0"],
  [`a_${JWT}`, "eyJzdWIiOiIxMjM0NTY3ODkwIn0"],
  [`Authorization=${JWT}`, "eyJzdWIiOiIxMjM0NTY3ODkwIn0"],
  [`"${JWT}"`, "eyJzdWIiOiIxMjM0NTY3ODkwIn0"],
  ["eyJhbGciOiJub25lIn0.eyJzdWIiOiJNYWQzdXAifQ.", "eyJzdWIiOiJNYWQzdXAifQ"],
];

const PLAIN = [
  "pg_dump --no-password --verbose shop", "tool --password-file /run/secrets/db", "rsync --pass-through x", "x264 --pass 1 --bitrate 1000",
  "docker login --password-stdin -u me registry.example.com", "claude --max-tokens 1000", "tool --tokens 5", "tool --secret-name db-password",
  "tool --no-token --no-secret", "Use --pass-through to keep the caller's environment.", "kubectl get secret -o yaml",
  "<password-policy>strict</password-policy>", '<add key="Theme" value="dark" />', "<token/>", "<passwordHint>Your first pet</passwordHint>",
  "<SecretField label=\"Secret\" />", "<p>Your password must be long.</p>", "<label for=\"password\">Password</label>", "<password></password>",
  '<add key="DbPassword" value="" />', "keyJabberwocky.eyJunk", "the eyJ prefix marks a JSON web token", "a-b-c.d-e-f.g",
];

describe("XML settings, flags and JSON web tokens", () => {
  test("the shapes the round 10 review found leaking are hidden", () => {
    for (const [text, secret] of LEAKING) {
      const clean = redact(text);
      expect(clean, text).not.toContain(secret);
      expect(clean, text).toContain("[redacted]");
    }
    // Only the value: the markup and the flag stay.
    expect(redact("<password><![CDATA[Mad3upX12]]></password>")).toBe("<password><![CDATA[[redacted]]]></password>");
    expect(redact("<password>\n  Mad3upX13\n</password>")).toBe("<password>\n  [redacted]\n</password>");
    expect(redact('<add value="Mad3upX14" key="DbPassword"/>')).toBe('<add value="[redacted]" key="DbPassword"/>');
    expect(redact("tool --db_password Mad3upF11 --verbose")).toBe("tool --db_password [redacted] --verbose");
    expect(redact(`token-${JWT} rest`)).toBe("token-[redacted] rest");
  });

  test("switches, other options, markup and prose stay as they are", () => {
    for (const text of PLAIN) expect(redact(text), text).toBe(text);
  });

  test("a commit with them is refused, and one with the plain ones is not", () => {
    for (const [text, file] of [
      ["<password><![CDATA[hunter2abc]]></password>", "settings.xml"], ["<add value='hunter2abc' key='DbPassword'/>", "web.config"],
      ["tool --db_password hunter2abc", "deploy.sh"], ["tool --pass hunter2abc", "deploy.sh"],
    ] as const) {
      expect([text, holdsSecret(text, file)]).toEqual([text, true]);
    }
    for (const text of ["pg_dump --no-password --verbose shop", "tool --password-file /run/secrets/db", "rsync --pass-through x", "<password-policy>strict</password-policy>"]) {
      expect([text, holdsSecret(text, "deploy.sh")]).toEqual([text, false]);
    }
  });

  test("each costs the length of the text, and a real secret after a long run of near misses is still hidden", () => {
    const shapes = [
      "<password>", "<password ", "<password>\n", "</password>", "<a key='password' value='", "<a key=\"password\" ", "<password><![CDATA[", "<![CDATA[",
      "<", "<a b='", "<a b=\"c\" ", "<a ", "<a b", "<add key=\"token\" value=\"x\" ", "<password>x", "<password type='", "<x:password>",
      "--db_", "--pass ", "--password ", "-", "--", "--password \\\n", "--password `\n", "--no-password ", "--db-", "-p-a-s-s-", "--password=\"",
      "eyJ-", "eyJ_", "eyJaaaaaaaaa.eyJ-", "eyJaaaaaaaaa.", "_eyJaaaaaaaaa.eyJaaaaaaaaa", "eyJaaaaaaaaa.eyJaaaaaaaaa.", "-eyJ", "a.eyJ",
    ];
    const secrets = `\n<password>Mad3upZ01</password>\ntool --db_password Mad3upZ02\n<add value='Mad3upZ03' key='DbPassword'/>\ntoken-${JWT}\n`;
    for (const shape of shapes) {
      const prefix = shape.repeat(Math.ceil(40_000 / shape.length)).slice(0, 40_000);
      const started = performance.now();
      const clean = redact(prefix + secrets);
      expect(performance.now() - started, shape).toBeLessThan(400);
      for (const secret of ["Mad3upZ01", "Mad3upZ02", "Mad3upZ03", "eyJzdWIiOiIxMjM0NTY3ODkwIn0"]) expect(clean, `${shape} ${secret}`).not.toContain(secret);
    }
  });
});
