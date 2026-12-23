// The small picture beside a file's name: Zed's file icons, chosen by Zed's own table of file
// names and endings. Drawn as a mask, so an icon takes the colour of the text around it.
import type { CSSProperties } from "react";
import { FILE_TYPES } from "../../../zed";
import { fileName } from "./api";

function iconFor(name: string): string {
  const { stems, suffixes, icons } = FILE_TYPES;
  const byName = stems[name];
  if (byName && icons[byName]) return icons[byName]!;
  // The longest ending wins: "test.ts" before "ts".
  const parts = name.toLowerCase().split(".");
  for (let from = 1; from < parts.length; from++) {
    const type = suffixes[parts.slice(from).join(".")];
    if (type && icons[type]) return icons[type]!;
  }
  return icons["default"] ?? "file";
}

export function FileIcon({ path, kind = "file", open = false }: { path: string; kind?: "file" | "dir"; open?: boolean }) {
  const icon = kind === "dir" ? (open ? "folder_open" : "folder") : iconFor(fileName(path));
  // The name comes from the table that ships with the app, never from the file itself; it is still kept to plain letters.
  const safe = /^[a-z0-9_]+$/i.test(icon) ? icon : "file";
  return <span className={`file-icon ${kind === "dir" ? "is-folder" : ""}`} aria-hidden="true" style={{ "--icon": `url("file-icons/${safe}.svg")` } as CSSProperties} />;
}
