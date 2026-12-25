// What a program other than the app reads of the settings: everything, without what unlocks something.
import { expect, test } from "bun:test";
import { withoutSecrets } from "../src/daemon";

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
