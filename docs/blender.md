# Blender

Agents model, texture, rig, animate, simulate and render in Blender the way a person does: step by
step in a scene that stays open, looking at it from every side in between. Blender itself is not part
of Switchyard and nothing is downloaded: the tools use the one installed on this computer (4.1 or
newer; 4.2 is what they are tested with). `src/blender/` holds the service, `src/toolbox/blender/`
the tools, and the Computer page has a **Blender** tab with each agent's scene and its renders.

## How it works

- **One Blender per agent** (`service.ts`), without a window, started by the first call that needs it
  and closed with its task. `blender_file start` with `window: true` opens it on the user's screen
  instead, where they can watch and join in; the scene moves over.
- **No port.** Requests go into Blender's standard input as lines of JSON and answers come back as
  files (`py/bridge.py`), so nothing but the daemon that started it can reach it. The Python files are
  compiled into the daemon as text and written out beside the scene when Blender starts.
- **A clean start.** `--factory-startup` (no add-ons, no start-up file), `--disable-autoexec` (a script
  inside a .blend is never run), `--offline-mode` (nothing is fetched).
- **Every call is one undo step**, and one that fails takes back what it had done, so an agent never
  goes on from half a change. The answer lists what is different: objects made, moved, their faces.
- **Nothing is lost to a crash.** After every change a copy is written (less often when it takes long).
  When Blender ends, the next call starts it again with that copy, and says so.
- **Pictures in a moment.** Without a window Blender opens the graphics card only for its first render;
  after one of 16 by 16 pixels the real 3D view can be drawn too, with its overlays: edges, bones,
  face orientation, x-ray. A sheet of four views takes well under a second.
- **Renders run beside the work.** The scene is written to a copy and a second Blender renders it,
  one at a time so that two never share the graphics card (OptiX, CUDA, HIP, oneAPI, else the
  processor). Animations and turntables also become an mp4, put together by Blender itself.

## The tools

`switchyard tools mcp --only blender` serves just these.

| Tool | Risk | What it does |
| --- | --- | --- |
| `blender` | observe | `status`, `scene`, `object`, `materials` (with their nodes), `api` (searches this Blender's own operators, settings and nodes), `log` |
| `blender_look` | observe | Pictures from any side in many styles, several views or frames on one sheet, beside a reference photograph, or an object's UV map |
| `blender_check` | observe | Holes, faces turned inwards, missing materials or UVs, points no bone moves, missing pictures…, and a count of what the scene has |
| `blender_file` | act | New, open, save, undo, import and export (glb, fbx, obj, stl, ply, usd…), pack, purge, start with a window, stop, close |
| `blender_run` | act, asks first | Python inside Blender, with `sy`, the building blocks the other tools are made of |
| `blender_object` | act | Add, place, duplicate, scatter, join, parent, apply, align… |
| `blender_mesh` | act | Lathe, tube, rope, plate, cloth sheet; extrude, bevel, boolean, cut… on the part a formula names (`z > 1 and nz > 0.7`) |
| `blender_modifier` | act | Any modifier, with its settings by name |
| `blender_material` | act | About 60 finishes and 17 patterns, pictures as textures, whole node trees as data |
| `blender_uv`, `blender_bake` | act | Unfolding with a report of overlap and stretch; patterns and relief baked into picture files |
| `blender_rig`, `blender_animate`, `blender_simulate` | act | Skeletons, skinning, IK, poses; keys, sway, shape keys; cloth, particles, hair, forces, and storing all of it |
| `blender_light` | act | Studio, sun, sky, HDRI; cameras that frame what they are told to; reference photographs |
| `blender_render` | act | Pictures, animations and turntables in the background |

A vase, from nothing to a picture:

```
blender_file      { action: "new" }
blender_mesh      { action: "lathe", name: "Vase", profile: [[0,0],[0.3,0],[0.5,0.4],[0.2,0.9],[0.28,1]], round: 40 }
blender_modifier  { name: "Vase", type: "SOLIDIFY", settings: { thickness: 0.015 } }
blender_material  { name: "Glaze", finish: "ceramic", color: "#2f6f8f", to: "Vase" }
blender_look      { views: ["persp", "front", "top"], style: "edges" }
blender_light     { action: "studio", target: "Vase", backdrop: true }
blender_light     { action: "camera", target: "Vase", azimuth: 25, elevation: 12, lens: 70 }
blender_render    { engine: "cycles", samples: 256, folder: "renders", name: "vase" }
```

## What a call may do

- Files are read from and written to the agent's own project and its folder of the toolbox only.
- `blender_run` can do whatever a shell can, so it follows the rule for the agent's own shell and asks
  first. The other tools take data, not code: the formulas that choose parts of a mesh go through a
  parser that knows arithmetic and comparisons only (`expression` in `py/sy.py`), and drivers and
  scripts in opened files do not run.
- The kill switch stops the call under way and every render; looking goes on.

## Working on it

```
bun test tests/blender.test.ts        the service and the tools, with a stand-in for Blender
bun test tests/blender-live.test.ts   every tool in the Blender on this computer (skipped without one; about a minute)
SWITCHYARD_HOME=<a scratch folder> bun src/cli.ts tools call blender_look --json '{"views":["persp"]}' --as me
```

The last keeps its daemon, and the Blender in it, between calls. The Python side is read when the daemon
starts: stop it (`shutdown`) after changing a file in `src/blender/py`. What a new request needs is one
function marked `@op("name", changes=True)` and an entry in `src/toolbox/blender/index.ts`; errors an
agent can act on are raised as `Fix`.
