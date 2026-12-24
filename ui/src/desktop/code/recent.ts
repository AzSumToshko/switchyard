// What was used last in the editor on this device: the commands run from the palette and the
// files opened. The palette and the file finder show them first when nothing is typed yet.
import { bump } from "../../lib/recent";
import { saved } from "../../lib/storage";
import { pathKey } from "./api";

const COMMANDS = "code.recent.commands";
const FILES = "code.recent.files";
const strings = (key: string): string[] => { const list = saved.get<unknown>(key, []); return Array.isArray(list) ? list.filter((value): value is string => typeof value === "string") : []; };

export const recentCommands = (): string[] => strings(COMMANDS);
export const noteCommand = (id: string): void => saved.set(COMMANDS, bump(recentCommands(), id, 8));

export const recentFiles = (): string[] => strings(FILES);
export const noteFile = (path: string): void => saved.set(FILES, bump(recentFiles(), path, 30, (a, b) => pathKey(a) === pathKey(b)));
/** A file that could not be opened any more is not offered again. */
export const forgetFile = (path: string): void => saved.set(FILES, recentFiles().filter((other) => pathKey(other) !== pathKey(path)));
