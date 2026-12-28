// What a program other than the app reads of the settings: everything, without what unlocks something.
import { expect, test } from "bun:test";
import { NOTIFY_TOKEN_STORED, defaultConfig, type Config } from "../src/config";
import { configForApp, configFromApp, redactConsole, secretName, withoutSecrets } from "../src/daemon";

test("tokens, keys and passwords in addresses are hidden; the rest is kept", () => {
  const config = {
    port: 47615, notify_url: "https://ntfy.example/topic", notify_token: "tk_live_123",
    agents: { qwen: { label: "Qwen", options: { model: "big", api_key: "sk-abc" } } },
    custom_models: { local: { base_url: "https://user:hunter2@llm.example/v1", label: "Local" } },
    remote: { enabled: true, roots: ["C:\\code"] },
  };
  const seen = withoutSecrets(config);
  expect(JSON.stringify(seen)).not.toContain("tk_live_123");
  expect(JSON.stringify(seen)).not.toContain("sk-abc");
  expect(JSON.stringify(seen)).not.toContain("hunter2");
  expect(seen.custom_models.local.base_url).toBe("https://[hidden]@llm.example/v1");
  expect(seen.agents.qwen.options.model).toBe("big");
  expect(seen.notify_url).toBe("https://ntfy.example/topic");
  expect(seen.remote).toEqual(config.remote);
  // The original is not touched.
  expect(config.notify_token).toBe("tk_live_123");
});

test("a password that holds an \"@\" is hidden whole, up to the last \"@\" before the path", () => {
  const seen = withoutSecrets({ custom_models: { local: { base_url: "https://user:p@ssw0rd@llm.example.com/v1?x=a@b" } }, note: "db at postgres://u:p@ss@h/db" });
  expect(seen.custom_models.local.base_url).toBe("https://[hidden]@llm.example.com/v1?x=a@b");
  expect(JSON.stringify(seen)).not.toContain("ssw0rd");
  expect(seen.note).not.toContain("ss@h");
  expect(seen.note).toContain("@h/db");
});

test("a secret in any text is hidden too, and names that only look close are not (0.20 audit)", () => {
  const config = {
    agents: { qwen: { label: "Qwen", options: { max_tokens: "4096", author: "Ada", tokenizer: "bpe", token_url: "https://auth.example/token", hotkey: "ctrl+k" } } },
    notes: "set GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789 before",
    command: ["deploy --password hunter22secret"],
    accessKey: "AKIAABCDEFGHIJKLMNOP2", clientSecret: "plain-looking", api_key: "x",
  };
  const seen = withoutSecrets(config);
  const text = JSON.stringify(seen);
  for (const secret of ["ghp_abcdefghijklmnopqrstuvwxyz0123456789", "hunter22secret", "AKIAABCDEFGHIJKLMNOP2", "plain-looking"]) expect(text).not.toContain(secret);
  expect(seen.api_key).toBe("[hidden]");
  expect(seen.agents.qwen.options).toEqual(config.agents.qwen.options);
  for (const name of ["max_tokens", "maxTokens", "author", "tokenizer", "token_url", "password_min_length", "hotkey", "key"]) expect(secretName(name), name).toBe(false);
  for (const name of ["notify_token", "apiKey", "api_key", "privateKey", "DB_PASSWORD", "clientSecret", "auth", "basic_auth", "cookie"]) expect(secretName(name), name).toBe(true);
});

test("the daemon's log lines have their secrets taken out, whatever module writes them (0.20 audit)", () => {
  const written: unknown[][] = [];
  const sink = { log: (...args: unknown[]) => written.push(args), error: (...args: unknown[]) => written.push(args), warn: (...args: unknown[]) => written.push(args), info: (...args: unknown[]) => written.push(args), debug: (...args: unknown[]) => written.push(args) };
  redactConsole(sink);
  redactConsole(sink); // twice is once
  sink.error("could not push to https://me:hunter2secret@github.com/me/app.git");
  sink.log("ran", { command: "curl -H 'Authorization: Bearer abcdefghijklmnop1234' x" });
  sink.warn(new Error("API_TOKEN=s3cr3t-value-123 refused"));
  // A name in one argument and its value in the next are read together (0.22 audit).
  sink.log("--token", "flagvalue-1234567");
  sink.log("password:", "Hunter2spread");
  sink.log("Authorization: Bearer", "abcdefghijklmnopqrstu9");
  sink.info(42, null);
  const text = JSON.stringify(written);
  for (const secret of ["hunter2secret", "abcdefghijklmnop1234", "s3cr3t-value-123", "flagvalue-1234567", "Hunter2spread", "abcdefghijklmnopqrstu9"]) expect(text).not.toContain(secret);
  expect(written.at(-1)).toEqual([42, null]);
  expect(written).toHaveLength(7);
});

test("the app gets the notification token only as a mark that one is saved, and the mark sent back keeps it (round 10)", () => {
  const saved = { ...defaultConfig(), notify_token: "tk_madeup_0123" } as Config;
  const sent = configForApp(saved);
  expect(JSON.stringify(sent)).not.toContain("tk_madeup_0123");
  expect({ token: sent.notify_token, stored: sent.notify_token_stored }).toEqual({ token: NOTIFY_TOKEN_STORED, stored: true });
  // Sent back unchanged: the saved token stays. Cleared: it goes. Typed anew: the new one.
  expect(configFromApp(sent, saved).notify_token).toBe("tk_madeup_0123");
  expect(configFromApp({ ...sent, notify_token: "" }, saved).notify_token).toBe("");
  expect(configFromApp({ ...sent, notify_token: "tk_new_456" }, saved).notify_token).toBe("tk_new_456");
  expect("notify_token_stored" in configFromApp(sent, saved)).toBe(false);
  // Without a token there is nothing to keep.
  const none = configForApp({ ...saved, notify_token: "" });
  expect({ token: none.notify_token, stored: none.notify_token_stored }).toEqual({ token: "", stored: false });
});
