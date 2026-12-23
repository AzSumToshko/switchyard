// The system tools answer in short lines and aligned columns; these make them.
export const bytes = (value: number | null | undefined): string => {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "?";
  const number = Number(value);
  if (number < 1024) return `${number} B`;
  if (number < 1_048_576) return `${(number / 1024).toFixed(1)} KB`;
  if (number < 1_073_741_824) return `${(number / 1_048_576).toFixed(1)} MB`;
  if (number < 1_099_511_627_776) return `${(number / 1_073_741_824).toFixed(1)} GB`;
  return `${(number / 1_099_511_627_776).toFixed(2)} TB`;
};

/** "3h 12m": how long, in the two largest units. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export const ago = (at: number | null | undefined, now = Date.now()): string => (at ? `${duration(now - at)} ago` : "");

/** "2026-12-23 14:05" in the computer's own time. */
export function stamp(at: number | null | undefined): string {
  if (!at) return "";
  const date = new Date(at);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** One line, no longer than `max`. */
export const cut = (text: string | null | undefined, max: number): string => {
  const line = String(text ?? "").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** Columns as wide as what is in them, two spaces apart; the last one is not padded. Columns nothing is in are left out. */
export function table(head: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const text = rows.map((row) => head.map((_, index) => String(row[index] ?? "")));
  const keep = head.map((_, index) => index).filter((index) => text.some((row) => row[index]));
  const all = [head, ...text].map((row) => keep.map((index) => row[index]!));
  const widths = keep.map((_, index) => Math.max(...all.map((row) => row[index]!.length)));
  return all.map((row) => row.map((cell, index) => (index === row.length - 1 ? cell : cell.padEnd(widths[index]!))).join("  ").trimEnd()).join("\n");
}

/** Keeps the first `max` and says how many were left out. */
export function limited<T>(rows: T[], max: number): { rows: T[]; more: string } {
  return rows.length > max ? { rows: rows.slice(0, max), more: `\n… and ${rows.length - max} more; narrow it down or raise limit.` } : { rows, more: "" };
}

export const clamp = (value: number | undefined, fallback: number, min: number, max: number): number => Math.min(Math.max(Number.isFinite(value) ? Number(value) : fallback, min), max);

/** "2 processes", "1 process". */
export const count = (number: number, one: string, many = `${one}s`): string => `${number} ${number === 1 ? one : many}`;
