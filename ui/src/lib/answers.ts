// The order the answers to a permission request are shown in, on every page: the one-time yes
// first, the noes next, and a lasting yes ("allow always", "use auto mode") last, so a habitual
// click on the first button never grants more than one use.
const ORDER = ["allow_once", "reject_once", "reject_always", "allow_always"];

export function inAnswerOrder<T extends { kind: string }>(options: readonly T[]): T[] {
  const rank = (kind: string) => {
    const at = ORDER.indexOf(kind);
    return at < 0 ? ORDER.length : at;
  };
  return [...options].sort((a, b) => rank(a.kind) - rank(b.kind));
}
