// Searching the settings. Every section stays in the page while another one is shown, so what can
// be found is read from the page itself: each row's name and explanation, each field's label. A new
// setting is found without being listed anywhere. Choosing one opens its section and shows it.
import { matchScore } from "../../lib/settings";

export interface Found { id: string; section: string; sectionTitle: string; title: string; text: string; score: number; element: HTMLElement | null }

/** Other words people look for a section by. */
const WORDS: Record<string, string> = {
  overview: "status home summary dashboard", appearance: "theme dark light mode colour color look font size zoom scale density sidebar start page accent animation clock", notifications: "alerts sound toast quiet do not disturb dnd silence push",
  tasks: "defaults isolate worktree branch copy review parallel concurrent queue", routing: "default agent budget quota limit reset delegate", behaviour: "stuck hang timeout usage quota limit", reports: "summary screenshots", shortcuts: "keys keyboard hotkeys keymap bindings snippets",
  agents: "claude codex cursor model effort permission", "custom-models": "ollama lm studio vllm local llm server api", projects: "folders check command profile", coord: "claims conflicts files hooks", tools: "browser desktop computer", permissions: "allow deny policy security rules", mcp: "servers context", secrets: "passwords keys tokens api key",
  stop: "kill switch panic freeze", phone: "mobile android pair tailscale remote ntfy screen", voice: "speech microphone wake word catalina jarvis assistant speak", editor: "code font tab size wrap line numbers minimap terminal format save", app: "windows start gauge tray autostart",
  updates: "version upgrade licence", data: "disk space storage retention clean delete", privacy: "telemetry tracking leaves network", backup: "export import reset default restore undo history", maintenance: "restart clear", health: "diagnostics doctor problems", advanced: "port config file name description sandbox",
};

const ROWS = ".set-row, .set-row-line, .health-row, .field";
const textOf = (element: Element | null | undefined): string => (element?.textContent ?? "").replace(/\s+/g, " ").trim();

export function searchSettings(root: HTMLElement, sections: { id: string; title: string }[], query: string): Found[] {
  const found: Found[] = [];
  for (const { id, title } of sections) {
    const pane = root.querySelector<HTMLElement>(`#set-pane-${id}`);
    const about = textOf(pane?.querySelector(".section-head p"));
    const whole = matchScore(query, title, `${about} ${WORDS[id] ?? ""}`);
    if (whole) found.push({ id, section: id, sectionTitle: title, title, text: about, score: whole + 4, element: null });
    if (!pane) continue;
    const seen = new Set<string>();
    pane.querySelectorAll<HTMLElement>(ROWS).forEach((row, index) => {
      const name = textOf(row.querySelector(":scope > .text > h2, :scope > th h2, :scope > .label, :scope > .truncate, :scope > .link-button")) || (row.matches(".set-row, .health-row") ? textOf(row.querySelector("h2")) : "");
      if (!name || seen.has(name)) return;
      // What a list or a table repeats for each entry is not a setting of its own.
      if (row.closest(".changed-group, .import-list")) return;
      const text = textOf(row.querySelector("p, .help"));
      // The section's own words help a little: "phone days" finds "Keep a phone paired for".
      const score = matchScore(query, name, `${text} ${title}`);
      if (!score) return;
      seen.add(name);
      found.push({ id: `${id}:${index}`, section: id, sectionTitle: title, title: name, text, score: score + (row.matches(".key-row") ? -2 : 0), element: row });
    });
  }
  return found.sort((a, b) => b.score - a.score).slice(0, 40);
}

/** The text with what was typed marked in it. */
export function Marked({ text, query }: { text: string; query: string }) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (!words.length) return <>{text}</>;
  return <>{text.split(new RegExp(`(${words.join("|")})`, "gi")).map((part, index) => (index % 2 ? <mark key={index}>{part}</mark> : part))}</>;
}

/** Shows a row that was chosen: scrolled to the middle and lit up for a moment, its control ready for the keyboard. */
export function showRow(row: HTMLElement): void {
  row.scrollIntoView({ block: "center" });
  row.classList.remove("is-found");
  void row.offsetWidth; // starts the animation again when the same row is chosen twice
  row.classList.add("is-found");
  setTimeout(() => row.classList.remove("is-found"), 2200);
  row.querySelector<HTMLElement>("input:not([type=file]):not(:disabled), select:not(:disabled), button:not(:disabled)")?.focus({ preventScroll: true });
}
