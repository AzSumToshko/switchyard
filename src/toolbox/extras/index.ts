// The "extras" part of the toolbox: speaking with the user, what this computer is and has, and the
// Office documents the user has open. The events that start schedules (triggers.ts) live here too,
// but are used by src/schedules.ts and are not tools.
import { z } from "zod";
import type { Risk, ToolArea, ToolDef } from "../tooldef";
import { machine } from "./machine";
import { office, officeOpenFacts } from "./office";
import { agentVoice } from "./voice";

const language = (what: string) => z.enum(["en", "bg"]).optional().describe(`${what} English or Bulgarian. Default: told from the text.`);
const path = (what: string) => z.string().optional().describe(what);
/** The risk of a call by its action, for the tools that both look and change. */
const byAction = (observe: string[], outward: string[] = []) => (args: Record<string, unknown>): Risk => (observe.includes(String(args.action)) ? "observe" : outward.includes(String(args.action)) ? "outward" : "act");

// Outlook may fetch mail from the server even to read it, so nothing of it runs while the kill switch is on.
const tools: ToolDef[] = [
  {
    name: "speak", group: "extras", risk: "act", title: "Say something out loud",
    description: "Say something to the user out loud on this computer, in English or Bulgarian, and wait until it is said. For something short they should hear now, when they asked to be told by voice or are away from the screen. One or two plain sentences: no lists, code or paths. " +
      "Uses the voice of Catalina, the voice assistant (the user may have renamed her); without it, the voices of Windows, and the answer says so. For anything that can be read, use notify_user.",
    schema: {
      text: z.string().describe("What to say, at most 1500 characters."),
      voice: z.string().optional().describe('Leave out for Catalina\'s voice. "windows", or a part of a Windows voice\'s name ("Zira"), uses that instead.'),
      language: language("The language of the text."),
    },
    maxSeconds: 420, run: (box, caller, args) => agentVoice(box).speak(caller, args),
  },
  {
    name: "listen", group: "extras", risk: "act", title: "Ask out loud and hear the answer",
    description: "Ask the user a question out loud, record one answer from the microphone and get it as text. Only while Catalina, the voice assistant, is on and not muted; otherwise you are told, and ask_user asks in writing instead. The recording is not kept. Speech recognition mishears names: check anything that matters before acting on it.",
    schema: {
      prompt: z.string().optional().describe("The question, spoken first. Without it the microphone just opens, so say something with speak before."),
      seconds: z.number().optional().describe("How long to wait for the user to start answering, 2 to 60 (default 10). The answer itself may be up to 28 seconds long and ends at a pause."),
      language: language("The language spoken, for the question and the answer."),
    },
    maxSeconds: 480, run: (box, caller, args) => agentVoice(box).listen(caller, args),
  },
  {
    name: "machine_profile", group: "extras", risk: "observe", title: "What this computer is and has",
    description: "What this computer is and has: Windows version and hardware, screens and where they are, developer tools and their versions, ssh hosts, the user's projects, browsers, editors, Office, and the user's own notes about it. Read it before you go looking for a program or guess at a path. Also the resource switchyard://machine.",
    schema: { refresh: z.boolean().optional().describe("Look everything up again (some 10 seconds) instead of answering from the last look, which is at most about a day old.") },
    maxSeconds: 90, run: async (box, _caller, args) => ({ text: await machine(box).text(args.refresh === true) }),
  },
  {
    name: "excel", group: "extras", risk: "act", riskFor: byAction(["list_open", "read_range"]), title: "Excel workbooks that are open",
    description: "Read and change workbooks live in the user's Excel, as they have them open, unsaved changes included. list_open: what is open, with sheets and their used ranges. read_range, write_range, add_sheet, recalc, save. open: open a file of your project in Excel (without a path: a new empty workbook); its macros do not run, its links are not updated, and a file that can hold them is asked about first. A workbook whose formulas reach the web or another program is not opened or recalculated. " +
      "The user sees every change as it happens. Nothing is saved until you save, and nothing is closed (except a workbook refused as it was opened). Excel's undo does not cover what you write, so read a range before you overwrite it.",
    schema: {
      action: z.enum(["list_open", "read_range", "write_range", "add_sheet", "save", "recalc", "open"]),
      workbook: z.string().optional().describe("Name or full path of an open workbook. Default: the one in front."),
      sheet: z.string().optional().describe("Sheet name. Default: the one in front. For add_sheet: the new sheet's name."),
      range: z.string().optional().describe("A1:D20, B:B, or a named range. Default for reading: everything used. For writing, the first cell is enough (default A1)."),
      values: z.array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()]))).optional().describe('For write_range: rows of cells, [["Name","Total"],["Ana",12]]. A text starting with = is a formula (English function names, commas); null empties a cell; dates as 2026-12-24.'),
      formulas: z.boolean().optional().describe("Read the formulas instead of the values."),
      path: path("For open: the file. For save: where to put a workbook that was never saved, inside your project."),
      max_cells: z.number().optional().describe("The most cells to read (default 2000, at most 20000)."),
    },
    facts: (_box, caller, args) => officeOpenFacts("excel", caller, args),
    maxSeconds: 120, run: (box, caller, args) => office(box).excel(caller, args),
  },
  {
    name: "word", group: "extras", risk: "act", riskFor: byAction(["list_open", "read"]), title: "Word documents that are open",
    description: "Read and change documents live in the user's Word, as they have them open. list_open, read, replace (a text by another, keeping its formatting), insert, save, export_pdf. open: open a file of your project in Word (without a path: a new empty document); its macros do not run, and a file that can hold them is asked about first. Each change is one step in Word's undo. Nothing is saved until you save, and nothing is ever closed.",
    schema: {
      action: z.enum(["list_open", "read", "replace", "insert", "save", "open", "export_pdf"]),
      document: z.string().optional().describe("Name or full path of an open document. Default: the one in front."),
      find: z.string().optional().describe("For replace: the text to look for, exactly as written, at most 255 characters."),
      text: z.string().optional().describe("For replace: what to put in its place (empty deletes it). For insert: the text; new lines make paragraphs."),
      first_only: z.boolean().optional().describe("Replace only the first one instead of all."),
      match_case: z.boolean().optional(),
      at: z.enum(["end", "start", "cursor"]).optional().describe("Where to insert (default end). cursor: where the user's cursor is."),
      after: z.string().optional().describe("Insert right after this text instead."),
      style: z.string().optional().describe('Style for the inserted text: "Heading 1", "Title", "List Bullet"… in any language of Word, or a style of the document by its name.'),
      start: z.number().int().optional().describe("Read from this character on."),
      max_chars: z.number().optional().describe("The most characters to read (default 12000)."),
      path: path("For open: the file. For save: where to put a document that was never saved, inside your project."),
      save_to: path("For export_pdf: also save a copy here, inside your project."),
    },
    facts: (_box, caller, args) => officeOpenFacts("word", caller, args),
    maxSeconds: 150, run: (box, caller, args) => office(box).word(caller, args),
  },
  {
    name: "outlook", group: "extras", risk: "outward", reachesOut: true, riskFor: byAction(["list_folders", "search", "read", "calendar_list"], ["send", "calendar_create"]), title: "Mail and calendar in Outlook",
    description: "The user's mail and calendar in Outlook. list_folders, search (newest first; gives each mail an id), read (by id; it stays unread), calendar_list. draft: write a mail and leave it in Drafts for the user, which is the right choice unless they asked you to send. send: send a draft by its id, or a new mail; it goes out in the user's name and cannot be taken back. calendar_create: add an entry; with attendees, invitations go out.",
    schema: {
      action: z.enum(["list_folders", "search", "read", "draft", "send", "calendar_list", "calendar_create"]),
      query: z.string().optional().describe("For search: words in the subject, the text or the sender's name."),
      folder: z.string().optional().describe('For search: "inbox" (default), "sent", "drafts", or a path from list_folders.'),
      from: z.string().optional().describe("For search: a part of the sender's name or address."),
      unread: z.boolean().optional().describe("For search: only unread mail."),
      days: z.number().optional().describe("For search: only the last so many days."),
      max: z.number().optional().describe("The most to list (search: default 20, at most 100; calendar_list: default 50)."),
      id: z.string().optional().describe("For read and send: a mail's id, as search or draft gave it."),
      to: z.string().optional().describe("Addresses, separated by semicolons."),
      cc: z.string().optional(),
      subject: z.string().optional(),
      body: z.string().optional().describe("Plain text."),
      reply_to: z.string().optional().describe("For draft and send: the id of the mail this answers; its text is quoted below yours."),
      reply_all: z.boolean().optional(),
      attachments: z.array(z.string()).optional().describe("Files to attach, by path, from inside your project."),
      show: z.boolean().optional().describe("For draft: also open it on the user's screen."),
      start: z.string().optional().describe("For the calendar: 2026-12-24 or 2026-12-24T15:30, local time. calendar_list: default today. calendar_create: a date alone makes an all-day entry."),
      end: z.string().optional().describe("calendar_list: default a week after start. calendar_create: default an hour after start."),
      location: z.string().optional(),
      attendees: z.array(z.string()).optional().describe("For calendar_create: addresses to invite. They get an invitation at once."),
      max_chars: z.number().optional().describe("For read: the most characters of the mail (default 12000)."),
    },
    facts: (box, caller, args) => office(box).sendFacts(caller, args),
    maxSeconds: 150, run: (box, caller, args) => office(box).outlook(caller, args),
  },
  {
    name: "powerpoint", group: "extras", risk: "act", riskFor: byAction(["list_open", "read"]), title: "PowerPoint presentations that are open",
    description: "Presentations open in the user's PowerPoint. list_open; read: the text, tables and notes of every slide, as they are now; export_pdf: a PDF of it. To open one that is not open yet, use open_for_user.",
    schema: {
      action: z.enum(["list_open", "read", "export_pdf"]),
      presentation: z.string().optional().describe("Name or full path of an open presentation. Default: the one in front."),
      start: z.number().int().optional().describe("Read from this character on."),
      max_chars: z.number().optional().describe("The most characters to read (default 12000)."),
      save_to: path("For export_pdf: also save a copy here, inside your project."),
    },
    maxSeconds: 150, run: (box, caller, args) => office(box).powerpoint(caller, args),
  },
];

export const area: ToolArea = {
  name: "extras",
  tools,
  init(box) {
    // What an agent is saying ends with its task, and with the kill switch.
    box.onTaskEnd((key) => agentVoice(box).stop(key));
    box.onFreeze((frozen) => frozen && agentVoice(box).stop());
    box.onShutdown(() => agentVoice(box).stop());
    machine(box);
  },
  async route(box, { path, method, body }) {
    const profile = machine(box);
    if (path === "profile" && method === "GET") return { profile: await profile.get(), projects: profile.projects(), notes: profile.notes(), text: await profile.text() };
    if (path === "profile/refresh" && method === "POST") return { profile: await profile.refresh(), projects: profile.projects(), notes: profile.notes(), text: await profile.text() };
    if (path === "notes" && method === "GET") return { notes: profile.notes() };
    if (path === "notes" && method === "POST") return { notes: profile.saveNotes(body?.notes) };
    return undefined;
  },
  view: (box) => ({ voice: agentVoice(box).view(), office: office(box).view(), profile: machine(box).view() }),
};
