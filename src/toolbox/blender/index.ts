// The "blender" part of the toolbox: 3D work the way a person does it, in a Blender of the
// agent's own. Each tool is one kind of work (objects, meshes, materials, skeletons…); the work
// itself is done inside Blender (src/blender/py). See docs/blender.md.
//
// What is different from an agent's shell:
// - Files are read from and written to the agent's own project only (and its folder of the toolbox).
// - blender_run runs any Python, and Python can do whatever a shell can: it follows what the user
//   set for the agent's shell and asks first. The other tools take data, never code: the formulas
//   that choose parts of a mesh are read by a parser that knows arithmetic and comparisons only.
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { BlenderService, sceneFolder, type Answer, type JobView, type Owner } from "../../blender/service";
import { callerDir, outputPath, projectPath, slug, ToolError, type Caller, type ToolImage, type ToolResult } from "../outputs";
import type { Toolbox } from "../service";
import { bytes, clamp, count, duration } from "../system/format";
import type { ToolArea, ToolDef } from "../tooldef";
import { copyFileSync, existsSync } from "../../files";

const service = (box: Toolbox): BlenderService => box.service("blender", () => new BlenderService((message) => box.hooks.log(message)));
const ownerOf = (caller: Caller): Owner => ({ key: caller.key, label: caller.label, taskId: caller.taskId, dir: callerDir(caller) });

/** What Blender answered, as the agent reads it. */
function told(answer: Answer): ToolResult {
  const lines = [answer.text.trim()];
  if (answer.changed?.length) lines.push(answer.changed.join("\n"));
  if (answer.said?.length) lines.push(`Blender said: ${answer.said.join(" | ")}`);
  if (Number(answer.took) > 5) lines.push(`(${Number(answer.took).toFixed(0)} s)`);
  return { text: lines.filter(Boolean).join("\n"), isError: !answer.ok };
}

const seconds = (args: { timeout_seconds?: number }, fallback: number) => clamp(args.timeout_seconds, fallback, 1, 3000) * 1000;

/** Sends one request on and gives its answer. */
async function ask(box: Toolbox, caller: Caller, op: string, args: Record<string, unknown>, limitMs = 180_000, label?: string): Promise<ToolResult> {
  return told(await service(box).call(ownerOf(caller), op, args, { limitMs, label, signal: caller.signal }));
}

/** A picture's name in the scene, or its file: a path has to be in the agent's project. */
const pictureArg = (caller: Caller, given: string): string => (isAbsolute(given) || /[\\/]/.test(given) || existsSync(join(caller.cwd ?? ".", given)) ? projectPath(caller, given) : given);
const folderArg = (caller: Caller, given: string | undefined, fallback: string): string => (given ? projectPath(caller, given) : join(sceneFolder(ownerOf(caller)), fallback));

function inline(path: string | undefined): string | undefined {
  try {
    return path && statSync(path).size < 1_500_000 ? readFileSync(path).toString("base64") : undefined;
  } catch {
    return undefined;
  }
}

/** Adds a picture to the task's report; never in the way of the answer. */
function report(box: Toolbox, caller: { taskId?: string }, path: string, caption: string): string | undefined {
  if (!caller.taskId) return undefined;
  try {
    box.hub.attachImage(caller.taskId, path, caption, "page", [dirname(path)]);
    return "Added to your task's report.";
  } catch (err) {
    return `Not added to the task's report: ${(err as Error).message}`;
  }
}

/** The pictures an answer names, small ones for the agent and full ones as files. */
function shown(box: Toolbox, caller: Caller, answer: Answer, args: { save_to?: string; caption?: string }): ToolResult {
  const result = told(answer);
  if (!answer.ok || !answer.images?.length) return result;
  const images: ToolImage[] = [];
  const lines = [result.text];
  for (const image of answer.images) {
    images.push({ path: image.path, mime: "image/jpeg", data: inline(image.small ?? image.path), caption: args.caption ?? image.caption });
    lines.push(`Picture: ${image.path}`);
    if (args.save_to) {
      const target = projectPath(caller, args.save_to);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(image.path, target);
      lines.push(`Copy: ${target}`);
    }
    if (args.caption) lines.push(report(box, caller, image.path, args.caption) ?? "");
  }
  return { ...result, text: lines.filter(Boolean).join("\n"), images };
}

/** Where a picture goes that a tool is about to make. */
function pictureAt(caller: Caller, name: string): { folder: string; file: string } {
  const path = outputPath(caller, "blender", slug(name), "png");
  return { folder: dirname(path), file: basename(path, ".png") };
}

function jobLine(job: JobView): string {
  const whole = job.total > 1 ? `${job.done} of ${job.total}` : job.state === "rendering" ? `${Math.round(job.part * 100)}%` : "";
  const time = job.endedAt && job.startedAt ? `in ${duration(job.endedAt - job.startedAt)}` : job.startedAt ? `for ${duration(Date.now() - job.startedAt)}` : "";
  // How long is left, from the pictures made so far, or from what Blender says of the one it makes.
  const each = job.done && job.startedAt ? (Date.now() - job.startedAt) / job.done : 0;
  const left = job.state !== "rendering" ? "" : job.total > 1 && each ? `, about ${duration(each * (job.total - job.done))} left` : job.left ? `, about ${duration(job.left * 1000)} left` : "";
  return `${job.id} ${job.name}: ${job.state}${whole ? ` ${whole}` : ""}${time ? ` ${time}` : ""}${left} (${job.what}${job.device ? `, ${job.device}` : ""})`;
}

function jobResult(job: JobView, withPictures: boolean): ToolResult {
  const lines = [jobLine(job)];
  if (job.error) lines.push(job.error);
  if (job.video) lines.push(`Video: ${job.video} (${existsSync(job.video) ? bytes(statSync(job.video).size) : "gone"})`);
  if (job.files.length > 6) lines.push(`Pictures: ${dirname(job.files[0]!)} (${job.files.length})`);
  else for (const file of job.files) lines.push(`Picture: ${file}`);
  if (!job.endedAt) lines.push(`blender_render with action "wait" and id "${job.id}" waits for it; you can go on working in the scene.`);
  // Of an animation three moments are enough to judge it by.
  const show = job.files.length > 4 ? [job.files[0]!, job.files[Math.floor(job.files.length / 2)]!, job.files.at(-1)!] : job.files;
  const images = withPictures && job.endedAt ? show.map((path) => ({ path, mime: "image/png", data: inline(path), caption: basename(path) })) : [];
  return { text: lines.join("\n"), images: images.filter((image) => image.data), isError: job.state === "failed" };
}

const vec = (text: string) => z.array(z.number()).optional().describe(text);
const text = (about: string) => z.string().optional().describe(about);
const number = (about: string) => z.number().optional().describe(about);
const flag = (about: string) => z.boolean().optional().describe(about);
const names = (about: string) => z.union([z.string(), z.array(z.string())]).optional().describe(about);
const settings = (about: string) => z.record(z.string(), z.any()).optional().describe(about);
const steps = () => z.array(z.record(z.string(), z.any())).optional().describe("Several actions in one call, in order, each with the arguments of a single one. If one fails, all are taken back.");
const WHO = 'An object\'s name, a list, a pattern ("Leg*") or "collection:Name".';
const WHERE = 'Which part of the mesh, as a formula that is true for it: "z > 1 and nz > 0.7". Names: x y z (inside the object), wx wy wz (in the world), nx ny nz (normal), r (distance from the Z axis), a (angle around it), index; faces: area, sides, material; edges: angle, length, boundary, seam, sharp; verts: boundary, group("name"). Without it: all.';

const LOOKS: ToolDef[] = [
  {
    name: "blender", risk: "observe", group: "blender", title: "Look into Blender",
    description: "What is there and what is possible, without changing anything. status: installed versions, your Blender, its file, renders. scene: every object with its size, material, modifiers. " +
      "object: all about one (mesh, UV maps, modifiers, bones, keys). materials: all, or one with its nodes (also a node group or world by name). " +
      'api: searches this very Blender for operators, settings and nodes ("bevel", "mesh.bevel", "ShaderNodeTexBrick", "ClothSettings"): use it instead of guessing a name. log: what Blender printed. ' +
      "Start with blender_file (new or open). Metres, Z is up, the front of things looks to -Y.",
    schema: {
      action: z.enum(["status", "scene", "object", "materials", "api", "log"]),
      name: names("object: which. scene: only names holding this. materials: one material."),
      query: text("api: what to look for, one or two words, or an exact name for all its settings."),
      limit: number("How many lines at most."),
    },
    maxSeconds: 200, run: async (box, caller, args) => {
      const blender = service(box);
      if (args.action === "status") {
        const installed = blender.installs();
        const mine = blender.get(caller.key);
        const jobs = blender.jobsOf(caller.key);
        return {
          text: [
            installed.length ? `Installed: ${installed.map((one) => `Blender ${one.version || "?"} (${one.path})`).join(", ")}` : "Blender is not installed. software_change can install it: winget id BlenderFoundation.Blender.",
            blender.running(caller.key) && mine ? `Yours: ${mine.state}${mine.doing ? ` (${mine.doing})` : ""}, ${mine.window ? "with a window" : "without a window"}, ${count(mine.objects, "object")}, file ${mine.file || "not saved yet"}${mine.unsaved ? ", unsaved changes" : ""}` : "Yours is not open; the first call that needs it starts it.",
            ...jobs.map(jobLine),
          ].join("\n"),
        };
      }
      if (args.action === "log") return { text: blender.logOf(caller.key).slice(-clamp(args.limit, 60, 1, 400)).join("\n") || "Blender printed nothing worth keeping." };
      return ask(box, caller, args.action, args);
    },
  },
  {
    name: "blender_look", risk: "observe", group: "blender", title: "Look at the scene",
    description: "Pictures of the scene from any side, in under a second: look after every few steps, as a person turns the view. Several views come as one sheet. " +
      "style: solid (default), edges (with the mesh's edges), wire, xray, parts (each object its own colour), material (materials in neutral light), render (a quick real render with your lights), normals (blue outside, red inside out), uv (a checker shows stretching), weights (of a bone's group), bones. " +
      "reference puts a photograph beside the view, to compare. uv_map draws an object's UV map.",
    schema: {
      views: names('persp (default), front, back, left, right, top, bottom, iso, camera, "camera:Name", or an angle "40,25" (degrees around from the front, degrees up). Up to nine.'),
      style: z.enum(["solid", "edges", "wire", "xray", "parts", "material", "render", "normals", "uv", "texture", "weights", "bones", "colours"]).optional(),
      focus: names(`What to fill the picture with. ${WHO} Default: everything.`),
      only: flag("Hide everything but focus."),
      hide: names("Objects to leave out."),
      zoom: number("Closer than the fit: 2 is twice as large."),
      frames: z.array(z.number().int()).optional().describe("The same views at these frames, for animation and cloth."),
      labels: flag("Write the objects' names on them."),
      boxes: flag("Also say in words where each object is in the picture."),
      group: text("weights: the vertex group (bone)."),
      engine: z.enum(["eevee", "cycles"]).optional().describe("render: with which (default: the scene's)."),
      samples: number("render: more is cleaner and slower."),
      reference: text("Path of a picture to put on the left."),
      uv_map: names("Draw the UV map of these objects instead."),
      width: number("Of the whole picture in pixels (default 1200, sheets 1500)."),
      save_to: text("Also save the picture here, in your project."),
      caption: text("Adds the picture to your task's report under these words."),
    },
    maxSeconds: 400, run: async (box, caller, args) => {
      const at = pictureAt(caller, args.uv_map ? "uv" : [args.style ?? "solid", args.views ?? "persp"].flat().join(" "));
      const given: Record<string, unknown> = { ...args, ...at };
      if (args.reference) given.reference = projectPath(caller, args.reference);
      const op = args.uv_map ? "uv_layout" : args.reference ? "compare" : "look";
      if (args.uv_map) given.name = args.uv_map;
      return shown(box, caller, await service(box).call(ownerOf(caller), op, given, { limitMs: 360_000, label: "looking", signal: caller.signal }), args);
    },
  },
  {
    name: "blender_check", risk: "observe", group: "blender", title: "Check the model",
    description: "Finds what is wrong before somebody else does: holes, faces looking inwards, loose and double points, faces without area, missing materials or UV maps, overlapping or stretched UVs, scale not applied, points no bone moves, missing pictures, no camera or light. Ends with a count of what the scene has (meshes, UVs, materials, skeletons, cloth, particles, animation).",
    schema: { focus: names(`Only these. ${WHO}`), notes: flag("Also what is only worth knowing (default true).") },
    maxSeconds: 200, run: (box, caller, args) => ask(box, caller, "check", args),
  },
];

const WORK: ToolDef[] = [
  {
    name: "blender_file", risk: "act", group: "blender", title: "Files, undo and windows",
    description: "start (Blender starts by itself; window: true opens it on the user's screen so they can watch and join in), new (an empty scene), open, save, undo, redo, import (glb fbx obj stl ply usd svg bvh, or parts of a .blend), export (the ending decides), " +
      "pack (all pictures into the .blend; with folder: out into files), purge (drop unused data), stop (interrupts what runs), close. Every call that changes something is one undo step; one that fails takes back what it had done. After a crash your scene is still there.",
    schema: {
      action: z.enum(["start", "new", "open", "save", "undo", "redo", "import", "export", "pack", "purge", "stop", "close"]),
      path: text("The file, in your project. save: once given, later saves need none."),
      window: flag("start: with a window on the user's screen."),
      version: text('start: which Blender, e.g. "4.2" (default: the newest).'),
      copy: flag("save: write a copy and stay with the present file."),
      pack: flag("save: put all pictures into the file, so it can be passed on alone. Without it they are named relative to the file."),
      compress: flag("save: a smaller file, slower to write."),
      steps: number("undo, redo: how many."),
      names: names("export: only these objects. import from a .blend: only these."),
      what: text("import from a .blend: objects (default), collections, materials, node_groups, actions."),
      link: flag("import from a .blend: linked instead of copied."),
      collection: text("import: into this collection."),
      folder: text("pack: write the pictures here instead."),
      discard: flag("new, open, close: go on although the scene has unsaved changes."),
      fps: number("new: frames per second."),
    },
    maxSeconds: 400, run: async (box, caller, args) => {
      const blender = service(box);
      const owner = ownerOf(caller);
      const now = blender.get(caller.key);
      if (["new", "open", "close"].includes(args.action) && now?.unsaved && now.objects > 0 && !args.discard && blender.running(caller.key)) {
        throw new ToolError(`The scene${now.file ? ` ${now.file}` : ""} has unsaved changes. Save it first, or say discard: true.`);
      }
      const path = args.path ? projectPath(caller, args.path) : undefined;
      const need = () => path ?? (() => { throw new ToolError("Say which file: path."); })();
      switch (args.action) {
        case "start": {
          const session = await blender.open(owner, { window: args.window, version: args.version });
          return { text: `Blender ${session.version} is open ${session.window ? "in a window on the user's screen" : "without a window"}.` };
        }
        case "stop":
          return { text: blender.cancel(caller.key) ? "Told it to stop; what it did in that call is taken back." : "Nothing is running." };
        case "close":
          return { text: (await blender.close(caller.key, true)) ? "Closed." : "It was not open." };
        case "new":
          return ask(box, caller, "file_new", args);
        case "open":
          return ask(box, caller, "file_open", { path: need() });
        case "save":
          return ask(box, caller, "file_save", { ...args, path: path ?? now?.file ?? undefined });
        case "undo":
        case "redo":
          return ask(box, caller, "undo", { steps: args.steps, redo: args.action === "redo" });
        case "import":
          return ask(box, caller, "import", { ...args, path: need(), names: typeof args.names === "string" ? [args.names] : args.names }, 360_000);
        case "export":
          return ask(box, caller, "export", { ...args, path: need() }, 360_000);
        case "pack":
          return ask(box, caller, "pack", { folder: args.folder ? projectPath(caller, args.folder) : undefined });
        default:
          return ask(box, caller, "purge", {});
      }
    },
  },
  {
    name: "blender_run", risk: "act", shellLike: true, asksFirst: true, group: "blender", title: "Run Python in Blender",
    description: "Runs Python inside your Blender, for whatever the other tools do not cover and for shapes made by calculation. bpy, bmesh, math, np, Vector, Matrix, random and sy are there; variables stay for the next call; the value of the last line and all prints come back, with what changed in the scene. An error names your line and takes the whole call back.\n" +
      "sy has the building blocks: sy.mesh(name, verts, faces, smooth=, uv=), sy.lathe(name, [(r, z)…]), sy.tube(name, points, radius), sy.rope(name, points, radius, strands=3), sy.plate(name, outline, depth, holes), sy.box(name, size, bevel), sy.sheet(name, w, h, columns, rows, plane), sy.smooth_line(points, count), " +
      'sy.join(parts, name), sy.finish("Rim", "oak", scale=2), sy.textured(name, {"color": path}), sy.assign(obj, material, where=), sy.group(obj, name, where, weight), sy.uv_box(obj, size), sy.apply(obj), sy.shade(obj, 35), sy.attach(child, parent), sy.look_at(obj, point), sy.obj/objs/coll/remove, ' +
      "with sy.editing(obj) as bm: … (bmesh), with sy.acting([objs], mode=\"EDIT\"): bpy.ops… (operators with the right selection). All making functions take at=, rotation= (degrees), parent=, collection=, material= and replace an object of the same name, so a script can be run again.",
    schema: {
      code: text("The Python."),
      path: text("Or a script file in your project."),
      args: z.any().optional().describe("Data for the script, there as `args`."),
      fresh: flag("Forget the variables of earlier calls."),
      timeout_seconds: number("Default 180, at most 3000."),
    },
    maxSeconds: 3060, run: (box, caller, args) => ask(box, caller, "run", { ...args, path: args.path ? projectPath(caller, args.path) : undefined }, seconds(args, 180), "a script"),
  },
  {
    name: "blender_object", risk: "act", group: "blender", title: "Objects",
    description: "Adds, places and arranges objects. add (kind: cube sphere icosphere cylinder cone torus plane circle grid monkey empty text curve camera light metaball lattice instance), set (location, rotation in degrees, scale, dimensions, look_at, visible, new_name, settings), duplicate, array (count with offset, or around: a ring), scatter (copies on a surface), delete, join, separate, parent (to, bone), unparent, " +
      "apply (location rotation scale modifiers all), origin (to: center bottom top world or a point), align (to another object), drop (stand on what is below), shade, convert, collection, constraint, make_real.",
    schema: {
      action: z.string().optional().describe("One of the actions above."),
      name: names(WHO),
      kind: text("add: what. constraint: its type, e.g. TRACK_TO."),
      size: z.union([z.number(), z.array(z.number())]).optional().describe("add: real size in metres, one number or [x, y, z]."),
      location: vec("[x, y, z]"), rotation: vec("Degrees [x, y, z]"),
      scale: z.union([z.number(), z.array(z.number())]).optional(), dimensions: vec("set: real size; 0 leaves an axis as it is."), move: vec("set: by how much."),
      look_at: z.union([z.string(), z.array(z.number())]).optional().describe("set: turn a camera or light to an object or point."),
      segments: number("add: how round."), thickness: number("add torus, curve."), text: text("add text: the words."), depth: number("add text: thickness."), font: text("add text: a font file."),
      points: z.array(z.array(z.number())).optional().describe("add curve: [x, y, z]…; metaball: [x, y, z, radius]…"), closed: flag("add curve."), light: text("add light: point, sun, spot, area."), of: text("add instance: the collection."),
      count: number("duplicate, array, scatter."), offset: vec("array: the step between copies."),
      around: settings('array: a full ring, {"center": [0,0,0], "axis": "z", "angle": degrees between two (default: evenly)}.'), linked: flag("Copies share one mesh (default for array)."),
      on: text("scatter: the ground."), where: text('scatter: only where, in the world, e.g. "nz > 0.9 and hypot(x, y) > 3".'), distance: number("scatter: at least this far apart."), sizes: vec("scatter: [smallest, largest]."), follow_surface: flag("scatter: tilt with the ground."), seed: number("scatter."),
      to: z.any().optional().describe("parent, align: the object. origin: see above. convert: MESH or CURVE. collection: its name."), bone: text("parent: to this bone."), side: text("align: center, min, max, before, after."), axes: text('align: "xy".'),
      what: names("apply: which."), by: text("separate: loose or material."), angle: number("shade: keep edges sharper than this."), smooth: flag("shade."), visible: flag("set."), children: flag("delete: with its children."),
      material: text("add."), parent: text("add."), collection: text("add, set, scatter: the collection, made when missing."), new_name: text("set, duplicate, join."), replace: flag("add: replace one of the same name."),
      settings: settings("Any other property by its Blender name (dots go deeper)."), data: settings("set: properties of its data (a light's energy, a camera's lens)."), steps: steps(),
    },
    maxSeconds: 260, run: (box, caller, args) => ask(box, caller, "object_do", { ...args, font: args.font && !/^[a-z]:\\windows\\fonts\\[^\\/]+$/i.test(args.font) ? projectPath(caller, args.font) : args.font }, 240_000, "objects"),
  },
  {
    name: "blender_mesh", risk: "act", group: "blender", title: "Model meshes",
    description: "Makes and edits meshes. New ones: make (verts, faces), lathe (a profile of [radius, height] turned around Z: vases, wheels, domes, columns), tube (along points), rope (twisted strands), plate (a flat outline with thickness, holes and bevel), box (rounded with bevel), sheet (a grid for cloth and flags). They come with UVs in real size. " +
      "Edits, on the part `where` names: extrude, inset, bevel, subdivide, delete, dissolve, move, scale, rotate, flatten, bridge, fill, merge, normals, mirror, cut (by a plane), boolean (with another object), remesh, decimate, smooth, solidify, displace, split, sharp, group (a vertex group with weights).",
    schema: {
      action: z.string().optional().describe("One of the actions above."),
      name: text("The object to make or edit."),
      where: text(WHERE), of: z.enum(["faces", "edges", "verts"]).optional().describe("What `where` chooses (default: what the action works on)."),
      amount: number("How far, thick, wide or strong, in metres (decimate: the share kept)."),
      verts: z.array(z.array(z.number())).optional(), faces: z.array(z.array(z.number().int())).optional(), edges: z.array(z.array(z.number().int())).optional(),
      profile: z.any().optional().describe("lathe: [[radius, height]…] from the bottom up. bevel: its shape 0-1."), round: number("lathe: a soft curve through the profile, with this many points."),
      points: z.array(z.array(z.number())).optional().describe("tube, rope: the line."), radius: z.union([z.number(), z.array(z.number())]).optional().describe("tube, rope; a list tapers a tube."), closed: flag("tube, rope."), strands: number("rope."), pitch: number("rope: length of one turn."),
      outline: z.array(z.array(z.number())).optional().describe("plate: [[x, y]…]."), holes: z.array(z.array(z.array(z.number()))).optional().describe("plate."),
      size: z.union([z.number(), z.array(z.number())]).optional().describe("box, sheet; displace: size of the bumps."), cuts: vec("sheet: [columns, rows]."), plane: text("sheet: XY, XZ, YZ."), bevel: number("box, plate."), depth: number("plate, inset."),
      segments: number("How round (lathe, tube, bevel)."), angle: number("lathe: less than 360 leaves it open. rotate."), count: number("subdivide, smooth: how often. tube: points along it."), factor: z.any().optional().describe("scale: a number or [x, y, z]."), taper: number("extrude: the end's size, 0.5 is half."), individual: flag("extrude, inset: each face by itself."),
      move: vec("move, extrude: the direction and length."), point: vec("cut: a point on the plane. scale, rotate: the centre."), normal: vec("cut: the side that is cut off with clear."), clear: flag("cut: remove that side."), axis: text("rotate, flatten, mirror."), flip: flag("normals."),
      with: text("boolean: the other object, used up unless keep."), operation: text("boolean: difference, union, intersect."), keep: flag("boolean."), group: text("group: its name."), weight: z.any().optional().describe('group: a number or a formula, "1 - z / 2".'), pattern: text("displace: clouds, voronoi, musgrave, wood, stucci."), distance: number("mirror: merge closer than."),
      smooth: z.any().optional().describe("make: true, or the angle edges stay sharp above."),
      location: vec("New ones: where."), rotation: vec("Degrees."), scale: z.any().optional(), material: text("New ones."), parent: text("New ones."), collection: text("New ones."), steps: steps(),
    },
    maxSeconds: 320, run: (box, caller, args) => ask(box, caller, "mesh_do", args, 300_000, "modelling"),
  },
  {
    name: "blender_modifier", risk: "act", group: "blender", title: "Modifiers",
    description: "Adds, changes, applies, removes or moves modifiers: SUBSURF, BEVEL, SOLIDIFY, MIRROR, ARRAY, SCREW, CURVE, SHRINKWRAP, BOOLEAN, WIREFRAME, SKIN, WAVE, DISPLACE, NODES and all others Blender has. Settings by their Blender names; a wrong name is answered with the right ones.",
    schema: {
      action: z.enum(["add", "set", "apply", "remove", "move"]).optional(), name: names(WHO), type: text('add: e.g. "SUBSURF".'), modifier: text("Its name (add: what to call it; apply: without it all are)."),
      settings: settings('E.g. {"levels": 2, "render_levels": 3}; objects by name.'), position: number("Place in the stack, 0 is first."), group: text("add NODES: the node group."),
    },
    maxSeconds: 200, run: (box, caller, args) => ask(box, caller, "modifier", args),
  },
  {
    name: "blender_material", risk: "act", group: "blender", title: "Materials",
    description: "Makes materials and gives them to objects or to parts of them. make: from a finish (gold old_gold silver old_silver bronze brass copper iron steel rust oak walnut pine old_wood planks marble limestone granite sandstone concrete plaster bricks roof_tiles tiles clay terracotta ceramic porcelain glass water cotton linen wool silk velvet canvas leather wicker rope straw paper skin bone ivory grass leaves soil sand gravel cobbles snow plastic rubber paint chalk light) " +
      "and/or your own values and pattern (smudge worn brushed wood planks bricks tiles stone ground marble granite cobbles cloth wicker leather fibres waves). set: changes values. pictures: from image files (maps). nodes: any node tree as data. assign, remove. Cycles and EEVEE both render them; blender_bake turns patterns into pictures.",
    schema: {
      action: z.enum(["make", "set", "pictures", "nodes", "assign", "remove"]).optional(), name: text("The material's name."), to: names(`Give it to: ${WHO}`), where: text(`Only to these faces. ${WHERE}`),
      finish: text("make: one of the finishes above."), color: z.any().optional().describe('"#c8a24a" or [r, g, b].'), metallic: number("0-1"), roughness: number("0-1"), alpha: number("0-1"), transmission: number("Glass: 1."), ior: number(""), coat: number("Lacquer 0-1."), sheen: number("Cloth 0-1."), subsurface: number("Skin, wax 0-1."), emission: z.any().optional().describe("Glow colour."), emission_strength: number(""),
      pattern: text("make: one of the patterns, or none."), b: z.any().optional().describe("The pattern's second colour."), dirt: z.any().optional().describe("worn: the colour in the hollows."), scale: number("Pattern: finer above 1."), strength: number("Relief: 1 is normal."), coords: z.enum(["object", "uv", "generated"]).optional().describe("What the pattern lies on (default object: real size, no UVs needed)."), axis: text("wood, fibres, planks: along x, y or z."),
      maps: z.record(z.string(), z.string()).optional().describe('pictures: {"color": path, "roughness": path, "normal": path, "metallic", "alpha", "emission", "height", "ao"}.'), uv_scale: z.any().optional().describe("pictures: how often they repeat."), extension: z.enum(["repeat", "extend", "clip"]).optional(), uv_map: text("pictures: another UV map."),
      nodes: z.record(z.string(), z.any()).optional().describe('nodes: {"n": {"type": "noise", "Scale": 4}, "bsdf": {"type": "principled"}, "out": {"type": "output"}}; short types: output principled noise voronoi wave brick image coords mapping ramp mix math bump range emission, or Blender\'s own. ramp: [[0, "#000"], [1, "#fff"]].'),
      links: z.array(z.string()).optional().describe('nodes: ["n.Fac -> bsdf.Roughness", "bsdf.BSDF -> out.Surface"].'), keep: flag("nodes: add to the tree that is there."),
    },
    maxSeconds: 200, run: (box, caller, args) => {
      const maps = args.maps ? Object.fromEntries(Object.entries(args.maps as Record<string, string>).map(([key, path]) => [key, pictureArg(caller, path)])) : undefined;
      const nodes = args.nodes ? Object.fromEntries(Object.entries(args.nodes as Record<string, Record<string, unknown>>).map(([key, node]) => [key, node && typeof node.image === "string" ? { ...node, image: pictureArg(caller, node.image) } : node])) : undefined;
      return ask(box, caller, "material", { ...args, maps, nodes }, 180_000, "materials");
    },
  },
  {
    name: "blender_uv", risk: "act", group: "blender", title: "UV maps",
    description: "Unfolds meshes for textures. unwrap (method: smart cuts by angle, seams follows the seams you set, slim stretches least, box gives real-size UVs for tiling textures, cylinder, sphere, view, lightmap), seams (marks edges to cut, by angle or where), pack, density (the same texture size everywhere: amount in squares per metre), transform. Answers with islands, overlap and stretch; blender_look style uv shows it.",
    schema: {
      action: z.enum(["unwrap", "seams", "pack", "density", "transform"]).optional(), name: names(WHO), method: z.enum(["smart", "seams", "slim", "box", "cylinder", "sphere", "view", "lightmap"]).optional(), where: text(WHERE), angle: number("smart, seams: in degrees."), margin: number("Between islands (default 0.005)."), size: number("box: metres per texture square."), amount: number("density."),
      map: text("Another UV map, made when missing."), pack: flag("unwrap: arrange the islands after."), clear: flag("seams: remove."), move: vec("transform: [u, v]"), rotate: number("transform: degrees."), scale: z.any().optional().describe("transform."), fit: flag("cylinder, sphere: fill the square."),
    },
    maxSeconds: 400, run: (box, caller, args) => ask(box, caller, "uv", args, 360_000, "unwrapping"),
  },
  {
    name: "blender_bake", risk: "act", group: "blender", title: "Bake textures",
    description: "Turns materials (patterns, light, relief) into picture files on the object's UV map, and gives the object one plain material that uses them: what games, other programs and a hand-in need. Several objects can share one set (together). source bakes the relief of detailed meshes onto a simple one.",
    schema: {
      name: names(WHO), maps: z.array(z.enum(["color", "roughness", "metallic", "normal", "ao", "emission", "alpha", "combined"])).optional().describe("Default color, roughness, normal."), size: number("Pixels, e.g. 2048 (default 1024)."), folder: text("Where the pictures go, in your project (default: beside your scene in the toolbox)."),
      as: text("What to call the files (default: the object's name)."), material: text("Name of the new material."), use: flag("Give the object the new material (default true)."), together: flag("All these objects on one set of pictures; unwrap them with lightmap or pack them together first."), source: names("Detailed meshes to bake from."), distance: number("source: how far the surfaces may be apart."), samples: number(""), margin: number("Pixels around islands."), timeout_seconds: number("Default 600."),
    },
    maxSeconds: 3060, run: (box, caller, args) => ask(box, caller, "bake", { ...args, folder: folderArg(caller, args.folder, "textures") }, seconds(args, 600), "baking"),
  },
  {
    name: "blender_rig", risk: "act", group: "blender", title: "Skeletons",
    description: "Skeletons and what follows them. armature (bones with head and tail in the world), chain (bones along points: ropes, tails, spines), skin (meshes follow the bones: auto, envelope, or nearest, which never fails), bind (a stiff part follows one bone), weights (report, or set: bone, where, weight), ik, constraint, pose (bones to degrees, with frame: keyed), rest, clear_pose. Then blender_look style weights or bones.",
    schema: {
      action: z.enum(["armature", "chain", "skin", "bind", "weights", "ik", "constraint", "pose", "rest", "clear_pose"]), name: text("The skeleton."),
      bones: z.array(z.record(z.string(), z.any())).optional().describe('armature: [{"name": "arm.L", "head": [x,y,z], "tail": [x,y,z], "parent": "spine", "connect": true, "deform": true, "roll": 0}].'), extend: flag("armature: add to the one of that name."),
      points: z.array(z.array(z.number())).optional().describe("chain."), count: number("chain: how many bones."), prefix: text("chain: names of the bones."), parent_bone: text("chain: hangs on this bone."),
      meshes: names(`skin, bind: ${WHO}`), method: z.enum(["auto", "envelope", "nearest"]).optional(), falloff: number("nearest: metres over which bones share."), bone: text(""), mesh: text("weights."), where: text(`weights. ${WHERE}`), weight: z.any().optional().describe("weights: a number or formula."), only: flag("weights: take these verts from the other bones (default)."),
      target: text("ik, constraint: a bone or object."), pole: text("ik."), chain: number("ik: how many bones."), type: text("constraint: e.g. DAMPED_TRACK."), settings: settings("ik, constraint."),
      pose: z.record(z.string(), z.any()).optional().describe('pose: {"arm.L": [0, 0, 45]} or {"arm.L": {"rotation": […], "location": […], "scale": 1}}.'), frame: number("pose: key it here."), location: vec("armature."), collection: text(""), display: text("OCTAHEDRAL, STICK, BBONE, ENVELOPE, WIRE."),
    },
    maxSeconds: 260, run: (box, caller, args) => ask(box, caller, "rig", args, 240_000, "rigging"),
  },
  {
    name: "blender_animate", risk: "act", group: "blender", title: "Animate",
    description: "Movement. key (any property of an object, or of a bone, at frames), wave (never-repeating sway), loop, ease, clear, path (move along a curve), shape (shape keys by formula, with keys), bake (constraints and physics into keys), range (first and last frame, fps, present frame).",
    schema: {
      action: z.enum(["key", "wave", "loop", "ease", "clear", "path", "shape", "bake", "range"]).optional(), name: text("The object or skeleton."), bone: text(""), property: text('location, rotation (degrees), scale, hide_render, data.energy, modifiers["Wave"].height …'), axis: text("x, y or z alone."),
      keys: z.array(z.array(z.any())).optional().describe("[[frame, value]…]; value is a number with axis, else a list. path, shape: values 0-1."), ease: text("bezier (default), linear, constant, sine, back, bounce, elastic."),
      amount: number("wave: how far (degrees for rotation)."), period: number("wave: frames of one sway."), seed: number("wave."), grow: flag("loop: go on from where it ended."), along: text("path: the curve."), turn: flag("path: look along it."),
      shape: text("shape: its name."), offset: z.record(z.string(), z.string()).optional().describe('shape: where each vert goes, {"z": "z * 1.2"}.'), value: number("shape."), step: number("bake."), clear_constraints: flag("bake."), start: number("range."), end: number("range."), fps: number("range."), frame: number("range: go to it."),
    },
    maxSeconds: 260, run: (box, caller, args) => ask(box, caller, "animate", args, 240_000, "animating"),
  },
  {
    name: "blender_simulate", risk: "act", group: "blender", title: "Cloth, particles and physics",
    description: "cloth (preset silk cotton wool denim leather rubber flag; pin: where it is held), collision (what stops cloth and particles), particles (sand, rain, sparks, leaves: count, speed, lifetime, instance), hair (grass, fur, fringes), force (wind, turbulence, vortex…), rigid, soft, bake (works all of it out and stores it in the file; do it before rendering), free, freeze (the cloth's shape at a frame becomes the mesh).",
    schema: {
      action: z.enum(["cloth", "collision", "particles", "hair", "force", "rigid", "soft", "bake", "free", "freeze"]), name: text("The mesh (force: a name for it)."), preset: text("cloth."), pin: text(`cloth: the verts that stay. ${WHERE}`), pin_weight: z.any().optional(), self_collision: flag("cloth."), position: number("cloth: place among the modifiers, 0 first."),
      system: text("particles, hair: a name, for several on one mesh."), count: number(""), start: number("particles: first frame. bake."), end: number("particles: last frame. bake."), lifetime: number("particles: frames."), speed: number("particles: along the surface's normal."), size: number("particles."), length: number("hair."), instance: text("particles, hair: show this object or collection for each."), where: text("particles, hair: only from these verts."), material: text(""), emitter: flag("Show the emitting mesh itself."),
      type: text("force: wind, turbulence, vortex, force, drag. rigid: active, passive."), strength: number("force."), direction: vec("force: where it blows."), location: vec("force."), rotation: vec("force."), mass: number("rigid."), distance: number("collision: thickness."), frame: number("freeze."), new_name: text("freeze: keep the cloth, make this mesh."), collection: text(""), settings: settings("Any other setting by its Blender name."), collision: settings("cloth: collision settings."), timeout_seconds: number("Default 600."),
    },
    maxSeconds: 3060, run: (box, caller, args) => ask(box, caller, "simulate", args, seconds(args, 600), "simulating"),
  },
  {
    name: "blender_light", risk: "act", group: "blender", title: "Light and cameras",
    description: "studio (key, fill and rim light around target, with a backdrop if you like), sun, area, point, spot, sky (a real sky with the sun at elevation and azimuth), hdri (a surrounding picture), world (one colour), clear; camera (frames target from azimuth and elevation, 0 is the front, or stands at location), focus (what is sharp), colour (view transform, look, exposure), reference (a photograph in the scene or behind a camera, to model after).",
    schema: {
      action: z.enum(["studio", "sun", "area", "point", "spot", "sky", "hdri", "world", "clear", "camera", "focus", "colour", "reference"]), name: text(""), target: z.any().optional().describe(`What to light or look at: a point, or ${WHO}`), azimuth: number("Degrees around, 0 is the front (-Y), 90 the right."), elevation: number("Degrees up."), location: vec("Instead of angles."),
      lens: number("camera: mm (24 wide, 50 normal, 85 portrait)."), margin: number("camera: space around, 1.1."), size: z.any().optional().describe("camera: the picture's [width, height]. Lights: size in metres (sun: degrees)."), active: flag("camera: the scene's camera (default)."), roll: number("camera."), fstop: number("focus: 1.8 blurs much, 11 little, 0 none."),
      strength: number("Watts (sun: 1-5; sky, studio: a factor)."), color: z.any().optional(), warm: z.any().optional().describe("studio: key colour."), cool: z.any().optional().describe("studio: fill colour."), backdrop: z.any().optional().describe("studio: true or a colour."), sun: number("sky: the sun's strength."), disc: flag("sky: show the sun."), dust: number("sky: haze 0-10."), air: number("sky."), rotation: z.any().optional().describe("hdri: degrees. reference: [x, y, z]."), radius: number(""),
      path: text("hdri, reference: the picture, in your project."), camera: text("reference: behind this camera."), alpha: number("reference."), view: text('colour: "AgX", "Filmic", "Standard".'), look: text("colour: e.g. AgX - Medium High Contrast."), exposure: number("colour."), gamma: number("colour."), collection: text(""), settings: settings("Lights: any other setting."),
    },
    maxSeconds: 200, run: (box, caller, args) => ask(box, caller, "light", { ...args, path: args.path ? projectPath(caller, args.path) : undefined }, 180_000, "lighting"),
  },
  {
    name: "blender_render", risk: "act", group: "blender", title: "Render",
    description: "Finished pictures and videos, made by a second Blender from the scene as it is now, so you can go on working. start: a picture from the camera (or several cameras or frames), an animation, or a turntable (once around); the last two also become an mp4. It waits for the result up to wait_seconds, then says how far it is; wait, status and stop take its id. Bake simulations first.",
    schema: {
      action: z.enum(["start", "wait", "status", "stop"]).optional(), id: text("Which render (default: your last)."), name: text("What to call the files."), folder: text("Where they go, in your project (default: your folder in the toolbox)."),
      engine: z.enum(["cycles", "eevee", "workbench"]).optional().describe("cycles is lifelike and slower, eevee quick (default: the scene's)."), samples: number("Cycles 128-512, EEVEE 64."), size: vec("[width, height]"), transparent: flag("No background."), denoise: flag("Cycles (default true)."), motion_blur: flag(""),
      cameras: z.array(z.string()).optional().describe("One picture from each."), stills: z.array(z.number().int()).optional().describe("Pictures at these frames."), animation: flag("All frames of the scene."), frames: z.array(z.number().int()).optional().describe("An animation from [first, last]."), step: number("Every nth frame."), fps: number("Of the video."), video: flag("Also an mp4 (default true)."),
      turntable: settings('{"count": 72, "elevation": 15, "target": "Vase", "lens": 50}'), wait_seconds: number("Default 240, at most 3000."), caption: text("For your task's report."),
    },
    maxSeconds: 3060, run: async (box, caller, args) => {
      const blender = service(box);
      const action = args.action ?? "start";
      const wait = clamp(args.wait_seconds, action === "wait" ? 600 : 240, 0, 3000) * 1000;
      if (action === "status") {
        const jobs = blender.jobsOf(caller.key);
        return { text: jobs.map(jobLine).join("\n") || "You have no renders." };
      }
      if (action === "stop") {
        const job = blender.job(caller.key, args.id);
        return { text: job && blender.stopJob(job.id, caller.key) ? `Stopped ${job.id}. What was finished is kept.` : "Nothing to stop." };
      }
      if (action === "wait") {
        const job = await blender.waitJob(caller.key, args.id, wait, caller.signal);
        if (!job) throw new ToolError(args.id ? `You have no render ${args.id}.` : "You have no renders.");
        return jobResult(job, true);
      }
      const name = slug(args.name ?? (args.turntable ? "turntable" : args.animation || args.frames ? "animation" : "render"));
      const folder = folderArg(caller, args.folder, "pictures");
      const what = args.turntable ? "turntable" : args.animation || args.frames ? "animation" : count(Math.max(args.cameras?.length ?? 1, args.stills?.length ?? 1), "picture");
      const { action: _action, id: _id, wait_seconds: _wait, caption, ...spec } = args;
      const job = await blender.render(ownerOf(caller), { ...spec, name, folder, caption }, what);
      return jobResult((await blender.waitJob(caller.key, job.id, wait, caller.signal)) ?? job, true);
    },
  },
];

export const area: ToolArea = {
  name: "blender",
  tools: [...LOOKS, ...WORK],

  init(box) {
    const blender = service(box);
    blender.onRendered = (job, path) => {
      if (job.taskId && extname(path) === ".png") report(box, job, path, `Render: ${basename(path, ".png")}`);
    };
    box.onTaskEnd((key, taskId) => {
      void blender.endOwner(key).then((closed) => closed && box.hooks.log(`closed the Blender of task ${taskId}`)).catch((err) => box.hooks.log(`closing the Blender of task ${taskId}: ${(err as Error).message}`));
    });
    box.onShutdown(() => blender.shutdown());
    box.onFreeze((frozen) => blender.freeze(frozen));
    box.onWaits((taskId) => blender.jobsOf(`task-${taskId}`).filter((job) => !job.endedAt).map((job) => ({ id: `blender-${job.id}`, kind: "build" as const, label: `Rendering ${job.name}`, detail: jobLine(job), since: job.queuedAt, background: true })));
  },

  view: (box) => service(box).view(),

  async route(box, { path, method, body, query }) {
    const blender = service(box);
    if (method === "GET" && path === "picture") {
      // Only pictures the service itself names: the last look at a scene, or a finished render.
      const { sessions, jobs } = blender.view();
      const session = sessions.find((one) => one.key === query.get("key"));
      const job = jobs.find((one) => one.id === query.get("job"));
      const file = job ? job.files.at(-1) : session?.picture;
      const data = inline(file);
      return { data: data ?? null, mime: file && /\.png$/i.test(file) ? "image/png" : "image/jpeg" };
    }
    if (method !== "POST") return undefined;
    if (path === "stop") return { ok: blender.cancel(String(body?.key ?? "")) };
    if (path === "close") return { ok: await blender.close(String(body?.key ?? "")) };
    if (path === "stop-render") return { ok: blender.stopJob(String(body?.id ?? "")) };
    return undefined;
  },
};

