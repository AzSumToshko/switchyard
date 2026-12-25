# Making: files, objects, meshes, modifiers, UVs, skeletons, animation, simulations, light and
# cameras. Materials and baking are in paint.py. Every function here is one kind of request; what
# it takes is described where the tools are listed (src/toolbox/blender/index.ts).
import ast
import contextlib
import io
import linecache
import math
import os
import sys

import bmesh
import bpy
from mathutils import Matrix, Vector

import paint  # noqa: F401  (adds its own requests)
import see
import sy
from sy import Fix, op


def need(args, *names):
    for name in names:
        if args.get(name) in (None, "", []):
            raise Fix(f"{name} is missing.")
    return [args[name] for name in names]


def choose(value, options, what):
    if value not in options:
        raise Fix(f'{what} is one of {", ".join(options)}{sy.near(value, options) if value else ""}.')
    return value


def put_settings(thing, values, where=""):
    """Sets properties by name, and names the ones there are when one is wrong."""
    for key, value in (values or {}).items():
        target, name = thing, key
        while "." in name:
            first, name = name.split(".", 1)
            if not hasattr(target, first):
                raise Fix(f'{where or thing.bl_rna.identifier} has no "{first}".{sy.near(first, target.bl_rna.properties.keys())}')
            target = getattr(target, first)
        prop = target.bl_rna.properties.get(name)
        if prop is None:
            names = [one.identifier for one in target.bl_rna.properties if not one.is_readonly and one.identifier != "rna_type"]
            raise Fix(f'{where or target.bl_rna.identifier} has no setting "{name}".{sy.near(name, names)} It has: {", ".join(names[:60])}.')
        sy.no_path(prop, name)
        try:
            if prop.type == "POINTER":
                kind = prop.fixed_type.identifier
                if value is None:
                    setattr(target, name, None)
                elif kind == "Object":
                    setattr(target, name, sy.obj(value))
                elif kind == "Collection":
                    setattr(target, name, sy.coll(value, make=False))
                elif kind == "Material":
                    setattr(target, name, sy.mat(value))
                elif kind == "Texture":
                    setattr(target, name, bpy.data.textures.get(value) or bpy.data.textures.new(value, "CLOUDS"))
                elif isinstance(value, dict):
                    put_settings(getattr(target, name), value)
                else:
                    raise Fix(f'"{name}" takes a {kind}.')
            elif prop.type == "ENUM" and prop.is_enum_flag:
                setattr(target, name, set(value if isinstance(value, (list, tuple)) else [value]))
            elif prop.type == "FLOAT" and prop.subtype in {"COLOR", "COLOR_GAMMA"}:
                setattr(target, name, sy.colour(value)[: prop.array_length])
            elif prop.type == "INT" and isinstance(value, float):
                setattr(target, name, int(round(value)))
            else:
                setattr(target, name, value)
        except Fix:
            raise
        except (TypeError, ValueError, AttributeError) as err:
            text = str(err).split(":")[-1].strip()
            if prop.type == "ENUM":
                with contextlib.suppress(Exception):
                    text = "it is one of " + ", ".join(item.identifier for item in prop.enum_items)
            raise Fix(f'"{name}" cannot be {value!r}: {text}.')


# ---- an agent's own script ----

@op("run", changes=True)
def run(args):
    code = args.get("code")
    if not code and args.get("path"):
        with open(args["path"], encoding="utf-8") as file:
            code = file.read()
    if not code:
        raise Fix("Give the code, or the path of a script.")
    space = sy.NAMESPACE
    if args.get("fresh"):
        space.clear()
    import numpy
    import random
    space.update(bpy=bpy, bmesh=bmesh, math=math, Vector=Vector, Matrix=Matrix, np=numpy, random=random, sy=sy, D=bpy.data, C=bpy.context, __name__="__switchyard__")
    if args.get("args") is not None:
        space["args"] = args["args"]
    name = "<code>"
    linecache.cache[name] = (len(code), None, [line + "\n" for line in code.split("\n")], name)
    try:
        tree = ast.parse(code, name)
    except SyntaxError as err:
        raise Fix(f"Line {err.lineno}: {err.msg}\n    {(err.text or '').rstrip()}")
    last = None
    if tree.body and isinstance(tree.body[-1], ast.Expr):
        last = ast.Expression(tree.body.pop().value)
    out = io.StringIO()
    value, error = None, None
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out), sy.view3d():
        try:
            exec(compile(tree, name, "exec"), space)
            if last is not None:
                value = eval(compile(last, name, "eval"), space)
        except Exception as err:
            error = err
    text = out.getvalue().rstrip()
    limit = int(args.get("max_chars") or 6000)
    if len(text) > limit:
        text = text[: limit // 2] + f"\n… {len(text) - limit:,} characters left out …\n" + text[-limit // 2:]
    if error is not None:
        lines = []
        trace = error.__traceback__
        while trace:
            file, line, function = trace.tb_frame.f_code.co_filename, trace.tb_lineno, trace.tb_frame.f_code.co_name
            if file == name:
                lines.append(f"  line {line}{f' in {function}' if function != '<module>' else ''}: {linecache.getline(name, line).strip()}")
            elif lines and trace.tb_next is None:
                lines.append(f"  in {os.path.basename(file)} line {line}, {function}")
            trace = trace.tb_next
        raise Fix((text + "\n" if text else "") + sy.explain(error) + "\n" + "\n".join(lines))
    if value is not None:
        shown = repr(value)
        text += ("\n" if text else "") + "= " + (shown if len(shown) < 1500 else shown[:1500] + "…")
    return {"text": text or "Done; it printed nothing."}


# ---- files ----

@op("file_new", changes=True, resets=True)
def file_new(args):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    sy.forget()
    scene = bpy.context.scene
    scene.unit_settings.system = "METRIC"
    if args.get("fps"):
        scene.render.fps = int(args["fps"])
    settle()
    return {"text": "A new, empty scene (metres, no camera, no light)."}


def settle():
    """After another file came in: Blender's own settings start over."""
    prefs = bpy.context.preferences
    prefs.edit.undo_steps = 64
    prefs.edit.undo_memory_limit = 0
    prefs.filepaths.use_scripts_auto_execute = False
    see.use_gpu()


@op("file_open", changes=True, resets=True)
def file_open(args):
    path = args["path"]
    if not os.path.exists(path):
        raise Fix(f"There is no file {path}.")
    # Scripts inside a .blend are never run: a file from elsewhere could hold anything.
    bpy.ops.wm.open_mainfile(filepath=path, load_ui=False, use_scripts=False)
    sy.forget()
    settle()
    return see.scene({"limit": 60})


@op("file_save")
def file_save(args):
    path = args.get("path") or bpy.data.filepath
    if not path:
        raise Fix("Say where: the scene was never saved (path).")
    if not path.lower().endswith(".blend"):
        path += ".blend"
    os.makedirs(os.path.dirname(path), exist_ok=True)
    if args.get("pack"):
        bpy.ops.file.pack_all()
    lost = [image for image in bpy.data.images if image.source == "GENERATED" and image.is_dirty and image.users and not image.packed_file]
    for image in lost:
        # A picture that was only painted or baked in memory would be empty when the file is opened again.
        with contextlib.suppress(Exception):
            image.pack()
    squeeze = bool(args.get("compress", False))
    bpy.ops.wm.save_as_mainfile(filepath=path, copy=bool(args.get("copy")), relative_remap=True, compress=squeeze)
    if not args.get("copy"):
        # Pictures are named from where the file lies, so the folder can go to another computer.
        far = [image for image in bpy.data.images if image.source == "FILE" and image.filepath and not image.filepath.startswith("//") and not image.packed_file]
        for image in far:
            with contextlib.suppress(ValueError):  # on another drive there is no way from here to there
                image.filepath = bpy.path.relpath(image.filepath)
        if far:
            bpy.ops.wm.save_as_mainfile(filepath=path, relative_remap=True, compress=squeeze)
    return {"text": f"Saved {path} ({os.path.getsize(path) / 1e6:.1f} MB)." + (f" {len(lost)} pictures were only in memory and are now inside the file." if lost else "")}


@op("undo", changes=False)
def undo(args):
    steps = max(1, min(int(args.get("steps") or 1), 60))
    before = see.snapshot()
    done = 0
    for _ in range(steps):
        try:
            if bpy.ops.ed.redo() if args.get("redo") else bpy.ops.ed.undo():
                done += 1
        except RuntimeError:
            break
    sy.forget()
    lines = see.difference(before, see.snapshot())
    return {"text": f"{'Redid' if args.get('redo') else 'Took back'} {see.many(done, 'step')}." + ("\n" + "\n".join(lines) if lines else " Nothing in the scene is different.")}


FORMATS = {"glb": "gltf", "gltf": "gltf", "fbx": "fbx", "obj": "obj", "stl": "stl", "ply": "ply", "usd": "usd", "usdc": "usd", "usda": "usd", "usdz": "usd", "dae": "dae", "abc": "abc", "svg": "svg", "blend": "blend", "bvh": "bvh"}


@op("import", changes=True)
def bring_in(args):
    path = args["path"]
    if not os.path.exists(path):
        raise Fix(f"There is no file {path}.")
    kind = FORMATS.get(path.rsplit(".", 1)[-1].lower())
    before = set(bpy.data.objects)
    if kind == "blend":
        names = args.get("names")
        with bpy.data.libraries.load(path, link=bool(args.get("link"))) as (there, here):
            field = args.get("what") or "objects"
            if field not in {"objects", "collections", "materials", "node_groups", "actions", "images", "worlds"}:
                raise Fix("what is objects, collections, materials, node_groups, actions, images or worlds.")
            have = list(getattr(there, field))
            wanted = have if not names else [name for name in names if name in have]
            if not wanted:
                raise Fix(f"That file has no such {field}. It has: {', '.join(have[:60]) or 'none'}.")
            setattr(here, field, wanted)
        for one in getattr(here, field):
            if isinstance(one, bpy.types.Object):
                sy.coll(args.get("collection")).objects.link(one)
            elif isinstance(one, bpy.types.Collection):
                bpy.context.scene.collection.children.link(one)
        return {"text": f"{'Linked' if args.get('link') else 'Appended'} {field}: {', '.join(wanted[:40])}."}
    calls = {
        "gltf": lambda: bpy.ops.import_scene.gltf(filepath=path), "fbx": lambda: bpy.ops.import_scene.fbx(filepath=path), "obj": lambda: bpy.ops.wm.obj_import(filepath=path),
        "stl": lambda: bpy.ops.wm.stl_import(filepath=path), "ply": lambda: bpy.ops.wm.ply_import(filepath=path), "usd": lambda: bpy.ops.wm.usd_import(filepath=path),
        "dae": lambda: bpy.ops.wm.collada_import(filepath=path), "abc": lambda: bpy.ops.wm.alembic_import(filepath=path, as_background_job=False), "svg": lambda: bpy.ops.import_curve.svg(filepath=path), "bvh": lambda: bpy.ops.import_anim.bvh(filepath=path),
    }
    if kind not in calls:
        raise Fix(f"Blender's tools here read {', '.join(FORMATS)}. For a picture use blender_material (image) or blender_light (reference).")
    with sy.view3d():
        calls[kind]()
    new = [one for one in bpy.data.objects if one not in before]
    if args.get("collection"):
        target = sy.coll(args["collection"])
        for one in new:
            for old in list(one.users_collection):
                old.objects.unlink(one)
            target.objects.link(one)
    return {"text": f"Imported {see.many(len(new), 'object')}."}


@op("export")
def send_out(args):
    path = args["path"]
    kind = FORMATS.get(path.rsplit(".", 1)[-1].lower())
    chosen = sy.objs(args.get("names"), empty_ok=True)
    some = bool(chosen)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    moving = bool(args.get("animation", True))
    calls = {
        "gltf": lambda: bpy.ops.export_scene.gltf(filepath=path, export_format="GLB" if path.lower().endswith(".glb") else "GLTF_SEPARATE", use_selection=some, export_apply=not moving, export_animations=moving),
        "fbx": lambda: bpy.ops.export_scene.fbx(filepath=path, use_selection=some, path_mode="COPY", embed_textures=True, bake_anim=moving),
        "obj": lambda: bpy.ops.wm.obj_export(filepath=path, export_selected_objects=some, path_mode="COPY"),
        "stl": lambda: bpy.ops.wm.stl_export(filepath=path, export_selected_objects=some), "ply": lambda: bpy.ops.wm.ply_export(filepath=path, export_selected_objects=some),
        "usd": lambda: bpy.ops.wm.usd_export(filepath=path, selected_objects_only=some, export_animation=moving), "dae": lambda: bpy.ops.wm.collada_export(filepath=path, selected=some), "abc": lambda: bpy.ops.wm.alembic_export(filepath=path, selected=some, as_background_job=False),
    }
    if kind not in calls:
        raise Fix(f"Blender's tools here write {', '.join(calls)} (the ending of the file's name decides).")
    with (sy.acting(chosen) if some else sy.view3d()):
        calls[kind]()
    if not os.path.exists(path):
        raise Fix("Blender wrote no file; blender with action log shows what it said.")
    return {"text": f"Exported {see.many(len(chosen), 'object') if some else 'the scene'} to {path} ({os.path.getsize(path) / 1e6:.2f} MB)."}


@op("pack", changes=True)
def pack(args):
    folder = args.get("folder")
    if folder:
        os.makedirs(folder, exist_ok=True)
        done = []
        for image in bpy.data.images:
            if image.type != "IMAGE" or image.source not in {"FILE", "GENERATED"} or not image.has_data and not image.packed_file and image.source == "GENERATED":
                continue
            ending = {"JPEG": "jpg", "OPEN_EXR": "exr", "HDR": "hdr"}.get(image.file_format, "png")
            target = os.path.join(folder, f"{bpy.path.clean_name(os.path.splitext(image.name)[0])}.{ending}")
            image.save(filepath=target)
            if image.packed_file:
                image.unpack(method="REMOVE")
            image.source = "FILE"
            image.filepath = target
            with contextlib.suppress(Exception):
                if bpy.data.filepath:
                    image.filepath = bpy.path.relpath(target)
            done.append(os.path.basename(target))
        return {"text": f"{see.many(len(done), 'picture')} written to {folder}: {', '.join(done[:40])}. Save the file to keep the paths."}
    bpy.ops.file.pack_all()
    return {"text": f"{sum(1 for image in bpy.data.images if image.packed_file)} pictures are inside the file now."}


@op("purge", changes=True)
def purge(_args):
    count = 0
    for _ in range(4):
        before = sum(len(getattr(bpy.data, field)) for field in ("meshes", "materials", "images", "node_groups", "textures", "curves", "armatures", "actions", "particles"))
        bpy.ops.outliner.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)
        after = sum(len(getattr(bpy.data, field)) for field in ("meshes", "materials", "images", "node_groups", "textures", "curves", "armatures", "actions", "particles"))
        count += before - after
        if before == after:
            break
    return {"text": f"Removed {count} data blocks nothing used."}


# ---- objects ----

ADD = ["cube", "sphere", "icosphere", "cylinder", "cone", "torus", "plane", "circle", "grid", "monkey", "empty", "text", "curve", "camera", "light", "metaball", "lattice", "instance"]


def place(one, args):
    if args.get("rotation") is not None:
        one.rotation_mode = "XYZ"
        one.rotation_euler = [math.radians(value) for value in args["rotation"]]
    if args.get("scale") is not None:
        one.scale = [args["scale"]] * 3 if isinstance(args["scale"], (int, float)) else args["scale"]
    if args.get("location") is not None:
        one.location = args["location"]
    if args.get("move") is not None:
        one.location = Vector(one.location) + Vector(args["move"])


def add(args):
    kind = choose(args.get("kind"), ADD, "kind")
    name = args.get("name") or kind.capitalize()
    size = args.get("size") or 1
    size = [size] * 3 if isinstance(size, (int, float)) else list(size) + [1] * (3 - len(size))
    count = args.get("segments")
    bm = bmesh.new()
    try:
        if kind in {"cube", "sphere", "icosphere", "cylinder", "cone", "plane", "circle", "grid", "monkey"}:
            grow = Matrix.Diagonal((size[0], size[1], size[2], 1))
            sy.uv_of(bm)  # there before the shape is: Blender lays out UVs only into a map it finds
            if kind == "cube":
                bmesh.ops.create_cube(bm, size=1, matrix=grow, calc_uvs=True)
            elif kind == "sphere":
                bmesh.ops.create_uvsphere(bm, u_segments=count or 48, v_segments=(count or 48) // 2, radius=0.5, matrix=grow, calc_uvs=True)
            elif kind == "icosphere":
                bmesh.ops.create_icosphere(bm, subdivisions=min(count or 4, 7), radius=0.5, matrix=grow, calc_uvs=True)
            elif kind in {"cylinder", "cone"}:
                bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=count or 32, radius1=0.5, radius2=0.5 if kind == "cylinder" else 0, depth=1, matrix=grow, calc_uvs=True)
            elif kind == "circle":
                bmesh.ops.create_circle(bm, cap_ends=bool(args.get("fill", True)), segments=count or 32, radius=0.5, matrix=grow, calc_uvs=True)
            elif kind == "monkey":
                bmesh.ops.create_monkey(bm, matrix=grow @ Matrix.Scale(1 / 2.734, 4), calc_uvs=True)
            else:
                cuts = (count or (1 if kind == "plane" else 10))
                bmesh.ops.create_grid(bm, x_segments=cuts, y_segments=cuts, size=0.5, matrix=grow, calc_uvs=True)
            data = bpy.data.meshes.new(name)
            bm.to_mesh(data)
            made = sy.fresh(name, data, bool(args.get("replace")))
            if kind in {"sphere", "icosphere", "cylinder", "cone", "monkey"}:
                sy.shade(made, 40)
        elif kind == "torus":
            thick = args.get("thickness") or 0.12
            made = sy.tube(name, [(size[0] / 2 * math.cos(2 * math.pi * i / 64), size[1] / 2 * math.sin(2 * math.pi * i / 64), 0) for i in range(64)], thick / 2, count or 16, closed=True)
        elif kind == "text":
            data = bpy.data.curves.new(name, "FONT")
            data.body = args.get("text") or name
            data.size = size[0]
            data.extrude = args.get("depth") or 0
            data.align_x, data.align_y = "CENTER", "CENTER"
            if args.get("font"):
                data.font = bpy.data.fonts.load(args["font"], check_existing=True)
            made = sy.fresh(name, data, bool(args.get("replace")))
        elif kind == "curve":
            points = need(args, "points")[0]
            data = bpy.data.curves.new(name, "CURVE")
            data.dimensions = "3D"
            data.bevel_depth = args.get("thickness") or 0
            data.bevel_resolution = 3
            spline = data.splines.new("NURBS" if args.get("smooth", True) else "POLY")
            spline.points.add(len(points) - 1)
            for point, given in zip(spline.points, points):
                point.co = (*given[:3], 1)
            spline.use_endpoint_u = True
            spline.use_cyclic_u = bool(args.get("closed"))
            made = sy.fresh(name, data, bool(args.get("replace")))
        elif kind == "camera":
            data = bpy.data.cameras.new(name)
            made = sy.fresh(name, data, bool(args.get("replace")))
            if bpy.context.scene.camera is None:
                bpy.context.scene.camera = made
        elif kind == "light":
            data = bpy.data.lights.new(name, (args.get("light") or "area").upper())
            made = sy.fresh(name, data, bool(args.get("replace")))
        elif kind == "metaball":
            data = bpy.data.metaballs.new(name)
            data.resolution = data.render_resolution = args.get("resolution") or 0.08
            for x, y, z, radius in need(args, "points")[0]:
                ball = data.elements.new()
                ball.co, ball.radius = (x, y, z), radius
            made = sy.fresh(name, data, bool(args.get("replace")))
        elif kind == "lattice":
            data = bpy.data.lattices.new(name)
            made = sy.fresh(name, data, bool(args.get("replace")))
            made.scale = size
        elif kind == "instance":
            made = sy.fresh(name, None, bool(args.get("replace")))
            made.instance_type = "COLLECTION"
            made.instance_collection = sy.coll(need(args, "of")[0], make=False)
        else:
            made = sy.fresh(name, None, bool(args.get("replace")))
            made.empty_display_size = size[0] / 2
            made.empty_display_type = args.get("display") or "PLAIN_AXES"
    finally:
        bm.free()
    sy.put(made, args.get("collection"))
    place(made, args)
    if args.get("parent"):
        sy.attach(made, sy.obj(args["parent"]))
    if args.get("material"):
        sy.assign(made, args["material"])
    if args.get("settings"):
        put_settings(made.data or made, args["settings"])
    bpy.context.view_layer.update()
    return f"Added {see.line_of(made)}"


@op("object_do", changes=True)
def object_do(args):
    done = []
    steps = args.get("steps") or [args]
    for number, step in enumerate(steps):
        try:
            done.append(one_object_step(step))
        except Fix as err:
            raise Fix(f"Step {number + 1} ({step.get('action')}): {err}" if len(steps) > 1 else str(err))
    return {"text": "\n".join(text for text in done if text)}


OBJECT_ACTIONS = ["add", "set", "duplicate", "array", "scatter", "delete", "join", "separate", "parent", "unparent", "apply", "origin", "align", "drop", "shade", "convert", "collection", "constraint", "make_real"]


def one_object_step(args):
    action = choose(args.get("action"), OBJECT_ACTIONS, "action")
    if action == "add":
        return add(args)
    scene = bpy.context.scene
    if action == "make_real":
        with sy.acting(sy.objs(args.get("name"))):
            bpy.ops.object.duplicates_make_real(use_base_parent=False, use_hierarchy=False)
        return "Instances are objects of their own now."
    chosen = sy.objs(args.get("name"))
    names = ", ".join(one.name for one in chosen[:6]) + ("…" if len(chosen) > 6 else "")
    if action == "set":
        for one in chosen:
            place(one, args)
            if args.get("dimensions") is not None:
                bpy.context.view_layer.update()
                want = args["dimensions"]
                now = one.dimensions.copy()
                one.scale = [one.scale[i] * (want[i] / now[i] if want[i] and now[i] > 1e-9 else 1) for i in range(3)]
            if args.get("visible") is not None:
                one.hide_set(not args["visible"])
                one.hide_render = not args["visible"]
            if args.get("look_at") is not None:
                target = args["look_at"]
                sy.look_at(one, sy.obj(target).matrix_world.translation if isinstance(target, str) else target)
            if args.get("settings"):
                put_settings(one, args["settings"])
            if args.get("data"):
                put_settings(one.data, args["data"])
            if args.get("collection"):
                target = sy.coll(args["collection"])
                for old in list(one.users_collection):
                    old.objects.unlink(one)
                target.objects.link(one)
        if args.get("new_name"):
            chosen[0].name = args["new_name"]
            if chosen[0].data and chosen[0].data.users == 1:
                chosen[0].data.name = args["new_name"]
        bpy.context.view_layer.update()
        return "\n".join(see.line_of(one) for one in chosen[:8])
    if action in {"duplicate", "array"}:
        count = int(args.get("count") or 1)
        made = []
        for one in chosen:
            for i in range(1, count + 1):
                copy = one.copy()
                if one.data and not args.get("linked", action == "array"):
                    copy.data = one.data.copy()
                for home in one.users_collection:
                    home.objects.link(copy)
                if args.get("new_name") and len(chosen) == 1:
                    copy.name = args["new_name"] if count == 1 else f"{args['new_name']}.{i:03d}"
                around = args.get("around")
                if around:
                    # A ring: turned about a point and an axis, the original being the first of them.
                    centre = Vector(around.get("center") or (0, 0, 0))
                    turn = Matrix.Translation(centre) @ Matrix.Rotation(math.radians(float(around.get("angle") or 360 / (count + 1)) * i), 4, (around.get("axis") or "Z").upper()) @ Matrix.Translation(-centre)
                    copy.matrix_world = turn @ one.matrix_world
                elif args.get("offset"):
                    copy.location = one.location + Vector(args["offset"]) * i
                else:
                    place(copy, args)
                made.append(copy)
        return f"Made {see.many(len(made), 'copy').replace('copys', 'copies')} of {names}: {', '.join(one.name for one in made[:8])}{'…' if len(made) > 8 else ''}"
    if action == "scatter":
        import random
        rng = random.Random(int(args.get("seed") or 1))
        ground = sy.obj(need(args, "on")[0])
        graph = bpy.context.evaluated_depsgraph_get()
        shown = ground.evaluated_get(graph)
        data = shown.to_mesh()
        data.calc_loop_triangles()
        triangles, total = [], 0.0
        where = args.get("where")
        code = sy.expression(where, {"x", "y", "z", "nx", "ny", "nz"}) if where else None
        for triangle in data.loop_triangles:
            corners = [shown.matrix_world @ data.vertices[i].co for i in triangle.vertices]
            normal = (corners[1] - corners[0]).cross(corners[2] - corners[0])
            area = normal.length / 2
            if area < 1e-12:
                continue
            total += area
            triangles.append((total, corners, normal.normalized()))
        shown.to_mesh_clear()
        import bisect
        ends = [entry[0] for entry in triangles]
        home = sy.coll(args.get("collection") or f"{chosen[0].name} scattered")
        count, made, tries = int(args.get("count") or 50), 0, 0
        spread, low, high = float(args.get("distance") or 0), *(args.get("sizes") or (0.8, 1.2))
        spots = []
        while made < count and tries < count * 40:
            tries += 1
            _, corners, normal = triangles[bisect.bisect_left(ends, rng.random() * total)]
            a, b = rng.random(), rng.random()
            if a + b > 1:
                a, b = 1 - a, 1 - b
            spot = corners[0] + (corners[1] - corners[0]) * a + (corners[2] - corners[0]) * b
            if code and not eval(code, {**sy._CALLS, "pi": math.pi, "__builtins__": {}, "x": spot.x, "y": spot.y, "z": spot.z, "nx": normal.x, "ny": normal.y, "nz": normal.z}):
                continue
            if spread and any((spot - other).length < spread for other in spots):
                continue
            spots.append(spot)
            source = rng.choice(chosen)
            copy = source.copy()
            home.objects.link(copy)
            up = normal.to_track_quat("Z", "Y").to_matrix().to_4x4() if args.get("follow_surface") else Matrix.Identity(4)
            size = rng.uniform(low, high)
            copy.matrix_world = Matrix.Translation(spot) @ up @ Matrix.Rotation(rng.uniform(0, 2 * math.pi), 4, "Z") @ Matrix.Diagonal((*(value * size for value in source.matrix_world.to_scale()), 1))
            made += 1
        return f"Scattered {made} copies of {names} on {ground.name}, in collection {home.name}." + (f" {count - made} did not fit." if made < count else "")
    if action == "delete":
        if args.get("children"):
            chosen = list(dict.fromkeys(chosen + [child for one in chosen for child in one.children_recursive]))
        count = len(chosen)
        sy.remove(chosen)
        return f"Deleted {see.many(count, 'object')}: {names}"
    if action == "join":
        made = sy.join(chosen, args.get("new_name") or chosen[0].name)
        return f"Joined into {see.line_of(made)}"
    if action == "separate":
        by = choose(args.get("by") or "loose", ["loose", "material"], "by")
        before = set(bpy.data.objects)
        with sy.acting(chosen, "EDIT"):
            bpy.ops.mesh.select_all(action="SELECT")
            bpy.ops.mesh.separate(type=by.upper())
        return f"{names} is now {len(set(bpy.data.objects) - before) + len(chosen)} objects."
    if action == "parent":
        parent = sy.obj(need(args, "to")[0])
        for one in chosen:
            if one != parent:
                if args.get("bone"):
                    if args["bone"] not in parent.pose.bones:
                        raise Fix(f'{parent.name} has no bone "{args["bone"]}".{sy.near(args["bone"], parent.pose.bones.keys())}')
                    world = one.matrix_world.copy()
                    one.parent, one.parent_type, one.parent_bone = parent, "BONE", args["bone"]
                    bpy.context.view_layer.update()
                    one.matrix_world = world
                else:
                    sy.attach(one, parent)
        return f"{names} now {'follow' if len(chosen) > 1 else 'follows'} {parent.name}{' bone ' + args['bone'] if args.get('bone') else ''}."
    if action == "unparent":
        for one in chosen:
            world = one.matrix_world.copy()
            one.parent = None
            one.matrix_world = world
        return f"{names}: no parent any more, in the same place."
    if action == "apply":
        what = args.get("what") or ["rotation", "scale"]
        what = [what] if isinstance(what, str) else what
        if "modifiers" in what or "all" in what:
            for one in chosen:
                if one.modifiers:
                    sy.apply(one)
        parts = {"location", "rotation", "scale"} if "all" in what else set(what) & {"location", "rotation", "scale"}
        if parts:
            for one in chosen:
                if one.data and one.data.users > 1:
                    one.data = one.data.copy()
            with sy.acting(chosen):
                bpy.ops.object.transform_apply(location="location" in parts, rotation="rotation" in parts, scale="scale" in parts)
        return f"Applied {', '.join(what)} on {names}."
    if action == "origin":
        to = args.get("to") or "center"
        for one in chosen:
            low, high = sy.bounds([one])
            spots = {"center": (low + high) / 2, "bottom": Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, low.z)), "top": Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, high.z)), "world": Vector((0, 0, 0))}
            spot = spots.get(to) if isinstance(to, str) else Vector(to)
            if spot is None:
                raise Fix("to is center, bottom, top, world or a point [x, y, z].")
            if one.type != "MESH":
                raise Fix(f"{one.name} is no mesh.")
            local = one.matrix_world.inverted() @ spot
            one.data.transform(Matrix.Translation(-local))
            children = [(child, child.matrix_world.copy()) for child in one.children]
            one.matrix_world = one.matrix_world @ Matrix.Translation(local)
            bpy.context.view_layer.update()
            for child, world in children:
                child.matrix_world = world
        return f"The origin of {names} is at its {to}." if isinstance(to, str) else f"The origin of {names} is at {see.short(to)}."
    if action in {"align", "drop"}:
        if action == "drop":
            # Lets things stand on what is under them (or on z = 0).
            graph = bpy.context.evaluated_depsgraph_get()
            for one in chosen:
                low, high = sy.bounds([one])
                centre = (low + high) / 2
                hidden = [(part, part.hide_get()) for part in [one, *one.children_recursive]]
                for part, _ in hidden:
                    part.hide_set(True)
                bpy.context.view_layer.update()
                hit, spot, *_ = scene.ray_cast(bpy.context.evaluated_depsgraph_get(), Vector((centre.x, centre.y, low.z + 1e-3 + (high.z - low.z) * 0.5)), Vector((0, 0, -1)))
                for part, was in hidden:
                    part.hide_set(was)
                one.location.z += (spot.z if hit else 0) - low.z
                bpy.context.view_layer.update()
            return f"{names} {'stand' if len(chosen) > 1 else 'stands'} on what is below."
        to = sy.obj(need(args, "to")[0])
        axes = (args.get("axes") or "xyz").lower()
        side = args.get("side") or "center"
        low, high = sy.bounds([to])
        for one in chosen:
            a, b = sy.bounds([one])
            for i, axis in enumerate("xyz"):
                if axis in axes:
                    move = {"center": (low[i] + high[i] - a[i] - b[i]) / 2, "min": low[i] - a[i], "max": high[i] - b[i], "after": high[i] - a[i], "before": low[i] - b[i]}[choose(side, ["center", "min", "max", "after", "before"], "side")]
                    one.location[i] += move
            bpy.context.view_layer.update()
        return f"{names} aligned to {to.name} ({side} on {axes})."
    if action == "shade":
        for one in chosen:
            if one.type == "MESH":
                sy.shade(one, args.get("angle") if args.get("angle") is not None else args.get("smooth", True))
        return f"Shading of {names}: {'smooth, edges sharper than ' + str(args['angle']) + ' degrees kept' if args.get('angle') is not None else 'smooth' if args.get('smooth', True) else 'flat'}."
    if action == "convert":
        with sy.acting(chosen):
            bpy.ops.object.convert(target=(args.get("to") or "MESH").upper())
        return f"{names} converted to {args.get('to') or 'mesh'}."
    if action == "collection":
        target = sy.coll(need(args, "to")[0])
        for one in chosen:
            for old in list(one.users_collection):
                old.objects.unlink(one)
            target.objects.link(one)
        return f"{names} moved to collection {target.name}."
    if action == "constraint":
        kind = need(args, "kind")[0].upper()
        for one in chosen:
            try:
                con = one.constraints.new(kind)
            except TypeError:
                raise Fix(f'There is no constraint "{kind}". For example COPY_LOCATION, TRACK_TO, DAMPED_TRACK, CHILD_OF, FOLLOW_PATH, LIMIT_ROTATION.')
            put_settings(con, args.get("settings"), kind)
        return f"{names}: {kind} added."


# ---- meshes ----

MESH_ACTIONS = ["make", "lathe", "tube", "rope", "plate", "box", "sheet", "extrude", "inset", "bevel", "subdivide", "delete", "dissolve", "move", "scale", "rotate", "flatten", "bridge", "fill", "merge", "normals", "mirror", "cut", "boolean", "remesh", "decimate", "smooth", "solidify", "split", "sharp", "group", "displace"]


@op("mesh_do", changes=True)
def mesh_do(args):
    done = []
    steps = args.get("steps") or [args]
    for number, step in enumerate(steps):
        if "name" not in step and args.get("name"):
            step = {**step, "name": args["name"]}
        try:
            done.append(one_mesh_step(step))
        except Fix as err:
            raise Fix(f"Step {number + 1} ({step.get('action')}): {err}" if len(steps) > 1 else str(err))
    return {"text": "\n".join(done)}


def where_of(args):
    return {"collection": args.get("collection"), "parent": args.get("parent"), "at": args.get("location"), "rotation": args.get("rotation"), "scale": args.get("scale"), "material": args.get("material")}


def one_mesh_step(args):
    action = choose(args.get("action"), MESH_ACTIONS, "action")
    name = need(args, "name")[0]
    if action in {"make", "lathe", "tube", "rope", "plate", "box", "sheet"}:
        place_it = where_of(args)
        if action == "make":
            made = sy.mesh(name, need(args, "verts")[0], args.get("faces") or [], args.get("edges") or [], smooth=args.get("smooth", False), **place_it)
            if args.get("faces") and not made.data.uv_layers:
                sy.uv_box(made)
        elif action == "lathe":
            made = sy.lathe(name, need(args, "profile")[0], int(args.get("segments") or 48), float(args.get("angle") or 360), args.get("smooth", 35), int(args.get("round") or 0), **place_it)
        elif action == "tube":
            points = need(args, "points")[0]
            if args.get("smooth", True) and len(points) > 2:
                points = sy.smooth_line(points, count=args.get("count"), closed=bool(args.get("closed")))
            made = sy.tube(name, points, args.get("radius") or 0.05, int(args.get("segments") or 12), closed=bool(args.get("closed")), **place_it)
        elif action == "rope":
            made = sy.rope(name, need(args, "points")[0], args.get("radius") or 0.02, int(args.get("strands") or 3), args.get("pitch"), closed=bool(args.get("closed")), **place_it)
        elif action == "plate":
            made = sy.plate(name, need(args, "outline")[0], float(args.get("depth") or 0.1), args.get("holes") or (), float(args.get("bevel") or 0), **place_it)
        elif action == "box":
            size = args.get("size") or 1
            made = sy.box(name, [size] * 3 if isinstance(size, (int, float)) else size, float(args.get("bevel") or 0), **place_it)
        else:
            size = args.get("size") or [1, 1]
            cuts = args.get("cuts") or [20, 20]
            made = sy.sheet(name, size[0], size[1], cuts[0], cuts[1], args.get("plane") or "XZ", **place_it)
        bpy.context.view_layer.update()
        return f"Made {see.line_of(made)}"
    target = sy.obj(name, "MESH")
    if target.data.users > 1:
        target.data = target.data.copy()
    of, where = args.get("of"), args.get("where")
    amount = args.get("amount")
    if action == "boolean":
        cutter = sy.obj(need(args, "with")[0], "MESH")
        mod = target.modifiers.new("sy_boolean", "BOOLEAN")
        mod.object, mod.operation, mod.solver = cutter, (args.get("operation") or "difference").upper(), "EXACT"
        faces = len(target.data.polygons)
        sy.apply(target, "sy_boolean")
        if not args.get("keep"):
            sy.remove(cutter)
        if len(target.data.polygons) == 0:
            raise Fix("Nothing is left of it. Do the two shapes overlap, and are both closed with their normals outwards?")
        return f"{args.get('operation') or 'difference'} with {need(args, 'with')[0]}: {faces:,} -> {len(target.data.polygons):,} faces"
    if action in {"remesh", "decimate", "solidify", "displace"}:
        if action == "remesh":
            mod = target.modifiers.new("sy_step", "REMESH")
            mod.mode, mod.voxel_size, mod.use_smooth_shade = "VOXEL", amount or max(target.dimensions) / 80, True
        elif action == "decimate":
            mod = target.modifiers.new("sy_step", "DECIMATE")
            mod.ratio = amount or 0.5
        elif action == "solidify":
            mod = target.modifiers.new("sy_step", "SOLIDIFY")
            mod.thickness, mod.offset, mod.use_even_offset = amount or 0.01, args.get("offset", -1), True
        else:
            texture = bpy.data.textures.new("sy_step", args.get("pattern", "CLOUDS").upper())
            with contextlib.suppress(Exception):
                texture.noise_scale = args.get("size") or max(target.dimensions) / 5
            mod = target.modifiers.new("sy_step", "DISPLACE")
            mod.texture, mod.strength, mod.mid_level = texture, amount or max(target.dimensions) / 50, 0.5
            if where:
                sy.group(target, "sy_step", where)
                mod.vertex_group = "sy_step"
        faces = len(target.data.polygons)
        sy.apply(target, "sy_step")
        if "sy_step" in target.vertex_groups:
            target.vertex_groups.remove(target.vertex_groups["sy_step"])
        return f"{action}: {faces:,} -> {len(target.data.polygons):,} faces"
    if action == "group":
        found, count = sy.group(target, need(args, "group")[0], where, args.get("weight", 1.0))
        return f"Vertex group {found.name}: {count:,} verts"
    with sy.editing(target) as bm:
        default = {"bevel": "edges", "bridge": "edges", "fill": "edges", "merge": "verts", "smooth": "verts", "sharp": "edges", "subdivide": "edges", "dissolve": "edges"}.get(action, "faces")
        of = of or default
        if action == "cut":
            point, normal = Vector(args.get("point") or (0, 0, 0)), Vector(need(args, "normal")[0])
            result = bmesh.ops.bisect_plane(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], dist=1e-6, plane_co=point, plane_no=normal, clear_outer=bool(args.get("clear")), clear_inner=False)
            if args.get("clear") and args.get("cap", True):
                edges = [item for item in result["geom_cut"] if isinstance(item, bmesh.types.BMEdge)]
                bmesh.ops.triangle_fill(bm, edges=edges, use_dissolve=True)
            return f"cut: {len(bm.faces):,} faces now"
        if action == "mirror":
            axis = (args.get("axis") or "x").lower()
            bmesh.ops.mirror(bm, geom=bm.verts[:] + bm.edges[:] + bm.faces[:], merge_dist=args.get("distance") or 1e-4, axis=axis.upper(), mirror_u=False)
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            return f"mirrored over {axis}: {len(bm.faces):,} faces now"
        if action == "normals":
            if args.get("flip"):
                bmesh.ops.reverse_faces(bm, faces=sy.pick(target, bm, "faces", where))
                return "normals flipped"
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
            return "normals look outwards"
        chosen = sy.pick(target, bm, of, where)
        if not chosen:
            raise Fix(f'No {of} of {target.name} fit "{where}". blender with action object shows its size; x, y, z are inside the object.')
        count = f"{len(chosen):,} {of}"
        if action == "extrude":
            faces = chosen if of == "faces" else None
            if faces is None:
                raise Fix("extrude takes faces.")
            if args.get("individual"):
                made = bmesh.ops.extrude_discrete_faces(bm, faces=faces)["faces"]
                for face in made:
                    normal = face.normal.copy()
                    for vert in face.verts:
                        vert.co += normal * (amount or 0)
            else:
                normal = sum((face.normal * face.calc_area() for face in faces), Vector())
                result = bmesh.ops.extrude_face_region(bm, geom=faces)
                made = [item for item in result["geom"] if isinstance(item, bmesh.types.BMFace)]
                move = Vector(args["move"]) if args.get("move") else normal.normalized() * (amount or 0)
                bmesh.ops.translate(bm, verts=[item for item in result["geom"] if isinstance(item, bmesh.types.BMVert)], vec=move)
                bmesh.ops.delete(bm, geom=[face for face in faces if face.is_valid], context="FACES")
            if args.get("taper"):
                verts = {vert for face in made for vert in face.verts}
                centre = sum((vert.co for vert in verts), Vector()) / len(verts)
                for vert in verts:
                    vert.co = centre + (vert.co - centre) * args["taper"]
        elif action == "inset":
            if args.get("individual"):
                bmesh.ops.inset_individual(bm, faces=chosen, thickness=amount or 0.02, depth=args.get("depth") or 0)
            else:
                bmesh.ops.inset_region(bm, faces=chosen, thickness=amount or 0.02, depth=args.get("depth") or 0, use_even_offset=True)
        elif action == "bevel":
            bmesh.ops.bevel(bm, geom=chosen, offset=amount or 0.01, segments=int(args.get("segments") or 2), profile=args.get("profile") or 0.5, affect="VERTICES" if of == "verts" else "EDGES", clamp_overlap=True)
        elif action == "subdivide":
            edges = chosen if of == "edges" else list({edge for item in chosen for edge in (item.edges if of == "faces" else item.link_edges)})
            bmesh.ops.subdivide_edges(bm, edges=edges, cuts=int(args.get("count") or 1), smooth=args.get("smooth") or 0, use_grid_fill=True)
        elif action == "delete":
            bmesh.ops.delete(bm, geom=chosen, context={"faces": "FACES", "edges": "EDGES", "verts": "VERTS"}[of])
        elif action == "dissolve":
            if of == "faces":
                bmesh.ops.dissolve_faces(bm, faces=chosen)
            elif of == "edges":
                bmesh.ops.dissolve_edges(bm, edges=chosen, use_verts=True)
            else:
                bmesh.ops.dissolve_verts(bm, verts=chosen)
        elif action in {"move", "scale", "rotate", "flatten"}:
            verts = chosen if of == "verts" else list({vert for item in chosen for vert in item.verts})
            centre = Vector(args["point"]) if args.get("point") else sum((vert.co for vert in verts), Vector()) / len(verts)
            if action == "move":
                along = Vector(args["move"]) if args.get("move") else None
                for vert in verts:
                    vert.co += along if along is not None else vert.normal * (amount or 0)
            elif action == "scale":
                factor = args.get("factor") or amount or 1
                factor = Vector([factor] * 3 if isinstance(factor, (int, float)) else factor)
                for vert in verts:
                    vert.co = centre + (vert.co - centre) * factor
            elif action == "rotate":
                bmesh.ops.rotate(bm, verts=verts, cent=centre, matrix=Matrix.Rotation(math.radians(args.get("angle") or 0), 3, (args.get("axis") or "z").upper()))
            else:
                axis = "xyz".index((args.get("axis") or "z").lower())
                level = args["amount"] if amount is not None else centre[axis]
                for vert in verts:
                    vert.co[axis] = level
        elif action == "bridge":
            bmesh.ops.bridge_loops(bm, edges=chosen)
        elif action == "fill":
            bmesh.ops.holes_fill(bm, edges=chosen, sides=int(args.get("sides") or 0))
        elif action == "merge":
            before = len(bm.verts)
            bmesh.ops.remove_doubles(bm, verts=chosen, dist=amount or 1e-4)
            count = f"{before - len(bm.verts):,} verts merged"
        elif action == "smooth":
            for _ in range(int(args.get("count") or 5)):
                bmesh.ops.smooth_vert(bm, verts=chosen, factor=amount or 0.5, use_axis_x=True, use_axis_y=True, use_axis_z=True)
        elif action == "split":
            bmesh.ops.split_edges(bm, edges=chosen if of == "edges" else [edge for face in chosen for edge in face.edges])
        elif action == "sharp":
            for edge in chosen:
                edge.smooth = bool(args.get("clear"))
    if action in {"extrude", "bridge", "fill"} and not args.get("keep_normals"):
        sy.outward(target)
    return f"{action}: {count}; {target.name} has {len(target.data.polygons):,} faces"


# ---- modifiers ----

@op("modifier", changes=True)
def modifier(args):
    action = choose(args.get("action") or "add", ["add", "set", "apply", "remove", "move"], "action")
    chosen = sy.objs(args.get("name"))
    text = []
    for one in chosen:
        if action == "add":
            kind = need(args, "type")[0].upper()
            kinds = [item.identifier for item in bpy.types.Modifier.bl_rna.properties["type"].enum_items]
            choose(kind, kinds, "type")
            mod = one.modifiers.new(args.get("modifier") or kind.replace("_", " ").title(), kind)
            if mod is None:
                raise Fix(f"A {one.type.lower()} cannot have the modifier {kind}.")
            if kind == "NODES" and args.get("group"):
                mod.node_group = bpy.data.node_groups.get(args["group"])
            put_settings(mod, args.get("settings"), kind)
            if args.get("position") is not None:
                one.modifiers.move(len(one.modifiers) - 1, int(args["position"]))
        elif action == "apply":
            sy.apply(one, args.get("modifier"))
            text.append(f"{one.name}: applied {args.get('modifier') or 'all modifiers'}; {len(one.data.polygons) if one.type == 'MESH' else 0:,} faces now")
            continue
        else:
            mod = one.modifiers.get(need(args, "modifier")[0])
            if mod is None:
                raise Fix(f'"{one.name}" has no modifier "{args["modifier"]}".{sy.near(args["modifier"], one.modifiers.keys())}')
            if action == "remove":
                one.modifiers.remove(mod)
                text.append(f"{one.name}: removed")
                continue
            if action == "move":
                one.modifiers.move(one.modifiers.find(mod.name), int(args.get("position") or 0))
            else:
                put_settings(mod, args.get("settings"), mod.type)
        bpy.context.view_layer.update()
        faces = f"; shown with {len(one.evaluated_get(bpy.context.evaluated_depsgraph_get()).data.polygons):,} faces" if one.type == "MESH" else ""
        text.append(f"{one.name}: {', '.join(f'{m.name} ({m.type})' for m in one.modifiers)}{faces}")
    return {"text": "\n".join(text)}


# ---- UV maps ----

@op("uv", changes=True)
def uv(args):
    action = choose(args.get("action") or "unwrap", ["unwrap", "seams", "pack", "density", "transform"], "action")
    chosen = sy.objs(args.get("name"), "MESH")
    if not chosen:
        raise Fix("None of these is a mesh.")
    where = args.get("where")
    text = []
    if action == "seams":
        for one in chosen:
            with sy.editing(one) as bm:
                edges = sy.pick(one, bm, "edges", where or f"angle > {float(args.get('angle') or 60)}")
                if args.get("fresh", True) and not args.get("clear"):
                    for edge in bm.edges:
                        edge.seam = False
                for edge in edges:
                    edge.seam = not args.get("clear")
                text.append(f"{one.name}: {see.many(len(edges), 'seam edge')}{' cleared' if args.get('clear') else ''}")
        return {"text": "\n".join(text)}
    if action == "unwrap":
        how = choose(args.get("method") or "smart", ["smart", "seams", "box", "cylinder", "sphere", "view", "lightmap", "slim"], "method")
        if args.get("map"):
            for one in chosen:
                layer = one.data.uv_layers.get(args["map"]) or one.data.uv_layers.new(name=args["map"])
                one.data.uv_layers.active = layer
        if how == "box":
            for one in chosen:
                faces = None
                if where:
                    bm = bmesh.new()
                    bm.from_mesh(one.data)
                    faces = [face.index for face in sy.pick(one, bm, "faces", where)]
                    bm.free()
                sy.uv_box(one, float(args.get("size") or 1), faces)
        else:
            margin = float(args.get("margin") if args.get("margin") is not None else 0.005)
            for one in chosen:
                if where:
                    with sy.editing(one) as bm:
                        inside = set(sy.pick(one, bm, "faces", where))
                        for face in bm.faces:
                            face.select = face in inside
            with sy.acting(chosen, "EDIT") as _:
                with sy.view3d():
                    bpy.context.tool_settings.mesh_select_mode = (False, False, True)
                    if not where:
                        bpy.ops.mesh.reveal(select=False)
                        bpy.ops.mesh.select_all(action="SELECT")
                    if how == "smart":
                        bpy.ops.uv.smart_project(angle_limit=math.radians(float(args.get("angle") or 66)), island_margin=margin, area_weight=0.0, correct_aspect=True, scale_to_bounds=False)
                    elif how in {"seams", "slim"}:
                        try:
                            bpy.ops.uv.unwrap(method="MINIMUM_STRETCH" if how == "slim" else "ANGLE_BASED", margin=margin)
                        except TypeError:
                            bpy.ops.uv.unwrap(method="ANGLE_BASED", margin=margin)
                    elif how == "cylinder":
                        bpy.ops.uv.cylinder_project(direction="ALIGN_TO_OBJECT", align="POLAR_ZX", correct_aspect=True, scale_to_bounds=bool(args.get("fit", True)))
                    elif how == "sphere":
                        bpy.ops.uv.sphere_project(direction="ALIGN_TO_OBJECT", align="POLAR_ZX", correct_aspect=True, scale_to_bounds=bool(args.get("fit", True)))
                    elif how == "lightmap":
                        bpy.ops.uv.lightmap_pack(PREF_CONTEXT="ALL_FACES", PREF_PACK_IN_ONE=len(chosen) > 1, PREF_MARGIN_DIV=0.2)
                    elif how == "view":
                        bpy.ops.uv.project_from_view(camera_bounds=False, correct_aspect=True, scale_to_bounds=True)
                    if args.get("pack", how in {"seams", "slim"}):
                        bpy.ops.uv.select_all(action="SELECT")
                        bpy.ops.uv.average_islands_scale()
                        bpy.ops.uv.pack_islands(margin=margin)
    elif action == "pack":
        with sy.acting(chosen, "EDIT"):
            bpy.ops.mesh.select_all(action="SELECT")
            bpy.ops.uv.select_all(action="SELECT")
            if args.get("average", True):
                bpy.ops.uv.average_islands_scale()
            bpy.ops.uv.pack_islands(margin=float(args.get("margin") or 0.005))
    else:
        for one in chosen:
            if not one.data.uv_layers.active:
                raise Fix(f"{one.name} has no UV map yet.")
            factor = 1.0
            if action == "density":
                report = see.uv_report(one)
                factor = float(need(args, "amount")[0]) / (report["density"] or 1)
            move, turn, size = args.get("move") or (0, 0), math.radians(args.get("rotate") or 0), args.get("scale") or 1
            size = [size, size] if isinstance(size, (int, float)) else size
            with sy.editing(one) as bm:
                layer = sy.uv_of(bm)
                for face in sy.pick(one, bm, "faces", where):
                    for loop in face.loops:
                        u, v = loop[layer].uv
                        if action == "density":
                            loop[layer].uv = (u * factor, v * factor)
                        else:
                            u, v = u * size[0], v * size[1]
                            loop[layer].uv = (u * math.cos(turn) - v * math.sin(turn) + move[0], u * math.sin(turn) + v * math.cos(turn) + move[1])
    for one in chosen:
        report = see.uv_report(one)
        text.append(f"{one.name}: {see.many(report['islands'], 'island')}, {report['used']:.0%} of the square used, overlap {report['overlap']:.0%}, {see.many(report['outside'], 'face')} outside, {report['density']:.3g} squares per metre, density differs x{report['spread']:.1f}")
    return {"text": "\n".join(text)}


@op("uv_layout")
def uv_layout(args):
    """The UV map drawn flat, over its picture when there is one."""
    import numpy as np
    chosen = sy.objs(args.get("name"), "MESH")
    size = int(args.get("width") or 1000)
    sheet = np.ones((size, size, 4), dtype=np.float32) * np.array([0.09, 0.1, 0.12, 1], dtype=np.float32)
    if args.get("picture", True):
        image = next((node.image for one in chosen for slot in one.material_slots if slot.material and slot.material.use_nodes for node in slot.material.node_tree.nodes if node.type == "TEX_IMAGE" and node.image and node.image.has_data), None)
        if image and image.size[0]:
            data = np.empty(image.size[0] * image.size[1] * 4, dtype=np.float32)
            image.pixels.foreach_get(data)
            data = data.reshape(image.size[1], image.size[0], 4)
            sheet = data[(np.arange(size) * image.size[1] // size)][:, (np.arange(size) * image.size[0] // size)].copy() * 0.7
            sheet[:, :, 3] = 1
    tints = [(1, 0.62, 0.2), (0.3, 0.8, 1), (0.5, 1, 0.45), (1, 0.4, 0.6), (0.8, 0.7, 1), (1, 0.95, 0.4)]
    count = 0
    for number, one in enumerate(chosen):
        layer = one.data.uv_layers.active
        if layer is None:
            continue
        flat = np.empty(len(layer.data) * 2, dtype=np.float32)
        layer.data.foreach_get("uv", flat)
        flat = flat.reshape(-1, 2)
        seen = set()
        for face in one.data.polygons:
            corners = [tuple(np.round(flat[i], 5)) for i in face.loop_indices]
            for a, b in zip(corners, corners[1:] + corners[:1]):
                key = (a, b) if a < b else (b, a)
                if key in seen:
                    continue
                seen.add(key)
                count += 1
                if count > 120000:
                    break
                steps = max(int(max(abs(a[0] - b[0]), abs(a[1] - b[1])) * size) + 1, 2)
                xs, ys = np.linspace(a[0], b[0], steps) * size, np.linspace(a[1], b[1], steps) * size
                ok = (xs >= 0) & (xs < size) & (ys >= 0) & (ys < size)
                sheet[ys[ok].astype(int), xs[ok].astype(int), :3] = tints[number % len(tints)]
    full = see.write_picture(sheet, os.path.join(args["folder"], args["file"] + ".png"))
    small = see.write_picture(sheet, os.path.join(args["folder"], args["file"] + ".jpg"), "JPEG", 86)
    return {"text": f"UV map of {', '.join(one.name for one in chosen[:6])}.", "images": [{"path": full, "small": small, "caption": f"UV map of {chosen[0].name}"}]}


# ---- skeletons ----

@op("rig", changes=True)
def rig(args):
    action = choose(args.get("action"), ["armature", "chain", "skin", "bind", "weights", "constraint", "ik", "pose", "rest", "clear_pose"], "action")
    if action in {"armature", "chain"}:
        name = args.get("name") or "Armature"
        if action == "chain":
            points = need(args, "points")[0]
            count = int(args.get("count") or len(points) - 1)
            line = sy.smooth_line(points, count=count + 1) if count != len(points) - 1 else [Vector(point) for point in points]
            prefix = args.get("prefix") or "Bone"
            bones = [{"name": f"{prefix}.{i + 1:02d}", "head": line[i], "tail": line[i + 1], "parent": f"{prefix}.{i:02d}" if i else args.get("parent_bone"), "connect": bool(i)} for i in range(count)]
        else:
            bones = need(args, "bones")[0]
        existing = bpy.data.objects.get(name)
        if existing and existing.type == "ARMATURE" and args.get("extend", action == "chain"):
            holder = existing
        else:
            holder = sy.fresh(name, bpy.data.armatures.new(name), True)
            sy.put(holder, args.get("collection"), None, args.get("location"))
        holder.show_in_front = True
        holder.data.display_type = args.get("display") or "OCTAHEDRAL"
        back = holder.matrix_world.inverted()
        with sy.acting([holder], "EDIT"):
            edit = holder.data.edit_bones
            for bone in bones:
                made = edit.get(bone["name"]) or edit.new(bone["name"])
                made.head, made.tail = back @ Vector(bone["head"]), back @ Vector(bone["tail"])
                if (made.tail - made.head).length < 1e-5:
                    raise Fix(f'Bone "{bone["name"]}" has no length: head and tail are the same point.')
                made.roll = math.radians(bone.get("roll") or 0)
                made.use_deform = bool(bone.get("deform", True))
                if bone.get("radius"):
                    made.head_radius = made.tail_radius = bone["radius"]
                    made.envelope_distance = bone["radius"]
            for bone in bones:
                if bone.get("parent"):
                    if bone["parent"] not in edit:
                        raise Fix(f'Bone "{bone["name"]}" has the parent "{bone["parent"]}", which is not there.{sy.near(bone["parent"], edit.keys())}')
                    edit[bone["name"]].parent = edit[bone["parent"]]
                    edit[bone["name"]].use_connect = bool(bone.get("connect")) and (edit[bone["parent"]].tail - edit[bone["name"]].head).length < 1e-4
        return {"text": f"{holder.name}: {len(holder.data.bones)} bones: {', '.join(holder.data.bones.keys()[:40])}"}
    holder = sy.obj(need(args, "name")[0], "ARMATURE")
    names = holder.pose.bones.keys()

    def bone_of(name):
        if name not in holder.pose.bones:
            raise Fix(f'{holder.name} has no bone "{name}".{sy.near(name, names)}')
        return holder.pose.bones[name]
    if action == "skin":
        meshes = sy.objs(need(args, "meshes")[0], "MESH")
        how = choose(args.get("method") or "auto", ["auto", "envelope", "nearest"], "method")
        if how == "nearest":
            # Every vert follows the bones closest to it, fading over `falloff`. It never fails, unlike
            # Blender's heat method on meshes of many parts.
            falloff = float(args.get("falloff") or 0.0)
            bones = [bone for bone in holder.data.bones if bone.use_deform]
            ends = [(bone.name, holder.matrix_world @ bone.head_local, holder.matrix_world @ bone.tail_local) for bone in bones]
            for one in meshes:
                for bone in bones:
                    one.vertex_groups.get(bone.name) or one.vertex_groups.new(name=bone.name)
                for vert in one.data.vertices:
                    spot = one.matrix_world @ vert.co
                    far = []
                    for name, a, b in ends:
                        t = min(max((spot - a).dot(b - a) / max((b - a).length_squared, 1e-12), 0), 1)
                        far.append(((spot - (a + (b - a) * t)).length, name))
                    far.sort(key=lambda entry: entry[0])
                    closest = far[0][0]
                    pulls = [(max(1 - (distance - closest) / falloff, 0) if falloff > 0 else float(i == 0), name) for i, (distance, name) in enumerate(far[:4])]
                    whole = sum(pull for pull, _ in pulls) or 1
                    for pull, name in pulls:
                        if pull > 0:
                            one.vertex_groups[name].add([vert.index], pull / whole, "REPLACE")
                mod = next((mod for mod in one.modifiers if mod.type == "ARMATURE"), None) or one.modifiers.new("Armature", "ARMATURE")
                mod.object = holder
                sy.attach(one, holder)
        else:
            with sy.acting([*meshes, holder], active=holder):
                bpy.ops.object.parent_set(type="ARMATURE_AUTO" if how == "auto" else "ARMATURE_ENVELOPE")
        text = []
        for one in meshes:
            deform = {one.vertex_groups[bone.name].index for bone in holder.data.bones if bone.use_deform and bone.name in one.vertex_groups}
            free = sum(1 for vert in one.data.vertices if not any(entry.group in deform and entry.weight > 0.001 for entry in vert.groups))
            text.append(f"{one.name}: {len(one.data.vertices) - free:,} of {len(one.data.vertices):,} verts follow the bones" + (". The rest stay behind: use method \"nearest\", or merge and close the mesh for Blender's own" if free and how == "auto" else ""))
        return {"text": "\n".join(text)}
    if action == "bind":
        # A stiff part (a wheel, a helmet) goes with one bone.
        bone = need(args, "bone")[0]
        bone_of(bone)
        for one in sy.objs(need(args, "meshes")[0]):
            world = one.matrix_world.copy()
            one.parent, one.parent_type, one.parent_bone = holder, "BONE", bone
            bpy.context.view_layer.update()
            one.matrix_world = world
        return {"text": f"{', '.join(one.name for one in sy.objs(args['meshes'])[:8])} follow bone {bone}."}
    if action == "weights":
        one = sy.obj(need(args, "mesh")[0], "MESH")
        if args.get("bone"):
            bone_of(args["bone"])
            _, count = sy.group(one, args["bone"], args.get("where"), args.get("weight", 1.0))
            if args.get("only", True):
                bm = bmesh.new()
                bm.from_mesh(one.data)
                chosen = [vert.index for vert in sy.pick(one, bm, "verts", args.get("where"))]
                bm.free()
                for group in one.vertex_groups:
                    if group.name != args["bone"] and group.name in names:
                        group.remove(chosen)
            return {"text": f"{count:,} verts of {one.name} follow {args['bone']}."}
        lines = []
        for group in one.vertex_groups:
            values = [entry.weight for vert in one.data.vertices for entry in vert.groups if entry.group == group.index and entry.weight > 0]
            lines.append(f"  {group.name}: {len(values):,} verts, mean {sum(values) / len(values) if values else 0:.2f}{'' if group.name in names else ' (no bone of that name)'}")
        return {"text": f"{one.name}:\n" + "\n".join(lines)}
    if action in {"constraint", "ik"}:
        bone = bone_of(need(args, "bone")[0])
        kind = "IK" if action == "ik" else need(args, "type")[0].upper()
        try:
            con = bone.constraints.new(kind)
        except TypeError:
            raise Fix(f'There is no constraint "{kind}". For example IK, DAMPED_TRACK, COPY_ROTATION, LIMIT_ROTATION, STRETCH_TO, CHILD_OF.')
        settings = dict(args.get("settings") or {})
        if args.get("target"):
            if args["target"] in holder.pose.bones:
                con.target, con.subtarget = holder, args["target"]
            else:
                con.target = sy.obj(args["target"])
        if args.get("pole"):
            if args["pole"] in holder.pose.bones:
                con.pole_target, con.pole_subtarget = holder, args["pole"]
            else:
                con.pole_target = sy.obj(args["pole"])
        if args.get("chain"):
            con.chain_count = int(args["chain"])
        put_settings(con, settings, kind)
        return {"text": f"{bone.name}: {kind} added."}
    if action == "rest":
        with sy.acting([holder], "POSE"):
            bpy.ops.pose.armature_apply(selected=False)
        return {"text": "The pose is the rest pose now."}
    if action == "clear_pose":
        for bone in holder.pose.bones:
            bone.matrix_basis = Matrix.Identity(4)
        return {"text": "Every bone is back in its rest pose."}
    frame = args.get("frame")
    for name, how in need(args, "pose")[0].items():
        bone = bone_of(name)
        if isinstance(how, list):
            how = {"rotation": how}
        if how.get("rotation") is not None:
            bone.rotation_mode = "XYZ"
            bone.rotation_euler = [math.radians(value) for value in how["rotation"]]
        if how.get("location") is not None:
            bone.location = how["location"]
        if how.get("scale") is not None:
            bone.scale = [how["scale"]] * 3 if isinstance(how["scale"], (int, float)) else how["scale"]
        if frame is not None:
            for key in ("rotation", "location", "scale"):
                if how.get(key) is not None:
                    bone.keyframe_insert("rotation_euler" if key == "rotation" else key, frame=frame, group=name)
    bpy.context.view_layer.update()
    return {"text": f"Posed {len(args['pose'])} bones{f' and keyed them at frame {frame}' if frame is not None else ''}."}


# ---- animation ----

@op("animate", changes=True)
def animate(args):
    action = choose(args.get("action") or "key", ["key", "range", "wave", "loop", "ease", "clear", "path", "shape", "bake"], "action")
    scene = bpy.context.scene
    if action == "range":
        if args.get("start") is not None:
            scene.frame_start = int(args["start"])
        if args.get("end") is not None:
            scene.frame_end = int(args["end"])
        if args.get("fps"):
            scene.render.fps = int(args["fps"])
        if args.get("frame") is not None:
            scene.frame_set(int(args["frame"]))
        return {"text": f"Frames {scene.frame_start}-{scene.frame_end} at {scene.render.fps} fps ({(scene.frame_end - scene.frame_start + 1) / scene.render.fps:.1f} s), now at {scene.frame_current}."}
    one = sy.obj(need(args, "name")[0])
    if action == "shape":
        if not one.data.shape_keys:
            one.shape_key_add(name="Basis", from_mix=False)
        key = one.data.shape_keys.key_blocks.get(need(args, "shape")[0]) or one.shape_key_add(name=args["shape"], from_mix=False)
        if args.get("offset"):
            # x, y and z as formulas of where each vert is: {"z": "z * 1.2"}.
            codes = {axis: sy.expression(text, {"x", "y", "z", "r", "a"}) for axis, text in args["offset"].items() if axis in {"x", "y", "z"}}
            for vert, point in zip(one.data.vertices, key.data):
                x, y, z = vert.co
                space = {**sy._CALLS, "pi": math.pi, "__builtins__": {}, "x": x, "y": y, "z": z, "r": math.hypot(x, y), "a": math.degrees(math.atan2(y, x)) % 360}
                point.co = [float(eval(codes[axis], space)) if axis in codes else value for axis, value in zip("xyz", (x, y, z))]
        if args.get("value") is not None:
            key.value = args["value"]
        for frame, value in args.get("keys") or []:
            key.value = value
            key.keyframe_insert("value", frame=frame)
        return {"text": f"{one.name}: shape keys {', '.join(f'{k.name}={k.value:.2f}' for k in one.data.shape_keys.key_blocks)}"}
    if action == "path":
        curve = sy.obj(need(args, "along")[0], "CURVE")
        con = one.constraints.get("Follow Path") or one.constraints.new("FOLLOW_PATH")
        con.target, con.use_curve_follow = curve, bool(args.get("turn", True))
        con.use_fixed_location = True
        for frame, value in args.get("keys") or [[scene.frame_start, 0], [scene.frame_end, 1]]:
            con.offset_factor = value
            con.keyframe_insert("offset_factor", frame=frame)
        return {"text": f"{one.name} moves along {curve.name}."}
    if action == "bake":
        with sy.acting([one], "POSE" if one.type == "ARMATURE" else "OBJECT"):
            if one.type == "ARMATURE":
                bpy.ops.pose.select_all(action="SELECT")
            bpy.ops.nla.bake(frame_start=scene.frame_start, frame_end=scene.frame_end, step=int(args.get("step") or 1), only_selected=False, visual_keying=True, clear_constraints=bool(args.get("clear_constraints")), use_current_action=True, bake_types={"POSE" if one.type == "ARMATURE" else "OBJECT"})
        return {"text": f"The motion of {one.name} is keyframes now."}
    holder, path = one, args.get("property")
    if args.get("bone"):
        if one.type != "ARMATURE" or args["bone"] not in one.pose.bones:
            raise Fix(f'{one.name} has no bone "{args["bone"]}".{sy.near(args["bone"], one.pose.bones.keys()) if one.type == "ARMATURE" else ""}')
        holder = one.pose.bones[args["bone"]]
    if path and path.startswith("data."):
        holder, path = one.data, path[5:]
    if action == "clear":
        base = holder.id_data
        if base.animation_data:
            if path or args.get("bone"):
                want = (f'pose.bones["{args["bone"]}"].' if args.get("bone") else "") + (path or "")
                curves = sy.curves_of(base.animation_data.action, base)
                for curve in list(curves):
                    if curve.data_path.startswith(want):
                        curves.remove(curve)
            else:
                base.animation_data_clear()
        return {"text": f"{one.name}: animation cleared{' for ' + path if path else ''}."}
    path = need(args, "property")[0] if action in {"key", "wave"} else path
    turning = path == "rotation"
    real = {"rotation": "rotation_euler", "size": "scale"}.get(path, path) if path else path
    if turning and hasattr(holder, "rotation_mode"):
        holder.rotation_mode = "XYZ"
    index = {"x": 0, "y": 1, "z": 2}.get(str(args.get("axis") or "").lower(), -1)
    base = holder.id_data
    prefix = holder.path_from_id() if holder != base else ""
    full = (f"{prefix}.{real}" if prefix else real) if real else None

    def curves():
        if not base.animation_data or not base.animation_data.action:
            return []
        return [curve for curve in sy.curves_of(base.animation_data.action, base) if (full is None or curve.data_path == full) and (index < 0 or curve.array_index == index)]
    if action == "key":
        keys = need(args, "keys")[0]
        try:
            holder.path_resolve(real)
        except ValueError:
            raise Fix(f'{one.name} has no property "{path}". For example location, rotation, scale, hide_render, data.energy, modifiers["Wave"].height, constraints["Follow Path"].offset_factor.')
        owner, _, last = real.rpartition(".")
        target = holder.path_resolve(owner) if owner else holder
        for frame, value in keys:
            if turning:
                value = math.radians(value) if isinstance(value, (int, float)) else [math.radians(part) for part in value]
            if index >= 0 and isinstance(value, (int, float)) and hasattr(getattr(target, last), "__len__"):
                getattr(target, last)[index] = value
            else:
                try:
                    setattr(target, last, value)
                except (TypeError, ValueError) as err:
                    raise Fix(f'"{path}" cannot be {value!r}: {err}. With axis one number is enough.')
            target.keyframe_insert(last, index=index, frame=frame)
        ease = (args.get("ease") or "bezier").upper()
        for curve in curves():
            for point in curve.keyframe_points:
                point.interpolation = ease
            curve.update()
        text = f"{len(keys)} keys"
    elif action == "wave":
        # Movement that never quite repeats: noise on top of what the property has.
        frame = scene.frame_start
        target = holder
        if index >= 0:
            holder.keyframe_insert(real, index=index, frame=frame)
        else:
            holder.keyframe_insert(real, frame=frame)
        amount = float(args.get("amount") or (3 if turning else 0.05))
        if turning:
            amount = math.radians(amount)
        found = curves()
        for number, curve in enumerate(found):
            for old in [mod for mod in curve.modifiers if mod.type == "NOISE"]:
                curve.modifiers.remove(old)
            mod = curve.modifiers.new("NOISE")
            mod.strength, mod.scale, mod.phase = amount * 2, float(args.get("period") or 60), number * 37.0 + float(args.get("seed") or 0)
        text = f"noise on {len(found)} curves"
    elif action == "loop":
        found = curves()
        for curve in found:
            if not any(mod.type == "CYCLES" for mod in curve.modifiers):
                mod = curve.modifiers.new("CYCLES")
                if args.get("grow"):
                    mod.mode_before = mod.mode_after = "REPEAT_OFFSET"
        text = f"{len(found)} curves repeat"
    else:
        found = curves()
        for curve in found:
            for point in curve.keyframe_points:
                point.interpolation = (args.get("ease") or "bezier").upper()
        text = f"{len(found)} curves set to {args.get('ease') or 'bezier'}"
    return {"text": f"{one.name}{' bone ' + args['bone'] if args.get('bone') else ''} {path or ''}: {text}."}


# ---- cloth, particles, physics ----

CLOTHS = {
    "silk": dict(mass=0.15, air_damping=1.0, tension_stiffness=5, compression_stiffness=5, shear_stiffness=5, bending_stiffness=0.05, quality=8),
    "cotton": dict(mass=0.3, air_damping=1.0, tension_stiffness=15, compression_stiffness=15, shear_stiffness=15, bending_stiffness=0.5, quality=8),
    "wool": dict(mass=0.5, air_damping=1.0, tension_stiffness=20, compression_stiffness=20, shear_stiffness=15, bending_stiffness=2.0, quality=8),
    "denim": dict(mass=1.0, air_damping=1.0, tension_stiffness=40, compression_stiffness=40, shear_stiffness=40, bending_stiffness=10, quality=12),
    "leather": dict(mass=0.4, air_damping=1.0, tension_stiffness=80, compression_stiffness=80, shear_stiffness=80, bending_stiffness=150, quality=15),
    "rubber": dict(mass=3.0, air_damping=1.0, tension_stiffness=15, compression_stiffness=15, shear_stiffness=15, bending_stiffness=25, quality=7),
}
CLOTHS["flag"] = {**CLOTHS["cotton"], "mass": 0.2, "bending_stiffness": 0.1, "air_damping": 1.2}


def step_through(start, end):
    """Plays the frames once, which is how Blender works a simulation out."""
    scene = bpy.context.scene
    for frame in range(start, end + 1):
        scene.frame_set(frame)


@op("simulate", changes=True)
def simulate(args):
    action = choose(args.get("action"), ["cloth", "collision", "particles", "hair", "force", "rigid", "soft", "bake", "free", "freeze"], "action")
    scene = bpy.context.scene
    if action == "force":
        kind = (args.get("type") or "wind").upper()
        name = args.get("name") or kind.title()
        made = sy.fresh(name, None)
        made.empty_display_type = "SINGLE_ARROW"
        sy.put(made, args.get("collection"), None, args.get("location") or (0, 0, 0), args.get("rotation"))
        if args.get("direction"):
            made.rotation_euler = Vector(args["direction"]).to_track_quat("Z", "Y").to_euler()
        with sy.acting([made]):
            bpy.ops.object.forcefield_toggle()
        made.field.type = kind
        made.field.strength = args.get("strength") or 100
        put_settings(made.field, args.get("settings"), "field")
        return {"text": f"{name}: {kind.lower()}, strength {made.field.strength:g}."}
    if action in {"bake", "free"}:
        with sy.view3d():
            bpy.ops.ptcache.free_bake_all()
        if action == "free":
            return {"text": "The stored simulations are gone; they will be worked out again."}
        start, end = int(args.get("start") or scene.frame_start), int(args.get("end") or scene.frame_end)
        at = scene.frame_current
        caches = []
        for one in scene.objects:
            for mod in one.modifiers:
                if mod.type in {"CLOTH", "SOFT_BODY"} and mod.point_cache:
                    caches.append(mod.point_cache)
            for system in one.particle_systems:
                caches.append(system.point_cache)
        if scene.rigidbody_world:
            caches.append(scene.rigidbody_world.point_cache)
        for cache in caches:
            cache.frame_start, cache.frame_end = min(cache.frame_start, start), max(end, cache.frame_end if args.get("end") is None else end)
        with sy.view3d():
            bpy.ops.ptcache.bake_all(bake=True)
        scene.frame_set(at)
        return {"text": f"Baked {see.many(len(caches), 'simulation')} up to frame {end}: they play the same everywhere now, and are saved in the file."}
    one = sy.obj(need(args, "name")[0], "MESH")
    if action == "freeze":
        # The shape at a frame becomes the mesh itself, as when a person applies a cloth.
        frame = int(args.get("frame") or scene.frame_current)
        step_through(scene.frame_start, frame)
        data = sy.final(one)
        target = one
        if args.get("new_name"):
            target = sy.put(sy.fresh(args["new_name"], data), args.get("collection"))
            target.matrix_world = one.matrix_world
        else:
            one.modifiers.clear()
            one.data = data
        scene.frame_set(scene.frame_start)
        return {"text": f"{target.name} has the shape of frame {frame}."}
    if action == "cloth":
        for old in [mod for mod in one.modifiers if mod.type == "CLOTH"]:
            one.modifiers.remove(old)
        mod = one.modifiers.new("Cloth", "CLOTH")
        kind = args.get("preset") or "cotton"
        put_settings(mod.settings, CLOTHS[choose(kind, list(CLOTHS), "preset")])
        mod.settings.tension_damping = mod.settings.compression_damping = mod.settings.shear_damping = 5
        mod.collision_settings.distance_min = 0.005
        mod.collision_settings.use_self_collision = bool(args.get("self_collision", False))
        if args.get("pin"):
            group, count = sy.group(one, "Pin", args["pin"], args.get("pin_weight", 1.0)) if args["pin"] not in one.vertex_groups else (one.vertex_groups[args["pin"]], 1)
            if not count:
                raise Fix(f'No vert of {one.name} fits pin "{args["pin"]}".')
            mod.settings.vertex_group_mass = group.name
        put_settings(mod.settings, args.get("settings"), "cloth")
        put_settings(mod.collision_settings, args.get("collision"), "cloth collision")
        mod.point_cache.frame_start, mod.point_cache.frame_end = scene.frame_start, scene.frame_end
        if args.get("position") is not None:
            one.modifiers.move(len(one.modifiers) - 1, int(args["position"]))
        return {"text": f"{one.name} is cloth ({kind}){', pinned where ' + str(args['pin']) if args.get('pin') else ''}. It moves when frames are played: blender_simulate bake, then look at some frames."}
    if action == "collision":
        mod = next((mod for mod in one.modifiers if mod.type == "COLLISION"), None) or one.modifiers.new("Collision", "COLLISION")
        one.collision.thickness_outer = args.get("distance") or 0.01
        put_settings(one.collision, args.get("settings"), "collision")
        return {"text": f"{one.name} stops cloth and particles."}
    if action in {"rigid", "soft"}:
        if action == "soft":
            mod = one.modifiers.get("Softbody") or one.modifiers.new("Softbody", "SOFT_BODY")
            put_settings(mod.settings, args.get("settings"), "soft body")
            return {"text": f"{one.name} is a soft body."}
        with sy.acting([one]):
            bpy.ops.rigidbody.object_add()
        one.rigid_body.type = (args.get("type") or "active").upper()
        one.rigid_body.mass = args.get("mass") or 1
        put_settings(one.rigid_body, args.get("settings"), "rigid body")
        return {"text": f"{one.name} is a rigid body ({one.rigid_body.type.lower()}, {one.rigid_body.mass:g} kg)."}
    # Particles and hair.
    name = args.get("system") or ("Hair" if action == "hair" else "Particles")
    old = one.particle_systems.get(name)
    if old is None:
        mod = one.modifiers.new(name, "PARTICLE_SYSTEM")
        old = mod.particle_system
        old.name = name
        old.settings.name = f"{one.name} {name}"
    settings = old.settings
    if action == "hair":
        settings.type = "HAIR"
        settings.use_advanced_hair = True
        settings.hair_length = args.get("length") or 0.1
        settings.count = int(args.get("count") or 1000)
    else:
        settings.type = "EMITTER"
        settings.count = int(args.get("count") or 1000)
        settings.frame_start = args.get("start") if args.get("start") is not None else scene.frame_start
        settings.frame_end = args.get("end") if args.get("end") is not None else scene.frame_end
        settings.lifetime = args.get("lifetime") or 50
        settings.normal_factor = args.get("speed") if args.get("speed") is not None else 1
        settings.particle_size = args.get("size") or 0.02
        settings.size_random = 0.5
        settings.use_dynamic_rotation = True
        settings.use_rotations = True
        settings.rotation_factor_random = 1
        old.point_cache.frame_start, old.point_cache.frame_end = scene.frame_start, scene.frame_end
    if args.get("instance"):
        source = args["instance"]
        if source in bpy.data.collections and source not in bpy.data.objects:
            settings.render_type, settings.instance_collection = "COLLECTION", bpy.data.collections[source]
        else:
            settings.render_type, settings.instance_object = "OBJECT", sy.obj(source)
        settings.particle_size = args.get("size") or 1.0
    if args.get("where"):
        group, count = sy.group(one, name, args["where"])
        if not count:
            raise Fix(f'No vert of {one.name} fits "{args["where"]}".')
        old.vertex_group_density = group.name
    if args.get("material"):
        material = sy.mat(args["material"])
        if material.name not in [slot.name for slot in one.material_slots]:
            one.data.materials.append(material)
        settings.material = [slot.name for slot in one.material_slots].index(material.name) + 1
    if args.get("emitter") is not None:
        one.show_instancer_for_render = one.show_instancer_for_viewport = bool(args["emitter"])
    put_settings(settings, args.get("settings"), "particles")
    return {"text": f"{one.name}: {settings.count:,} {'hairs' if action == 'hair' else 'particles'} ({name}){', shown as ' + args['instance'] if args.get('instance') else ''}."}


# ---- light and cameras ----

@op("light", changes=True)
def light(args):
    action = choose(args.get("action"), ["studio", "sun", "area", "point", "spot", "sky", "hdri", "world", "camera", "focus", "colour", "reference", "clear"], "action")
    scene = bpy.context.scene

    def world():
        if scene.world is None:
            scene.world = bpy.data.worlds.new("World")
        scene.world.use_nodes = True
        return scene.world.node_tree

    def lamp(name, kind, energy, size, tint, where, target):
        data = bpy.data.lights.new(name, kind)
        data.energy = energy
        data.color = sy.colour(tint or "#ffffff")[:3]
        if kind == "SUN":
            data.angle = math.radians(size)
        elif kind == "AREA":
            data.size = size
        else:
            data.shadow_soft_size = size
        made = sy.put(sy.fresh(name, data), args.get("collection") or "Lights")
        made.location = where
        bpy.context.view_layer.update()
        if target is not None:
            sy.look_at(made, target)
        return made

    def spot_of(target):
        if target is None:
            low, high = sy.bounds([one for one in scene.objects if one.type in {"MESH", "CURVE", "FONT"} and one.visible_get()] or [])
            return (low + high) / 2, max((high - low).length / 2, 0.1)
        if isinstance(target, (list, tuple)) and target and isinstance(target[0], (int, float)):
            return Vector(target), float(args.get("radius") or 1)
        low, high = sy.bounds(target)
        return (low + high) / 2, max((high - low).length / 2, 0.05)

    if action == "clear":
        gone = [one for one in scene.objects if one.type == "LIGHT"]
        sy.remove(gone)
        return {"text": f"Removed {see.many(len(gone), 'light')}."}
    if action == "reference":
        # A picture to model after: on an empty in the scene, or behind a camera.
        image = bpy.data.images.load(need(args, "path")[0], check_existing=True)
        if args.get("camera"):
            camera = sy.obj(args["camera"], "CAMERA")
            camera.data.show_background_images = True
            back = camera.data.background_images.new()
            back.image, back.alpha = image, args.get("alpha") or 0.5
            return {"text": f"{image.name} is behind {camera.name}."}
        made = sy.fresh(args.get("name") or "Reference", None)
        made.empty_display_type, made.data, made.empty_display_size = "IMAGE", image, float(args.get("size") or 2)
        made.hide_render = True
        sy.put(made, "References", None, args.get("location") or (0, 0, 0), args.get("rotation") or (90, 0, 0))
        return {"text": f"{image.name} ({image.size[0]}x{image.size[1]}) stands in the scene as {made.name}; it is not rendered."}
    if action == "colour":
        view = scene.view_settings
        put_settings(view, {key: args[given] for key, given in (("view_transform", "view"), ("look", "look"), ("exposure", "exposure"), ("gamma", "gamma")) if args.get(given) is not None}, "colour")
        return {"text": f"View {view.view_transform}, look {view.look}, exposure {view.exposure:g}, gamma {view.gamma:g}."}
    if action in {"sky", "hdri", "world"}:
        tree = world()
        tree.nodes.clear()
        graph = paint.Graph(tree)
        out = graph.node("ShaderNodeOutputWorld")
        back = graph.node("ShaderNodeBackground", Strength=float(args.get("strength") or 1))
        graph.link(back, out, "Surface")
        if action == "world":
            back.inputs["Color"].default_value = sy.colour(args.get("color") or "#30343c")
            text = f"Background {args.get('color') or '#30343c'}"
        elif action == "sky":
            sky = graph.node("ShaderNodeTexSky")
            with contextlib.suppress(TypeError):
                sky.sky_type = "NISHITA"
            sky.sun_elevation, sky.sun_rotation = math.radians(args.get("elevation") if args.get("elevation") is not None else 30), math.radians(args.get("azimuth") or 0)
            with contextlib.suppress(AttributeError):
                sky.sun_disc = bool(args.get("disc", True))
                sky.sun_intensity = args.get("sun") if args.get("sun") is not None else 0.5
            for key, given in (("dust_density", "dust"), ("air_density", "air"), ("ozone_density", "ozone"), ("altitude", "altitude")):
                if args.get(given) is not None:
                    with contextlib.suppress(AttributeError):
                        setattr(sky, key, args[given])
            back.inputs["Strength"].default_value = float(args.get("strength") or 0.3)
            graph.link(sky, back, "Color")
            text = f"Sky with the sun {math.degrees(sky.sun_elevation):.0f} degrees high"
            if args.get("eevee_sun", True) and scene.render.engine != "CYCLES":
                text += ". EEVEE takes no shadows from it: add a sun too"
        else:
            image = bpy.data.images.load(need(args, "path")[0], check_existing=True)
            node = graph.node("ShaderNodeTexEnvironment")
            node.image = image
            coord, turn = graph.node("ShaderNodeTexCoord"), graph.node("ShaderNodeMapping")
            turn.inputs["Rotation"].default_value[2] = math.radians(args.get("rotation") or 0) if not isinstance(args.get("rotation"), list) else 0
            graph.link((coord, "Generated"), turn, "Vector")
            graph.link(turn, node, "Vector")
            graph.link(node, back, "Color")
            text = f"Lit by {image.name}"
        paint.tidy(tree)
        return {"text": text + "."}
    if action == "focus":
        camera = sy.obj(args.get("name") or (scene.camera.name if scene.camera else ""), "CAMERA")
        camera.data.dof.use_dof = args.get("fstop") != 0
        if args.get("target"):
            centre, _ = spot_of(args["target"])
            camera.data.dof.focus_distance = (camera.matrix_world.translation - centre).length
        if args.get("fstop"):
            camera.data.dof.aperture_fstop = args["fstop"]
        return {"text": f"{camera.name}: sharp at {camera.data.dof.focus_distance:.2f} m, f/{camera.data.dof.aperture_fstop:g}{'' if camera.data.dof.use_dof else ' (blur off)'}."}
    centre, radius = spot_of(args.get("target"))
    if action == "camera":
        name = args.get("name") or "Camera"
        camera = bpy.data.objects.get(name)
        if camera is None or camera.type != "CAMERA":
            camera = sy.put(sy.fresh(name, bpy.data.cameras.new(name)), args.get("collection"))
        camera.data.lens = float(args.get("lens") or camera.data.lens or 50)
        camera.data.clip_end = max(camera.data.clip_end, radius * 40)
        render = scene.render
        if args.get("size"):
            render.resolution_x, render.resolution_y = args["size"]
        if args.get("location"):
            camera.location = args["location"]
            sy.look_at(camera, centre, float(args.get("roll") or 0))
        else:
            aspect = render.resolution_x / render.resolution_y
            points = sy.objs(args.get("target"), empty_ok=True) if not (isinstance(args.get("target"), (list, tuple)) and args["target"] and isinstance(args["target"][0], (int, float))) else []
            wide = 18.0 / camera.data.lens * min(aspect, 1)
            tall = wide / aspect
            view = f"{args.get('azimuth') if args.get('azimuth') is not None else 30},{args.get('elevation') if args.get('elevation') is not None else 15}"
            turn = Matrix.Rotation(math.radians(float(view.split(',')[0])), 4, "Z") @ Matrix.Rotation(math.radians(90 - float(view.split(',')[1])), 4, "X")
            low, high = sy.bounds(points) if points else (centre - Vector([radius] * 3), centre + Vector([radius] * 3))
            local = [turn.inverted() @ (Vector((x, y, z)) - centre) for x in (low.x, high.x) for y in (low.y, high.y) for z in (low.z, high.z)]
            distance = max(max(abs(point.x) / wide + point.z, abs(point.y) / tall + point.z) for point in local) * float(args.get("margin") or 1.1)
            camera.matrix_world = Matrix.Translation(centre) @ turn @ Matrix.Translation((0, 0, distance))
        if args.get("active", True):
            scene.camera = camera
        bpy.context.view_layer.update()
        return {"text": f"{see.line_of(camera)}, looking at {see.short(centre)} from {(camera.location - centre).length:.2f} m."}
    if action == "studio":
        turn = math.radians(args.get("azimuth") or 0)
        power = float(args.get("strength") or 1) * radius ** 2 * 60

        def at(azimuth, elevation, far):
            a, e = math.radians(azimuth) + turn, math.radians(elevation)
            return centre + Vector((math.sin(a) * math.cos(e), -math.cos(a) * math.cos(e), math.sin(e))) * radius * far
        warm, cool = (args.get("warm") or "#ffe9d2"), (args.get("cool") or "#cfe0ff")
        lamp("Key", "AREA", power, radius * 1.2, warm, at(40, 40, 3), centre)
        lamp("Fill", "AREA", power * 0.35, radius * 2.4, cool, at(-55, 15, 3.2), centre)
        lamp("Rim", "AREA", power * 0.9, radius * 0.9, "#ffffff", at(170, 45, 3), centre)
        tree = world()
        back = next((node for node in tree.nodes if node.type == "BACKGROUND"), None)
        if back:
            back.inputs["Color"].default_value, back.inputs["Strength"].default_value = sy.colour(args.get("color") or "#2b2e35"), 0.6
        if args.get("backdrop"):
            low, high = sy.bounds(args["target"]) if args.get("target") and isinstance(args["target"], (str, list)) else (centre - Vector([radius] * 3), centre)
            size = radius * 8
            profile = [(-size * 0.9, 0.0), (size * 0.35, 0.0)] + [(size * 0.35 + size * 0.2 * math.sin(math.radians(a)), size * 0.2 * (1 - math.cos(math.radians(a)))) for a in range(10, 91, 10)] + [(size * 0.55, size * 0.9)]
            verts = [(x * size, y, z) for y, z in profile for x in (-1, 1)]
            sheet = sy.mesh("Backdrop", verts, [(i * 2, i * 2 + 1, i * 2 + 3, i * 2 + 2) for i in range(len(profile) - 1)], smooth=True, at=(centre.x, centre.y, low.z), rotation=(0, 0, math.degrees(turn)))
            sy.assign(sheet, paint.principled("Backdrop", {"color": args.get("backdrop") if isinstance(args.get("backdrop"), str) else "#8d9096", "roughness": 0.85}))
        return {"text": f"Key, fill and rim light around {see.short(centre)} (radius {radius:.2f} m){' and a backdrop' if args.get('backdrop') else ''}."}
    kind = action.upper()
    energy = args.get("strength") if args.get("strength") is not None else 3 if kind == "SUN" else radius ** 2 * 60
    where = args.get("location")
    if where is None:
        a, e = math.radians(args.get("azimuth") or 40), math.radians(args.get("elevation") if args.get("elevation") is not None else 45)
        where = centre + Vector((math.sin(a) * math.cos(e), -math.cos(a) * math.cos(e), math.sin(e))) * radius * 3
    made = lamp(args.get("name") or action.title(), kind, float(energy), float(args.get("size") if args.get("size") is not None and not isinstance(args.get("size"), list) else 1.0 if kind == "SUN" else radius * 0.5), args.get("color"), where, centre)
    put_settings(made.data, args.get("settings"), "light")
    return {"text": f"Added {see.line_of(made)}"}


@op("prepare_render")
def prepare_render(args):
    """Writes the scene as it is now for a render in another Blender, so work here can go on."""
    dirty = [image for image in bpy.data.images if image.source == "GENERATED" and image.is_dirty and image.users and not image.packed_file]
    for image in dirty:
        with contextlib.suppress(Exception):
            image.pack()
    bpy.ops.wm.save_as_mainfile(filepath=args["path"], copy=True, relative_remap=True, compress=False)
    scene = bpy.context.scene
    cameras = args.get("cameras")
    if cameras:
        for name in cameras:
            sy.obj(name, "CAMERA")
    elif scene.camera is None and not args.get("turntable"):
        raise Fix("The scene has no camera. blender_light with action camera places one.")
    return {"text": "ready", "camera": scene.camera.name if scene.camera else None, "start": scene.frame_start, "end": scene.frame_end, "fps": scene.render.fps, "frame": scene.frame_current, "size": [scene.render.resolution_x, scene.render.resolution_y], "engine": scene.render.engine}
