// Line diff of two texts, for showing what an agent changed in a file.
export interface DiffRow { type: " " | "+" | "-"; text: string; oldNo?: number; newNo?: number }

export const DIFF_CONTEXT = 3;
const DIFF_MAX_LINES = 1600;

/**
 * A list of rows, one per line. Common leading and trailing lines are skipped first, which keeps
 * the comparison small for typical edits.
 */
export function lineDiff(oldText: string | null | undefined, newText: string | null | undefined): DiffRow[] {
  const a = oldText ? oldText.replace(/\r\n/g, "\n").split("\n") : [];
  const b = newText ? newText.replace(/\r\n/g, "\n").split("\n") : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const rows: DiffRow[] = [];
  for (let i = 0; i < start; i++) rows.push({ type: " ", text: a[i]!, oldNo: i + 1, newNo: i + 1 });

  const n = endA - start, m = endB - start;
  if (n > DIFF_MAX_LINES || m > DIFF_MAX_LINES) {
    // Too large to align line by line: show the middle as removed then added.
    for (let i = start; i < endA; i++) rows.push({ type: "-", text: a[i]!, oldNo: i + 1 });
    for (let j = start; j < endB; j++) rows.push({ type: "+", text: b[j]!, newNo: j + 1 });
  } else {
    // Longest common subsequence over the differing middle.
    const width = m + 1;
    const table = new Uint16Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = a[start + i] === b[start + j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a[start + i] === b[start + j]) { rows.push({ type: " ", text: a[start + i]!, oldNo: start + i + 1, newNo: start + j + 1 }); i++; j++; }
      else if (j < m && (i === n || table[i * width + j + 1]! >= table[(i + 1) * width + j]!)) { rows.push({ type: "+", text: b[start + j]!, newNo: start + j + 1 }); j++; }
      else { rows.push({ type: "-", text: a[start + i]!, oldNo: start + i + 1 }); i++; }
    }
  }
  for (let k = 0; endA + k < a.length; k++) rows.push({ type: " ", text: a[endA + k]!, oldNo: endA + k + 1, newNo: endB + k + 1 });
  return rows;
}

/** Which rows to show: the changed ones and a few around each, so a long file reads as its edits. */
export function diffWindow(rows: DiffRow[], context = DIFF_CONTEXT): ({ row: DiffRow } | { skipped: number })[] {
  const keep = new Uint8Array(rows.length);
  rows.forEach((row, index) => {
    if (row.type === " ") return;
    for (let k = Math.max(0, index - context); k <= Math.min(rows.length - 1, index + context); k++) keep[k] = 1;
  });
  const out: ({ row: DiffRow } | { skipped: number })[] = [];
  let skipped = 0;
  rows.forEach((row, index) => {
    if (!keep[index]) return void skipped++;
    if (skipped) out.push({ skipped });
    skipped = 0;
    out.push({ row });
  });
  if (skipped) out.push({ skipped });
  return out;
}
