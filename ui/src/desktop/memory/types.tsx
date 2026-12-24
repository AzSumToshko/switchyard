// How each type of note looks: a shape and a colour, the same in the universe, the filters and the
// list. The colour alone is never what tells them apart; the shape, or the type's name beside it, is.
import type { NoteType } from "../../lib/types";

export const TYPES: { id: NoteType; label: string; plural: string; help: string }[] = [
  { id: "preference", label: "Preference", plural: "Preferences", help: "How you want things done" },
  { id: "decision", label: "Decision", plural: "Decisions", help: "What was settled, and why" },
  { id: "gotcha", label: "Trap", plural: "Traps", help: "A trap, and the way around it" },
  { id: "howto", label: "How-to", plural: "How-tos", help: "Steps or commands that work" },
  { id: "knowledge", label: "Knowledge", plural: "Knowledge", help: "How something works that the code does not show" },
  { id: "reference", label: "Reference", plural: "References", help: "Where to find something" },
  { id: "journal", label: "Journal", plural: "Journals", help: "What agents worked on, written by Switchyard" },
];
export const typeLabel = (type: string): string => TYPES.find((one) => one.id === type)?.label ?? type;

/** The same colours as in styles/memory.css on a dark ground, for the graphics card: space is dark in every theme. */
export const STAR_COLOURS: Record<NoteType, string> = { preference: "#338ced", decision: "#e76624", gotcha: "#00a888", howto: "#d28e05", knowledge: "#e24d8b", reference: "#9887ef", journal: "#8f98b0" };

const polygon = (sides: number, turn: number, stretch = 1): [number, number][] => Array.from({ length: sides }, (_, i) => {
  const angle = turn + (i * 2 * Math.PI) / sides;
  return [Math.cos(angle) * stretch, Math.sin(angle) * stretch];
});
const UP = -Math.PI / 2;
/** The corners of each type's shape around 0,0, sized to look equally large. A circle has none. */
export const CORNERS: Record<NoteType, [number, number][] | null> = {
  preference: null,
  decision: polygon(4, UP, 1.2),
  gotcha: polygon(3, UP, 1.32),
  howto: polygon(4, UP + Math.PI / 4, 1.2),
  knowledge: polygon(6, UP, 1.08),
  reference: polygon(5, UP, 1.12),
  journal: [[-1.05, -0.7], [1.05, -0.7], [1.05, 0.7], [-1.05, 0.7]],
};

export function TypeMark({ type, size = 12 }: { type: NoteType; size?: number }) {
  const corners = CORNERS[type];
  return (
    <svg className={`mem-mark is-${type}`} width={size} height={size} viewBox="-1.4 -1.4 2.8 2.8" aria-hidden="true">
      {corners ? <polygon points={corners.map((point) => point.join(",")).join(" ")} strokeLinejoin="round" /> : <circle r={1.05} />}
    </svg>
  );
}
