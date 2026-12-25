// The Blender tools against a real Blender, the way an agent uses them: a scene is built, looked
// at, rigged, animated, baked, checked, saved and rendered. Skipped where Blender is not installed.
import { TEST_HOME } from "./home";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findBlenders } from "../src/blender/find";
import { BlenderService } from "../src/blender/service";
import { area } from "../src/toolbox/blender/index";
import type { Caller, ToolResult } from "../src/toolbox/outputs";
import type { Toolbox } from "../src/toolbox/service";

const here = findBlenders().length > 0;
const project = join(TEST_HOME, "blender-project");
mkdirSync(project, { recursive: true });
const caller: Caller = { key: "session-blender-live", label: "Live test", cwd: project, roots: [project] };
const blender = new BlenderService();
const attached: string[] = [];
const box = { service: () => blender, hooks: { log: () => {} }, hub: { attachImage: (_task: string, path: string) => attached.push(path) } } as unknown as Toolbox;

async function run(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
  return await area.tools.find((tool) => tool.name === name)!.run(box, caller, args);
}
/** A call that has to work; its text. */
async function ok(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await run(name, args).catch((err) => ({ text: String(err.message), isError: true }));
  if (result.isError) throw new Error(`${name} ${JSON.stringify(args).slice(0, 200)}\n${result.text}`);
  return result.text;
}
/** A call that has to be refused; what it says. */
async function no(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const result = await run(name, args).catch((err) => ({ text: String(err.message), isError: true }));
  if (!result.isError) throw new Error(`${name} ${JSON.stringify(args)} should have failed: ${result.text}`);
  return result.text;
}

afterAll(async () => {
  if (process.env.KEEP) await run("blender_file", { action: "save", path: "scene.blend" });
  await blender.close(caller.key, true);
  blender.shutdown();
});

describe.skipIf(!here)("Blender, for real", () => {
  beforeAll(async () => { await ok("blender_file", { action: "new" }); }, 120_000);

  test("a scene that has only just been begun can be looked at, with no camera in it", async () => {
    await ok("blender_object", { action: "add", kind: "sphere", name: "First", size: 1 });
    expect((await run("blender_look", { views: ["persp", "front"], width: 400 })).images![0]!.data!.length).toBeGreaterThan(2000);
    await ok("blender_file", { action: "new", discard: true });
  }, 120_000);

  test("objects are added, placed, copied, and one step is taken back", async () => {
    expect(await ok("blender_object", { steps: [{ action: "add", kind: "cube", name: "Block", size: [2, 1, 1], location: [0, 0, 0.5] }, { action: "add", kind: "cylinder", name: "Post", size: [0.2, 0.2, 2], location: [3, 0, 1] }] })).toContain("+ Block (mesh, 8 verts, 6 faces)");
    expect(await ok("blender_object", { action: "array", name: "Post", count: 5, around: { center: [0, 0, 0] } })).toContain("5 copies");
    expect(await ok("blender", { action: "scene" })).toContain("7 objects");
    expect(await ok("blender_file", { action: "undo" })).toContain("- Post.005");
    expect(await ok("blender", { action: "scene" })).toContain("2 objects");
    expect(await ok("blender", { action: "object", name: "Block" })).toContain("size 2x1x1");
    expect(await no("blender_object", { action: "set", name: "Blok", location: [0, 0, 0] })).toContain("Did you mean Block?");
  }, 60_000);

  test("everything has UVs from the start, and keeps them when it is joined", async () => {
    const flat = "sum(1 for f in D.objects[n].data.polygons if abs(sum(l[i].uv.cross(l[f.loop_indices[(k + 1) % len(f.loop_indices)]].uv) for k, i in enumerate(f.loop_indices))) < 1e-9)";
    const measure = (name: string) => ok("blender_run", { code: `n = "${name}"\nl = D.objects[n].data.uv_layers.active.data\n(len(D.objects[n].data.uv_layers), ${flat})` });
    for (const kind of ["cube", "sphere", "icosphere", "cylinder", "cone", "plane", "grid", "torus"]) await ok("blender_object", { action: "add", kind, name: `U ${kind}`, size: 1 });
    for (const kind of ["cube", "icosphere", "cylinder", "plane", "grid"]) expect(`${kind} ${await measure(`U ${kind}`)}`).toContain("(1, 0)");
    await ok("blender_run", { code: "a = sy.box('A', (1, 1, 1))\nb = sy.tube('B', [(0, 0, 0), (0, 0, 2)], 0.1)\nc = sy.lathe('C', [(0.5, 0), (0.4, 1)])\nsy.join([a, b, c], 'Joined')" });
    expect(await measure("Joined")).toContain("(1, 0)");
    await ok("blender_object", { action: "delete", name: ["U *", "Joined"] });
  }, 60_000);

  test("a call that fails takes back what it had done", async () => {
    const text = await no("blender_object", { steps: [{ action: "add", kind: "cube", name: "Half" }, { action: "set", name: "Nobody" }] });
    expect(text).toContain("Step 2 (set)");
    expect(text).toContain("Nothing was changed");
    expect(await ok("blender", { action: "scene" })).not.toContain("Half");
  }, 60_000);

  test("Python runs, keeps its variables, and says which line went wrong", async () => {
    expect(await ok("blender_run", { code: "count = 3\nfor i in range(count):\n    sy.box(f'Step.{i}', (1, 0.3, 0.2), bevel=0.02, at=(-4, i * 0.3, 0.1 + i * 0.2), collection='Stairs')\nlen(bpy.data.objects)" })).toContain("= 5");
    expect(await ok("blender_run", { code: "print(count * 2)" })).toContain("6");
    const text = await no("blender_run", { code: "a = 1\nsy.box('Gone')\nb = a / 0" });
    expect(text).toContain("line 3: b = a / 0");
    expect(await ok("blender", { action: "scene" })).not.toContain("Gone");
    expect(await no("blender_run", { code: "x = (1,\ny = 2" })).toMatch(/Line \d/);
  }, 60_000);

  test("a script that never ends is stopped, and Blender lives on", async () => {
    expect(await no("blender_run", { code: "import time\nwhile True:\n    time.sleep(0.01)", timeout_seconds: 2 })).toContain("Stopped after");
    expect(await ok("blender_run", { code: "1 + 1" })).toContain("= 2");
  }, 60_000);

  test("meshes are made and edited by saying which part", async () => {
    expect(await ok("blender_mesh", { action: "lathe", name: "Vase", profile: [[0, 0], [0.3, 0], [0.5, 0.4], [0.2, 0.9], [0.28, 1]], round: 24, location: [0, 3, 0] })).toContain("Vase");
    await ok("blender_mesh", { action: "rope", name: "Rope", points: [[-2, 3, 0], [-2, 3, 1], [-1.5, 3, 1.5]], radius: 0.04 });
    await ok("blender_mesh", { action: "plate", name: "Star", outline: [[0, 1], [0.3, 0.3], [1, 0.2], [0.4, -0.2], [0.6, -1], [0, -0.5], [-0.6, -1], [-0.4, -0.2], [-1, 0.2], [-0.3, 0.3]], depth: 0.2, holes: [[[0.1, 0], [0, 0.1], [-0.1, 0], [0, -0.1]]], location: [3, 3, 0] });
    expect(await ok("blender_mesh", { name: "Block", steps: [{ action: "extrude", where: "nz > 0.9", amount: 0.5, taper: 0.6 }, { action: "bevel", where: "angle > 60", amount: 0.03, segments: 3 }] })).toContain("bevel");
    expect(await no("blender_mesh", { action: "extrude", name: "Block", where: "z > 100", amount: 1 })).toContain("No faces of Block fit");
    expect(await no("blender_mesh", { action: "delete", name: "Block", where: "__import__('os').system('x')" })).toMatch(/calls something|may only compare/);
    await ok("blender_object", { action: "add", kind: "cylinder", name: "Drill", size: [0.3, 0.3, 4], location: [0, 0, 0.5] });
    expect(await ok("blender_mesh", { action: "boolean", name: "Block", with: "Drill" })).toContain("faces");
    expect(await ok("blender_check", { focus: ["Block", "Vase", "Star", "Rope"], notes: false })).not.toMatch(/inside out|opposite ways/);
  }, 90_000);

  test("modifiers know their settings, and name the right one for a wrong one", async () => {
    expect(await ok("blender_modifier", { action: "add", name: "Vase", type: "SOLIDIFY", settings: { thickness: 0.02 } })).toContain("SOLIDIFY");
    expect(await no("blender_modifier", { action: "set", name: "Vase", modifier: "Solidify", settings: { thicknes: 0.1 } })).toContain("Did you mean thickness");
    expect(await ok("blender_modifier", { action: "apply", name: "Vase" })).toContain("faces now");
    // Which files a tool reaches is checked before it is called, so a path is not taken as a setting.
    expect(await no("blender_modifier", { action: "add", name: "Star", type: "MESH_CACHE", settings: { filepath: "C:\\Windows\\x.pc2" } })).toContain("is a path");
  }, 60_000);

  test("every finish and every pattern makes a material", async () => {
    const text = await ok("blender_run", { code: "import paint\nfor kind in paint.FINISHES:\n    m = sy.finish('F ' + kind, kind)\n    assert m.node_tree.nodes\nfor kind in paint.PATTERNS:\n    sy.finish('P ' + kind, None, color='#807060', pattern=kind)\nlen(bpy.data.materials)" });
    expect(text).toContain("=");
    await ok("blender_material", { name: "Glaze", finish: "ceramic", color: "#2f6f8f", to: "Vase" });
    await ok("blender_material", { name: "Band", finish: "gold", to: "Vase", where: "z > 0.4 and z < 0.5" });
    expect(await ok("blender", { action: "object", name: "Vase" })).toMatch(/material 1: Band on \d+ faces/);
    await ok("blender_material", { action: "nodes", name: "Own", nodes: { n: { type: "noise", Scale: 8 }, r: { type: "ramp", ramp: [[0.3, "#102030"], [0.7, "#f0e0c0"]] }, bsdf: { type: "principled", Roughness: 0.4 }, out: { type: "output" } }, links: ["n.Fac -> r.Fac", "r.Color -> bsdf.Base Color", "bsdf.BSDF -> out.Surface"], to: "Star" });
    expect(await no("blender_material", { action: "nodes", name: "Bad", nodes: { n: { type: "noise", Size: 8 } }, links: [] })).toContain("has no input or setting");
    expect(await no("blender_material", { name: "X", finish: "golde" })).toContain("Did you mean gold");
  }, 90_000);

  test("the scene is seen from any side, in every style", async () => {
    for (const style of ["solid", "edges", "wire", "xray", "parts", "material", "normals", "uv", "render"]) {
      const result = await run("blender_look", { style, views: "persp", width: 400 });
      expect(`${style}: ${result.isError ? result.text : "ok"}`).toBe(`${style}: ok`);
      expect(result.images![0]!.data!.length).toBeGreaterThan(2000);
    }
    const sheet = await run("blender_look", { views: ["front", "right", "top", "40,25"], labels: true, boxes: true, focus: ["Vase", "Block"], only: true, save_to: "look.png" });
    expect(sheet.text).toContain("Vase: x ");
    expect(existsSync(join(project, "look.png"))).toBe(true);
    // Nothing of the scene is different afterwards.
    expect(await ok("blender", { action: "scene" })).not.toMatch(/sy_|hidden here/);
  }, 400_000); // the first real-light picture builds its shaders, which takes minutes on a busy graphics card

  test("UVs are unfolded and measured, and patterns are baked into pictures", async () => {
    expect(await ok("blender_uv", { name: "Block", method: "smart" })).toMatch(/Block: \d+ islands?/);
    await ok("blender_uv", { action: "seams", name: "Vase", where: "abs(a - 180) < 5 and angle < 90" });
    await ok("blender_uv", { action: "density", name: "Block", amount: 0.4 });
    await ok("blender_uv", { name: "Block", method: "smart" });
    await ok("blender_material", { name: "Plank", finish: "oak", to: "Block" });
    expect(await ok("blender_bake", { name: "Block", size: 128, folder: "textures", maps: ["color", "roughness", "metallic", "normal", "ao"] })).toContain("Block_color.png");
    for (const map of ["color", "roughness", "metallic", "normal", "ao"]) expect(statSync(join(project, "textures", `Block_${map}.png`)).size).toBeGreaterThan(200);
    expect(await ok("blender", { action: "materials", name: "Block baked" })).toContain("Block_color");
    expect((await run("blender_look", { uv_map: "Block" })).images).toHaveLength(1);
  }, 180_000);

  test("a skeleton is built, skinned, posed and keyed", async () => {
    await ok("blender_mesh", { action: "tube", name: "Arm", points: [[6, 0, 0], [6, 0, 1], [6, 0, 2]], radius: 0.15, count: 30 });
    expect(await ok("blender_rig", { action: "armature", name: "Rig", bones: [{ name: "upper", head: [6, 0, 0], tail: [6, 0, 1] }, { name: "lower", head: [6, 0, 1], tail: [6, 0, 2], parent: "upper", connect: true }] })).toContain("2 bones");
    expect(await ok("blender_rig", { action: "skin", name: "Rig", meshes: "Arm", method: "nearest", falloff: 0.2 })).toMatch(/(\d+) of \1 verts/);
    await ok("blender_rig", { action: "pose", name: "Rig", pose: { lower: [0, 0, 0] }, frame: 1 });
    await ok("blender_rig", { action: "pose", name: "Rig", pose: { lower: [80, 0, 0] }, frame: 20 });
    const top = async (frame: number) => Number(/= ([\d.]+)/.exec(await ok("blender_run", { code: `C.scene.frame_set(${frame})\nround(sy.bounds('Arm')[1].z, 2)` }))![1]);
    expect(await top(1)).toBeGreaterThan(1.95);
    expect(await top(20)).toBeLessThan(1.5);
    expect(await ok("blender_rig", { action: "chain", name: "Tail", points: [[8, 0, 1], [8, 0, 0.5], [8.4, 0, 0]], count: 6 })).toContain("6 bones");
    expect((await run("blender_look", { style: "weights", group: "lower", focus: "Arm", width: 300 })).isError).toBeFalsy();
    await ok("blender_animate", { action: "wave", name: "Rig", bone: "upper", property: "rotation", amount: 4, period: 30 });
    await ok("blender_animate", { name: "Vase", property: "rotation", axis: "z", keys: [[1, 0], [48, 360]], ease: "linear" });
    await ok("blender_animate", { action: "loop", name: "Vase", property: "rotation" });
    expect(await ok("blender", { action: "object", name: "Vase" })).toContain("animated rotation_euler[2]: 2 keys");
  }, 120_000);

  test("cloth falls, sand pours, and both are stored", async () => {
    await ok("blender_animate", { action: "range", start: 1, end: 24, fps: 24 });
    await ok("blender_mesh", { action: "sheet", name: "Flag", size: [1.5, 1], cuts: [18, 12], location: [-6, 0, 2] });
    await ok("blender_simulate", { action: "cloth", name: "Flag", preset: "flag", pin: "x < 0.01" });
    await ok("blender_simulate", { action: "force", name: "Wind", type: "wind", strength: 300, direction: [0, 1, 0.2], location: [-6, -3, 2] });
    await ok("blender_simulate", { action: "particles", name: "Post", system: "Sand", count: 200, start: 1, end: 20, lifetime: 20, size: 0.02, where: "z < 0" });
    expect(await ok("blender_simulate", { action: "bake" })).toContain("Baked 2 simulations");
    const code = "g = C.evaluated_depsgraph_get()\nout = []\nfor f in (1, 24):\n    C.scene.frame_set(f)\n    e = D.objects['Flag'].evaluated_get(C.evaluated_depsgraph_get())\n    out.append(sum(v.co.z for v in e.data.vertices) / len(e.data.vertices))\nround(abs(out[0] - out[1]), 3) > 0.01";
    expect(await ok("blender_run", { code })).toContain("= True");
  }, 180_000);

  test("light, a camera that frames, and a render beside the work", async () => {
    await ok("blender_light", { action: "studio", target: ["Vase", "Block"], backdrop: "#707680" });
    expect(await ok("blender_light", { action: "camera", target: ["Vase", "Block"], azimuth: 30, elevation: 20, lens: 50, size: [320, 200] })).toContain("looking at");
    await ok("blender_light", { action: "sky", elevation: 25, azimuth: 40 });
    const job = await run("blender_render", { name: "first", engine: "cycles", samples: 8, folder: "out", wait_seconds: 200 });
    expect(job.text).toContain("done");
    expect(existsSync(join(project, "out", "first.png"))).toBe(true);
    expect(job.images).toHaveLength(1);
    const film = await run("blender_render", { name: "film", engine: "workbench", frames: [1, 6], size: [160, 120], folder: "out", wait_seconds: 200 });
    expect(film.text).toContain("Video:");
    expect(readFileSync(join(project, "out", "film.mp4")).subarray(4, 8).toString()).toBe("ftyp");
    expect((await run("blender_render", { name: "around", engine: "workbench", turntable: { count: 4, target: "Vase" }, size: [120, 120], folder: "out", wait_seconds: 200 })).text).toContain("4 of 4");
  }, 400_000);

  test("files are saved, exported, opened again, and kept inside the project", async () => {
    expect(await ok("blender_file", { action: "save", path: "scene.blend" })).toContain("Saved");
    expect(await ok("blender", { action: "status" })).not.toContain("unsaved changes");
    await ok("blender_file", { action: "export", path: "vase.glb", names: "Vase" });
    await ok("blender_file", { action: "export", path: "all.fbx" });
    expect(statSync(join(project, "vase.glb")).size).toBeGreaterThan(1000);
    expect(await no("blender_file", { action: "save", path: "C:\\Windows\\x.blend" })).toContain("outside your project");
    await ok("blender_object", { action: "delete", name: "Vase" });
    expect(await no("blender_file", { action: "new" })).toContain("unsaved changes");
    await ok("blender_file", { action: "open", path: "scene.blend", discard: true });
    expect(await ok("blender", { action: "scene" })).toContain("Vase");
    expect(await ok("blender_file", { action: "import", path: "vase.glb", collection: "Again" })).toContain("Imported");
    await ok("blender_object", { action: "scatter", name: "Post", on: "Backdrop", count: 12, distance: 0.2 });
  }, 120_000);

  test("Blender's own names can be looked up", async () => {
    expect(await ok("blender", { action: "api", query: "mesh.bevel" })).toContain("segments");
    expect(await ok("blender", { action: "api", query: "ShaderNodeTexBrick" })).toContain("Mortar Size");
    expect(await ok("blender", { action: "api", query: "solidify" })).toContain("SolidifyModifier");
  }, 60_000);

  test("a crash loses nothing, and says so", async () => {
    await ok("blender_object", { action: "add", kind: "cube", name: "Survivor" });
    expect(await no("blender_run", { code: "import os\nos._exit(9)" })).toContain("Your scene is kept");
    const text = await ok("blender", { action: "scene" });
    expect(text).toContain("started again with your scene");
    expect(text).toContain("Survivor");
    writeFileSync(join(project, "note.txt"), "x");
  }, 120_000);
});
