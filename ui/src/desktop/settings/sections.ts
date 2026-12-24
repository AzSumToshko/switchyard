// Which section of the page a setting is found in, for what lists settings from several of them
// (search, what differs from the defaults, the last changes).
import type { Setting } from "../../lib/types";

const GROUP_SECTION: Record<string, string> = { notifications: "notifications", tasks: "tasks", routing: "routing", agents: "agents", budget: "routing", safety: "behaviour", reports: "reports", voice: "voice", updates: "updates", phone: "phone", advanced: "advanced" };
/** The ones shown somewhere else than the rest of their group. */
const OWN: Record<string, string> = { "tasks.history": "data", "reports.keep": "data", coordination_mode: "coord", read_usage: "behaviour", usage_refresh_seconds: "behaviour", "remote.screen": "phone" };

export const sectionOf = (setting: Pick<Setting, "key" | "group">): string => OWN[setting.key] ?? GROUP_SECTION[setting.group] ?? "advanced";
