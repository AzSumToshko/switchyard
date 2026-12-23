// Fuzzy matching of file paths: which files a few typed letters most likely mean, and where the
// letters matched.
//
// This is a port of the matcher in Zed's `fuzzy` crate (crates/fuzzy/src/matcher.rs and paths.rs,
// Zed v1.33.0), so the file finder ranks files the way Zed's does.
// SPDX-License-Identifier: GPL-3.0-or-later  (ui/zed/NOTICE.md)

const BASE_DISTANCE_PENALTY = 0.6;
const ADDITIONAL_DISTANCE_PENALTY = 0.05;
const MIN_DISTANCE_PENALTY = 0.2;

const isDigit = (char: string) => char >= "0" && char <= "9";
const isLower = (char: string) => char !== char.toUpperCase() && char === char.toLowerCase();
const isUpper = (char: string) => char !== char.toLowerCase() && char === char.toUpperCase();

export interface FuzzyMatch<T> {
  item: T;
  score: number;
  /** Indexes into the matched text (prefix + path) of the letters that matched, in order. */
  positions: number[];
}

/**
 * Scores candidates against one query. Made once per query and used for every candidate, as the
 * tables it fills are reused.
 */
export class Matcher {
  private readonly query: string[];
  private readonly lowercaseQuery: string[];
  /** A query with a capital letter in it is matched with regard to case, as in Zed. */
  private readonly smartCase: boolean;
  private lastPositions: number[];
  private matchPositions: number[];
  private scoreMatrix: Float64Array = new Float64Array(0);
  private bestPositionMatrix: Int32Array = new Int32Array(0);

  constructor(query: string, private readonly penalizeLength = true) {
    this.query = [...query];
    this.lowercaseQuery = this.query.map((char) => char.toLowerCase());
    this.smartCase = this.query.some((char) => isUpper(char));
    this.lastPositions = new Array(this.query.length).fill(0);
    this.matchPositions = new Array(this.query.length).fill(0);
  }

  /** The score of `path` (0 when it does not match) and where the query's letters fell. `prefix` is matched as if it came before the path. */
  match(path: string, prefix = ""): { score: number; positions: number[] } | undefined {
    if (!this.query.length) return { score: 1, positions: [] };
    const chars = [...path];
    const lower = chars.map((char) => char.toLowerCase());
    const prefixChars = [...prefix];
    const lowerPrefix = prefixChars.map((char) => char.toLowerCase());
    if (!this.findLastPositions(lowerPrefix, lower)) return undefined;
    const size = this.query.length * (prefixChars.length + chars.length);
    if (this.scoreMatrix.length < size) {
      this.scoreMatrix = new Float64Array(size);
      this.bestPositionMatrix = new Int32Array(size);
    }
    // -1 stands for "not worked out yet".
    this.scoreMatrix.fill(-1, 0, size);
    this.bestPositionMatrix.fill(0, 0, size);
    const score = this.recursiveScoreMatch(chars, lower, prefixChars, lowerPrefix, 0, 0) * this.query.length;
    if (score <= 0) return undefined;
    const pathLength = prefixChars.length + chars.length;
    let start = 0;
    for (let i = 0; i < this.query.length; i++) {
      const at = this.bestPositionMatrix[i * pathLength + start]!;
      this.matchPositions[i] = at;
      start = at + 1;
    }
    return { score, positions: this.matchPositions.slice() };
  }

  /** The last place each letter of the query can still match; a letter that occurs nowhere means no match. */
  private findLastPositions(lowerPrefix: string[], lowerCandidate: string[]): boolean {
    let candidateEnd = lowerCandidate.length;
    let prefixEnd = lowerPrefix.length;
    for (let i = this.lowercaseQuery.length - 1; i >= 0; i--) {
      const char = this.lowercaseQuery[i]!;
      let found = -1;
      for (let j = candidateEnd - 1; j >= 0; j--) if (lowerCandidate[j] === char) { found = j; break; }
      if (found >= 0) {
        candidateEnd = found;
        this.lastPositions[i] = found + lowerPrefix.length;
        continue;
      }
      // Once a letter is only found in the prefix, the letters before it must be too.
      candidateEnd = 0;
      for (let j = prefixEnd - 1; j >= 0; j--) if (lowerPrefix[j] === char) { found = j; break; }
      if (found < 0) return false;
      prefixEnd = found;
      this.lastPositions[i] = found;
    }
    return true;
  }

  private recursiveScoreMatch(path: string[], pathLower: string[], prefix: string[], lowerPrefix: string[], queryIndex: number, pathIndex: number): number {
    if (queryIndex === this.query.length) return 1;
    const pathLength = prefix.length + path.length;
    const limit = Math.min(this.lastPositions[queryIndex]!, Math.max(pathLength - 1, 0));
    if (pathIndex > limit) return 0;
    const memo = this.scoreMatrix[queryIndex * pathLength + pathIndex]!;
    if (memo >= 0) return memo;

    let score = 0;
    let bestPosition = 0;
    const queryChar = this.lowercaseQuery[queryIndex]!;
    let lastSlash = 0;
    for (let j = pathIndex; j <= limit; j++) {
      const pathChar = j < prefix.length ? lowerPrefix[j]! : pathLower[j - prefix.length];
      if (pathChar === undefined) continue;
      const isSeparator = pathChar === "/";
      if (queryIndex === 0 && isSeparator) lastSlash = j;
      if (queryChar !== pathChar && !(isSeparator && queryChar === "_")) continue;
      const current = j < prefix.length ? prefix[j]! : path[j - prefix.length]!;
      let charScore = 1;
      if (j > pathIndex) {
        const last = j - 1 < prefix.length ? prefix[j - 1]! : path[j - 1 - prefix.length]!;
        if (last === "/") charScore = 0.9;
        else if (last === "-" || last === "_" || last === " " || isDigit(last) || (isLower(last) && isUpper(current))) charScore = 0.8;
        else if (last === ".") charScore = 0.7;
        else if (queryIndex === 0) charScore = BASE_DISTANCE_PENALTY;
        else charScore = Math.max(MIN_DISTANCE_PENALTY, BASE_DISTANCE_PENALTY - (j - pathIndex - 1) * ADDITIONAL_DISTANCE_PENALTY);
      }
      // A letter whose case differs counts for almost nothing, so exact matches come first.
      if ((this.smartCase || current === "/") && this.query[queryIndex] !== current) charScore *= 0.001;
      let multiplier = charScore;
      // A match deep inside a long path counts for less than one in a short file name.
      if (this.penalizeLength && queryIndex === 0) multiplier /= pathLength - lastSlash;
      const next = this.recursiveScoreMatch(path, pathLower, prefix, lowerPrefix, queryIndex + 1, j + 1) * multiplier;
      if (next > score) {
        score = next;
        bestPosition = j;
        if (next === 1) break;
      }
    }
    if (bestPosition !== 0) this.bestPositionMatrix[queryIndex * pathLength + pathIndex] = bestPosition;
    this.scoreMatrix[queryIndex * pathLength + pathIndex] = score;
    return score;
  }
}

/**
 * The best `limit` matches of `query` among `candidates`, best first; ties go to the shorter
 * path, then by name. `text` gives the path to match for each candidate (with "/" between folders).
 */
export function matchPaths<T>(candidates: Iterable<T>, query: string, text: (item: T) => string, limit: number, prefix = ""): FuzzyMatch<T>[] {
  // Spaces separate nothing in a path query: "foo bar" finds "foobar" and "foo/bar" alike, as in Zed.
  const cleaned = query.replace(/\s+/g, "").replace(/\\/g, "/");
  const matcher = new Matcher(cleaned);
  const results: FuzzyMatch<T>[] = [];
  for (const item of candidates) {
    const found = matcher.match(text(item), prefix);
    if (found) results.push({ item, ...found });
  }
  results.sort((a, b) => b.score - a.score || text(a.item).length - text(b.item).length || (text(a.item) < text(b.item) ? -1 : 1));
  return results.slice(0, limit);
}
