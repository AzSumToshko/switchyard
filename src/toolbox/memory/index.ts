// The memory bank's tools: finding, reading and writing the notes agents keep for the agents after
// them. The work is done in src/memoryagent.ts; the notes themselves are in src/memory.ts.
import { z } from "zod";
import { MemoryError, NOTE_TYPES, TYPE_HELP } from "../../memory";
import type { MemoryAgent } from "../../memoryagent";
import type { Toolbox } from "../service";
import type { ToolArea, ToolDef } from "../tooldef";

const NOTE_KINDS = NOTE_TYPES.filter((type) => type !== "journal") as [string, ...string[]];
const noteType = () => z.enum(NOTE_KINDS).optional().describe(`${NOTE_KINDS.map((type) => `${type}: ${TYPE_HELP[type as keyof typeof TYPE_HELP]}`).join("; ")}.`);
const noteTags = () => z.array(z.string()).optional().describe('A few lower-case words to group it by, e.g. ["build","windows"]. Reuse tags that exist.');
const noteFiles = () => z.array(z.string()).optional().describe("Files or folders of the project it is about. Agents about to change them are told of the note.");

function bank(box: Toolbox): MemoryAgent {
  if (!box.memory) throw new MemoryError("The memory is not available.");
  return box.memory;
}

const TOOLS: ToolDef[] = [
  {
    name: "memory_search", risk: "observe", group: "memory", title: "Search the long-term memory",
    description: "Search the notes earlier agents and the user keep about this project, and those that hold everywhere: preferences, decisions and their reasons, traps, steps that work, where things are. " +
      "Use it before you work out something that may have come up before, and before you ask the user something they may have answered already. Without a query it lists what there is.",
    schema: {
      query: z.string().optional().describe("A few words, or the question itself. Omit to list the notes."),
      type: z.enum(NOTE_TYPES).optional().describe("Only this type. journal: what agents worked on, by date."),
      tag: z.string().optional().describe("Only notes with this tag."),
      limit: z.number().int().optional().describe("At most this many (default 8; 40 without a query)."),
    },
    run: (box, caller, args) => bank(box).search(caller, args),
  },
  {
    name: "memory_read", risk: "observe", group: "memory", title: "Read notes from the memory",
    description: "Open one or more notes in full, by the ids shown in double brackets. Says how old each is, which of its files changed since it was written, and which notes link to it.",
    schema: { ids: z.array(z.string()).describe('Note ids, e.g. ["release-steps"]. Up to 10.') },
    run: (box, caller, args) => bank(box).read(caller, args),
  },
  {
    name: "memory_save", risk: "act", group: "memory", title: "Save a note to the memory",
    description: "Write a new note for the agents after you. Save what they would want to know and could not easily see in the code or git: what the user prefers or decided and why, a trap and the way around it, steps that work, where something is. " +
      "One idea per note, understandable without your conversation, with dates written out. Link related notes in the text with [[note-id]]. If a note about the same thing exists you are shown it instead: extend that one with memory_edit. Never put passwords, keys or tokens in a note.",
    schema: {
      title: z.string().describe('What it is about, as specific as a headline: "Releases are published by hand after the tag", not "Release notes".'),
      body: z.string().describe("Markdown. The fact first; for a decision or preference also why, and when it applies."),
      type: noteType(),
      summary: z.string().optional().describe("One sentence that says what the note says; lists and briefs show it. Default: the first sentence of the body."),
      tags: noteTags(), files: noteFiles(),
      scope: z.enum(["project", "global"]).optional().describe("project (default): for this project only. global: every project's agents see it, so only for what holds everywhere (how the user likes to work, this computer), never anything about one project or client."),
      force: z.boolean().optional().describe("Save it although a similar note exists."),
    },
    run: (box, caller, args) => bank(box).save(caller, args),
  },
  {
    name: "memory_edit", risk: "act", group: "memory", title: "Correct or extend a note",
    description: "Change a note in the memory: append to it, replace a passage, or change its title, summary, type, tags or files. Use it when a note proves wrong or incomplete, or to link notes together. Mark what is no longer true as outdated. The version before is kept, and notes the user pinned are theirs to change.",
    schema: {
      id: z.string().describe("The note's id."),
      append: z.string().optional().describe("Markdown to add at the end."),
      find: z.string().optional().describe("Text in the note to replace, exactly as it stands there and only once in it."),
      replace_with: z.string().optional().describe("What to put in its place. Leave out to delete the text."),
      body: z.string().optional().describe("The whole new text, instead of append or find."),
      title: z.string().optional(), summary: z.string().optional().describe("One sentence that says what the note says."),
      type: noteType(), tags: noteTags(), files: noteFiles(),
      outdated: z.boolean().optional().describe("true: no longer holds, kept only because it explains something. false: holds again."),
    },
    run: (box, caller, args) => bank(box).edit(caller, args),
  },
  {
    name: "memory_forget", risk: "act", group: "memory", title: "Remove a note",
    description: "Take a note out of the memory because it is wrong, a duplicate, or of no use any more. The user can bring it back from the trash. For something that was true once and explains what came after, mark it outdated with memory_edit instead.",
    schema: { id: z.string().describe("The note's id."), reason: z.string().optional().describe("Why, in a few words.") },
    run: (box, caller, args) => bank(box).forget(caller, args),
  },
];

export const area: ToolArea = { name: "memory", tools: TOOLS };
