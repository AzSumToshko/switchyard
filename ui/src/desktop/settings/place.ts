// Which section of Settings is shown. It is kept outside the page, so it is remembered while the
// app runs (the page itself is taken out of the document when another one is opened), and so
// another page can ask for a section: openSettings("voice"), or navigate("settings:voice").
import { createStore } from "../../lib/store";
import { app } from "../state";

export interface SettingsPlace {
  /** The id of the section shown, as the list in SettingsPage.tsx names it. One the page does not have shows the first. */
  section: string;
  /** The id of an element inside that section to scroll to once it is shown. The page clears it when it has. */
  target: string | null;
}

export const settingsPlace = createStore<SettingsPlace>({ section: "overview", target: null });

/** Opens Settings at a section, scrolled to the element with the id `target` when one is named and is there. Without a section, where it was left. */
export function openSettings(section?: string, target?: string): void {
  if (section) settingsPlace.set({ section, target: target ?? null });
  app.set({ view: "settings" });
}
