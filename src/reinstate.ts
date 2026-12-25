// What a manual upgrade puts back. Running a new setup with "uninstall before installing" runs the
// installed version's uninstaller first, and up to 0.19.0 that uninstaller took Switchyard out of
// the agent programs' settings (its hooks and its tools server) as a real uninstall does. The
// setup therefore asks the installed copy what it had set up before anything is removed
// (`coord status --json`, `tools status --json`, app/tools/hooks.nsh) and, once the new version is
// in place, hands those answers to `coord restore` and `tools restore`, which set up again exactly
// what was set up before and nothing else. The answers are read as data: only the known names of
// programs are taken from them.
import { readFileSync } from "node:fs";
import { HOOK_TOOLS, type HookTool } from "./hooksetup";

const TOOL_TARGETS = ["claude", "codex", "cursor", "zed"] as const;
export type ToolTarget = (typeof TOOL_TARGETS)[number];

/** Reads what the installed copy printed. A file that is missing or is not JSON names nothing. */
export function readSnapshot(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, ""));
  } catch {
    return null;
  }
}

const entries = (snapshot: unknown): Record<string, unknown>[] => (Array.isArray(snapshot) ? snapshot.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") : []);

/**
 * The programs whose coordination hooks were there before (`coord status --json`): fully or in an
 * older form. Missing and unreadable files were not set up.
 */
export function hooksToRestore(snapshot: unknown): HookTool[] {
  const had = new Set(entries(snapshot).filter((item) => item.state === "installed" || item.state === "outdated").map((item) => item.tool));
  return HOOK_TOOLS.filter((tool) => had.has(tool));
}

/** The programs Switchyard's tools server was registered with before (`tools status --json`). */
export function toolsToRestore(snapshot: unknown): ToolTarget[] {
  const had = new Set(entries(snapshot).filter((item) => item.installed === true).map((item) => item.id));
  return TOOL_TARGETS.filter((target) => had.has(target));
}
