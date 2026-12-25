# Looking: what is in the scene, what it looks like from any side, what is wrong with it, and what
# this version of Blender can do. Nothing here changes the scene.
import contextlib
import math
import os
import re

import bmesh
import bpy
import numpy as np
from mathutils import Matrix, Vector

import sy
from sy import Fix, op


def short(value, digits=3):
    if isinstance(value, bool) or value is None:
        return str(value).lower() if value is not None else "none"
    if isinstance(value, float):
        return f"{value:.{digits}f}".rstrip("0").rstrip(".") or "0"
    if isinstance(value, bpy.types.ID):
        return f'"{value.name}"'
    if isinstance(value, str):
        return value
    if hasattr(value, "__len__"):
        items = [short(one, digits) for one in list(value)[:16]]
        return ",".join(items)
    return str(value)


def many(number, one):
    return f"{number:,} {one}{'' if number == 1 else 's'}"


# ---- what changed ----

def snapshot():
    state = {}
    for one in bpy.data.objects:
        data = one.data
        size = (len(data.vertices), len(data.polygons)) if one.type == "MESH" else ()
        state[one.name] = {
            "type": one.type.lower(), "size": size,
            "place": tuple(round(value, 4) for row in one.matrix_basis for value in row),
            "modifiers": tuple(mod.name for mod in one.modifiers), "materials": tuple(slot.material.name if slot.material else "-" for slot in one.material_slots),
            "parent": one.parent.name if one.parent else "", "constraints": tuple(con.name for con in one.constraints),
        }
    return {"objects": state, "materials": set(bpy.data.materials.keys()), "images": set(bpy.data.images.keys()), "actions": set(bpy.data.actions.keys())}


def difference(before, after):
    lines = []
    old, new = before["objects"], after["objects"]
    for name in new:
        if name not in old:
            size = new[name]["size"]
            lines.append(f"+ {name} ({new[name]['type']}{', ' + many(size[0], 'vert') + ', ' + many(size[1], 'face') if size else ''})")
    for name in old:
        if name not in new:
            lines.append(f"- {name}")
            continue
        was, now, what = old[name], new.get(name), []
        if was["size"] != now["size"]:
            what.append(f"{was['size'][0] if was['size'] else 0:,} -> {many(now['size'][0], 'vert') if now['size'] else 'no mesh'}")
        if was["place"] != now["place"]:
            what.append("moved")
        for key in ("modifiers", "materials", "parent", "constraints"):
            if was[key] != now[key]:
                value = now[key] if isinstance(now[key], str) else ", ".join(now[key])
                what.append(f"{key}: {value or 'none'}")
        if what:
            lines.append(f"~ {name}: {'; '.join(what)}")
    for key in ("materials", "images", "actions"):
        made = sorted(after[key] - before[key])
        if made:
            lines.append(f"+ {key[:-1] if len(made) == 1 else key}: {', '.join(made[:12])}{' …' if len(made) > 12 else ''}")
    if len(lines) > 24:
        lines = lines[:24] + [f"… and {len(lines) - 24} more"]
    return lines


# ---- describing ----

def size_of(one):
    if one.type in {"EMPTY", "LIGHT", "CAMERA", "SPEAKER"}:
        return ""
    return f" size {'x'.join(short(value) for value in one.dimensions)}"


def line_of(one):
    text = f"{one.name}  {one.type.lower()}"
    if one.type == "MESH":
        text += f" {len(one.data.polygons):,}f"
    elif one.type == "LIGHT":
        text += f" {one.data.type.lower()} {short(one.data.energy)}{'' if one.data.type == 'SUN' else ' W'}"
    elif one.type == "CAMERA":
        text += f" {short(one.data.lens)} mm{' (active)' if bpy.context.scene.camera == one else ''}"
    elif one.type == "ARMATURE":
        text += f" {len(one.data.bones)} bones"
    text += f"  at {short(one.matrix_world.translation)}{size_of(one)}"
    names = list(dict.fromkeys(slot.material.name if slot.material else "-" for slot in one.material_slots))
    if names:
        text += f"  [{', '.join(names[:4])}{'…' if len(names) > 4 else ''}]"
    if one.modifiers:
        text += f"  mods: {', '.join(mod.name for mod in one.modifiers)}"
    if one.particle_systems:
        text += f"  particles: {', '.join(system.name for system in one.particle_systems)}"
    if one.animation_data and one.animation_data.action:
        text += f"  anim: {one.animation_data.action.name}"
    if one.hide_render or one.hide_get():
        text += f"  ({' and '.join(part for part, on in (('hidden here', one.hide_get()), ('not rendered', one.hide_render)) if on)})"
    return text


@op("scene")
def scene(args):
    here = bpy.context.scene
    render = here.render
    wanted = args.get("name")
    limit = int(args.get("limit") or 120)
    shown = 0
    graph = bpy.context.evaluated_depsgraph_get()
    faces = 0
    for one in here.objects:
        if one.type == "MESH":
            faces += len(one.evaluated_get(graph).data.polygons)
    lines = [f'Scene "{here.name}": {many(len(here.objects), "object")}, {many(faces, "face")} as shown, {many(len(bpy.data.materials), "material")}, {many(len(bpy.data.images), "image")}',
             f"frame {here.frame_current} of {here.frame_start}-{here.frame_end} at {render.fps} fps; engine {render.engine}; {render.resolution_x}x{render.resolution_y}; camera {here.camera.name if here.camera else 'none'}; world {here.world.name if here.world else 'none'}; view {here.view_settings.view_transform}",
             f"file {bpy.data.filepath if bpy.data.filepath and os.path.basename(bpy.data.filepath) != 'recovered.blend' else 'not saved yet'}"]
    done = set()

    def tree(one, depth):
        nonlocal shown
        if one.name in done:
            return
        done.add(one.name)
        if not wanted or wanted.lower() in one.name.lower():
            shown += 1
            if shown <= limit:
                lines.append("  " * depth + line_of(one))
        for child in sorted(one.children, key=lambda child: child.name):
            if child.name in members:
                tree(child, depth + 1)

    def folder(collection, depth):
        nonlocal members
        members = {one.name for one in collection.objects}
        if collection != here.collection:
            lines.append("  " * depth + f"[{collection.name}]{' (hidden in renders)' if collection.hide_render else ''}")
        for one in sorted(collection.objects, key=lambda one: one.name):
            if not one.parent or one.parent.name not in members:
                tree(one, depth + 1)
        for child in collection.children:
            folder(child, depth + 1)

    members = set()
    folder(here.collection, 0)
    if shown > limit:
        lines.append(f"… and {shown - limit} more; name narrows it down, limit shows more.")
    return {"text": "\n".join(lines)}


def settings_of(thing, skip=()):
    """What is set differently from Blender's defaults, in one line."""
    parts = []
    for prop in thing.bl_rna.properties:
        if prop.identifier in {"rna_type", "name", "type", "is_active", "is_override_data", "show_expanded", "use_pin_to_last", "persistent_uid", "execution_time", "show_viewport", "show_render", "show_in_editmode", "show_on_cage", "bl_idname", *skip} or prop.is_hidden:
            continue
        try:
            value = getattr(thing, prop.identifier)
            if prop.type == "POINTER":
                if isinstance(value, bpy.types.ID):
                    parts.append(f"{prop.identifier}={value.name}")
                continue
            if prop.type == "COLLECTION" or prop.is_readonly:
                continue
            default = list(prop.default_array) if getattr(prop, "is_array", False) else getattr(prop, "default", None)
            now = list(value) if getattr(prop, "is_array", False) else value
            if isinstance(now, float) and abs(now - default) < 1e-6 or now == default:
                continue
            parts.append(f"{prop.identifier}={short(value)}")
        except Exception:
            continue
    return " ".join(parts[:24])


@op("object")
def describe(args):
    text = []
    for one in sy.objs(args.get("name"))[:6]:
        lines = [line_of(one), f"  location {short(one.location)}; rotation {short([math.degrees(value) for value in one.rotation_euler])} deg; scale {short(one.scale)}; in {', '.join(c.name for c in one.users_collection)}{'; child of ' + one.parent.name if one.parent else ''}{'; children: ' + ', '.join(c.name for c in one.children) if one.children else ''}"]
        low, high = sy.bounds([one])
        lines.append(f"  in the world from {short(low)} to {short(high)}")
        if one.type == "MESH":
            data = one.data
            sides = {}
            for face in data.polygons:
                sides[min(len(face.vertices), 5)] = sides.get(min(len(face.vertices), 5), 0) + 1
            kinds = ", ".join(f"{count:,} {'tris' if side == 3 else 'quads' if side == 4 else 'ngons'}" for side, count in sorted(sides.items()))
            shown = one.evaluated_get(bpy.context.evaluated_depsgraph_get()).data
            lines.append(f"  mesh {data.name}: {len(data.vertices):,} verts, {len(data.edges):,} edges, {len(data.polygons):,} faces ({kinds}); with modifiers {len(shown.polygons):,} faces; used by {data.users}")
            lines.append(f"  UV maps: {', '.join(layer.name + ('*' if layer.active_render else '') for layer in data.uv_layers) or 'none'}; colour attributes: {', '.join(layer.name for layer in data.color_attributes) or 'none'}")
            if one.vertex_groups:
                lines.append(f"  vertex groups: {', '.join(group.name for group in list(one.vertex_groups)[:30])}")
            if data.shape_keys:
                lines.append(f"  shape keys: {', '.join(f'{key.name}={short(key.value)}' for key in data.shape_keys.key_blocks)}")
        if one.type == "ARMATURE":
            for bone in list(one.data.bones)[:80]:
                lines.append(f"  bone {bone.name}: {short(bone.head_local)} -> {short(bone.tail_local)}{' child of ' + bone.parent.name if bone.parent else ''}{'' if bone.use_deform else ' (no deform)'}{' constraints: ' + ', '.join(c.type for c in one.pose.bones[bone.name].constraints) if one.pose.bones[bone.name].constraints else ''}")
        if one.type in {"LIGHT", "CAMERA", "CURVE", "FONT"}:
            lines.append(f"  {settings_of(one.data)}")
        for mod in one.modifiers:
            lines.append(f"  modifier {mod.name} ({mod.type}): {settings_of(mod)}")
            for key in ("settings", "collision_settings"):
                if mod.type in {"CLOTH", "SOFT_BODY", "COLLISION"} and hasattr(mod, key) and getattr(mod, key) is not None:
                    lines.append(f"    {settings_of(getattr(mod, key))}")
        for system in one.particle_systems:
            lines.append(f"  particles {system.name}: {settings_of(system.settings)}")
        for con in one.constraints:
            lines.append(f"  constraint {con.name} ({con.type}): {settings_of(con)}")
        for index, slot in enumerate(one.material_slots):
            used = sum(1 for face in one.data.polygons if face.material_index == index) if one.type == "MESH" else ""
            lines.append(f"  material {index}: {slot.material.name if slot.material else 'empty slot'}{f' on {used:,} faces' if used != '' else ''}")
        if one.animation_data:
            action = one.animation_data.action
            for curve in list(sy.curves_of(action, one))[:20]:
                keys = curve.keyframe_points
                if len(keys):
                    lines.append(f"  animated {curve.data_path}[{curve.array_index}]: {len(keys)} keys, frames {short(keys[0].co.x)}-{short(keys[-1].co.x)}, {short(min(k.co.y for k in keys))}..{short(max(k.co.y for k in keys))}")
            for driver in one.animation_data.drivers:
                lines.append(f"  driver on {driver.data_path}: {driver.driver.expression}")
        text.append("\n".join(lines))
    return {"text": "\n\n".join(text)}


def tree_lines(tree, limit=80):
    lines = []
    for node in list(tree.nodes)[:limit]:
        inputs = []
        for socket in node.inputs:
            if socket.is_linked:
                inputs.append(f"{socket.name}<-{socket.links[0].from_node.name}.{socket.links[0].from_socket.name}")
            elif hasattr(socket, "default_value") and socket.enabled and not socket.hide_value:
                inputs.append(f"{socket.name}={short(socket.default_value)}")
        extra = settings_of(node, ("location", "width", "height", "label", "color", "use_custom_color", "hide", "select", "show_options", "show_preview", "show_texture", "mute", "parent", "warning_propagation", "location_absolute", "dimensions"))
        if getattr(node, "image", None):
            extra += f" size={node.image.size[0]}x{node.image.size[1]}"
        if getattr(node, "color_ramp", None):
            extra += " ramp=" + " ".join(f"{short(e.position)}:{short(e.color[:3])}" for e in node.color_ramp.elements)
        lines.append(f"  {node.name} ({node.bl_idname}) {extra} | {'; '.join(inputs)}")
    return lines


@op("materials")
def materials(args):
    name = args.get("name")
    if name:
        found = bpy.data.materials.get(name)
        if found is None:
            tree = bpy.data.node_groups.get(name) or (bpy.data.worlds.get(name).node_tree if bpy.data.worlds.get(name) else None)
            if tree is None:
                sy.mat(name)
            return {"text": "\n".join([f"{name} ({tree.bl_idname})", *tree_lines(tree)])}
        users = [one.name for one in bpy.data.objects if any(slot.material == found for slot in one.material_slots)]
        return {"text": "\n".join([f"{found.name}: used by {', '.join(users[:20]) or 'nothing'}", *(tree_lines(found.node_tree) if found.use_nodes else ["  no nodes"])])}
    lines = []
    for one in bpy.data.materials:
        users = sum(1 for o in bpy.data.objects if any(slot.material == one for slot in o.material_slots))
        core = next((node for node in one.node_tree.nodes if node.type == "BSDF_PRINCIPLED"), None) if one.use_nodes else None
        text = f"{one.name}  on {many(users, 'object')}"
        if core:
            def value(key):
                socket = core.inputs.get(key)
                return "" if socket is None else "textured" if socket.is_linked else short(socket.default_value[:3] if hasattr(socket.default_value, "__len__") else socket.default_value)
            text += f"  colour {value('Base Color')}, metallic {value('Metallic')}, roughness {value('Roughness')}, normal {value('Normal') if core.inputs['Normal'].is_linked else 'flat'}"
        pictures = [node.image.name for node in one.node_tree.nodes if node.type == "TEX_IMAGE" and node.image] if one.use_nodes else []
        lines.append(text + (f"  images: {', '.join(pictures)}" if pictures else ""))
    return {"text": "\n".join(lines) or "No materials yet."}


# ---- what this Blender can do ----

def props_text(props):
    lines = []
    for prop in props:
        if prop.identifier == "rna_type" or prop.is_hidden:
            continue
        kind = prop.type.lower()
        text = f"  {prop.identifier}: {kind}"
        with contextlib.suppress(Exception):
            if prop.type == "ENUM":
                choices = [item.identifier for item in prop.enum_items]
                text += f" {'|'.join(choices[:40])}{'…' if len(choices) > 40 else ''}"
                text += f" = {prop.default if not prop.is_enum_flag else set(prop.default_flag)}"
            elif prop.type in {"INT", "FLOAT"}:
                text += f"{f'[{prop.array_length}]' if prop.is_array else ''} = {short(list(prop.default_array) if prop.is_array else prop.default)}"
                if prop.soft_max < 1e6 or prop.soft_min > -1e6:
                    text += f" ({short(prop.soft_min)}..{short(prop.soft_max)})"
            elif prop.type == "POINTER":
                text += f" {prop.fixed_type.identifier}"
            elif prop.type in {"BOOLEAN", "STRING"}:
                text += f" = {short(prop.default)}"
        if prop.is_readonly:
            text += " (read only)"
        if prop.description:
            text += f"  # {prop.description[:110]}"
        lines.append(text)
    return lines


@op("api")
def api(args):
    query = str(args.get("query") or "").strip()
    if not query:
        raise Fix('Say what to look for: "bevel", "mesh.bevel", "ShaderNodeTexBrick", "ClothSettings", "particle size".')
    query = re.sub(r"^bpy\.(ops|types)\.", "", query)
    # A name that is there is shown in full.
    if re.fullmatch(r"\w+\.\w+", query):
        area, name = query.split(".")
        if hasattr(bpy.ops, area) and name in dir(getattr(bpy.ops, area)):
            rna = getattr(getattr(bpy.ops, area), name).get_rna_type()
            return {"text": "\n".join([f"bpy.ops.{query}(...)  {rna.description}", *props_text(rna.properties)])}
    kind = getattr(bpy.types, query, None)
    if kind is not None:
        lines = [f"bpy.types.{query}  {kind.bl_rna.description}", *props_text(kind.bl_rna.properties)]
        functions = [fn.identifier for fn in kind.bl_rna.functions]
        if functions:
            lines.append(f"  functions: {', '.join(functions[:60])}")
        if issubclass(kind, bpy.types.Node):
            lines += node_sockets(query)
        return {"text": "\n".join(lines[: int(args.get("limit") or 120)])}
    words = [word.lower() for word in re.split(r"[\s._]+", query) if word]
    found = []
    for area in dir(bpy.ops):
        if area.startswith("_"):
            continue
        for name in dir(getattr(bpy.ops, area)):
            full = f"{area}.{name}"
            with contextlib.suppress(Exception):
                rna = None
                hay = full.lower()
                if not all(word in hay for word in words):
                    rna = getattr(getattr(bpy.ops, area), name).get_rna_type()
                    hay += " " + (rna.name + " " + rna.description).lower()
                    if not all(word in hay for word in words):
                        continue
                rna = rna or getattr(getattr(bpy.ops, area), name).get_rna_type()
                found.append((0 if all(word in full for word in words) else 1, f"bpy.ops.{full}  {rna.description[:120]}"))
    for name in dir(bpy.types):
        with contextlib.suppress(Exception):
            kind = getattr(bpy.types, name)
            rna = kind.bl_rna
            if name.isupper() or re.search(r"_(PT|MT|OT|HT|UL)_", name):
                continue
            hay = (name + " " + rna.name + " " + rna.description).lower()
            if all(word in hay for word in words):
                found.append((0 if all(word in name.lower() for word in words) else 1, f"bpy.types.{name}  {rna.description[:120]}"))
            if len(words) <= 2:
                own = [prop for prop in rna.properties if all(word in (prop.identifier + " " + prop.name).lower() for word in words)] if not issubclass(kind, bpy.types.Node) else []
                base = rna.base
                own = [prop for prop in own if base is None or prop.identifier not in base.properties]
                found.extend((2, f"bpy.types.{name}.{prop.identifier}  {prop.description[:100]}") for prop in own[:3])
    found.sort(key=lambda entry: (entry[0], len(entry[1].split("  ")[0])))
    limit = int(args.get("limit") or 40)
    if not found:
        return {"text": f'Nothing in Blender {bpy.app.version_string} is called or described like "{query}". Try one word.'}
    return {"text": "\n".join(text for _, text in found[:limit]) + (f"\n… {len(found) - limit} more" if len(found) > limit else "") + "\nAsk again with one exact name for all its settings."}


def node_sockets(name):
    group = None
    try:
        group = bpy.data.node_groups.new("sy_probe", "GeometryNodeTree" if name.startswith("GeometryNode") or name.startswith("FunctionNode") else "CompositorNodeTree" if name.startswith("Compositor") else "ShaderNodeTree")
        node = group.nodes.new(name)
        lines = [f"  in  {socket.name} ({socket.type.lower()}){' = ' + short(socket.default_value) if hasattr(socket, 'default_value') else ''}" for socket in node.inputs]
        return lines + [f"  out {socket.name} ({socket.type.lower()})" for socket in node.outputs]
    except Exception:
        return []
    finally:
        if group:
            bpy.data.node_groups.remove(group)


# ---- pictures ----

def use_gpu():
    """Cycles on the graphics card, when there is one it can use. Says which."""
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
    except KeyError:
        return "CPU"
    for kind in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
        try:
            prefs.compute_device_type = kind
            prefs.get_devices()
        except Exception:
            continue
        cards = [device for device in prefs.devices if device.type == kind]
        if cards:
            for device in prefs.devices:
                device.use = device.type == kind
            return f"{kind} ({', '.join(card.name for card in cards)})"
    with contextlib.suppress(Exception):
        prefs.compute_device_type = "NONE"
    return "CPU"


@contextlib.contextmanager
def keeping(*pairs):
    """Puts settings back as they were."""
    kept = []
    for thing, names in pairs:
        for name in names.split():
            with contextlib.suppress(Exception):
                value = getattr(thing, name)
                kept.append((thing, name, value.copy() if hasattr(value, "copy") and not isinstance(value, bpy.types.ID) else tuple(value) if hasattr(value, "__len__") and not isinstance(value, str) else value))
    try:
        yield
    finally:
        for thing, name, value in kept:
            with contextlib.suppress(Exception):
                setattr(thing, name, value)


SIDES = {"front": (0, 0, True), "back": (180, 0, True), "right": (90, 0, True), "left": (-90, 0, True), "top": (0, 90, True), "bottom": (0, -90, True), "persp": (35, 22, False), "iso": (45, 35.264, True)}
RENDER = "engine resolution_x resolution_y resolution_percentage filepath film_transparent use_compositing use_sequencer use_border use_stamp pixel_aspect_x pixel_aspect_y"
warm = {"gpu": not bpy.app.background}


def read_picture(path):
    image = bpy.data.images.load(path, check_existing=False)
    try:
        width, height = image.size
        data = np.empty(width * height * 4, dtype=np.float32)
        image.pixels.foreach_get(data)
        return data.reshape(height, width, 4)
    finally:
        bpy.data.images.remove(image)


def write_picture(array, path, kind="PNG", quality=88):
    height, width = array.shape[:2]
    image = bpy.data.images.new("sy_picture", width, height, alpha=False)
    try:
        # The numbers are written as they are: they were already turned into what a screen shows.
        image.colorspace_settings.name = "sRGB"
        image.pixels.foreach_set(np.clip(array, 0, 1).astype(np.float32).ravel())
        image.filepath_raw = path
        image.file_format = kind
        try:
            image.save(quality=quality)
        except TypeError:
            image.save()
    finally:
        bpy.data.images.remove(image)
    return path


def shrink(array, factor):
    height, width = array.shape[0] // factor * factor, array.shape[1] // factor * factor
    return array[:height, :width].reshape(height // factor, factor, width // factor, factor, 4).mean(axis=(1, 3))


def warm_up(scene):
    # Without a window Blender only opens the graphics card for its first render; after one of a
    # few pixels the 3D view can be drawn too.
    if warm["gpu"]:
        return
    with keeping((scene.render, RENDER)):
        scene.render.engine = "BLENDER_WORKBENCH"
        scene.render.resolution_x = scene.render.resolution_y = 16
        scene.render.resolution_percentage = 100
        scene.render.use_compositing = scene.render.use_sequencer = False
        camera = None
        if scene.camera is None:
            camera = bpy.data.objects.new("sy_camera", bpy.data.cameras.new("sy_camera"))
            scene.collection.objects.link(camera)
            scene.camera = camera
        bpy.ops.render.render()
        if camera:
            data = camera.data
            bpy.data.objects.remove(camera)
            bpy.data.cameras.remove(data)
    # The view layer still lists the camera, as nothing, until it is told.
    bpy.context.view_layer.update()
    warm["gpu"] = True


def aim(view, focus, aspect, zoom, lens=50.0):
    """Where to stand for a view, so that the box around `focus` fills the picture: view matrix, projection, name."""
    text = str(view).strip().lower()
    scene = bpy.context.scene
    if text == "camera" or text.startswith("camera:"):
        camera = sy.obj(str(view)[7:], "CAMERA") if text.startswith("camera:") else scene.camera
        if camera is None:
            raise Fix("The scene has no camera. blender_light places one; or look from persp, front, or an angle such as \"40,25\".")
        return camera, None, None, camera.name
    if text in SIDES:
        azimuth, elevation, flat = SIDES[text]
    else:
        match = re.fullmatch(r"\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*(ortho)?\s*", text)
        if not match:
            raise Fix(f'"{view}" is not a view. Use {", ".join(SIDES)}, camera, or an angle: "40,25" is 40 degrees to the right of the front and 25 up.')
        azimuth, elevation, flat = float(match[1]), float(match[2]), bool(match[3])
    low, high = sy.bounds(focus) if focus else (Vector((-1, -1, -1)), Vector((1, 1, 1)))
    centre = (low + high) / 2
    turn = Matrix.Rotation(math.radians(azimuth), 4, "Z") @ Matrix.Rotation(math.radians(90 - elevation), 4, "X")
    corners = [Vector((x, y, z)) for x in (low.x, high.x) for y in (low.y, high.y) for z in (low.z, high.z)]
    local = [turn.inverted() @ (corner - centre) for corner in corners]
    span = max((high - low).length, 1e-3)
    if flat:
        half = max(max(abs(point.x) for point in local) / aspect, max(abs(point.y) for point in local), 1e-4) * 1.08 / zoom
        near, far = 0.01, span * 6 + 10
        eye = Matrix.Translation(centre) @ turn @ Matrix.Translation((0, 0, span * 2 + 1))
        projection = Matrix(((1 / (half * aspect), 0, 0, 0), (0, 1 / half, 0, 0), (0, 0, -2 / (far - near), -(far + near) / (far - near)), (0, 0, 0, 1)))
    else:
        tall = math.tan(math.atan(18.0 / lens))
        distance = max(max(abs(point.x) / (tall * aspect) + point.z, abs(point.y) / tall + point.z) for point in local) * 1.06 / zoom
        distance = max(distance, 1e-3)
        near, far = max(distance / 1000, 1e-4), distance + span * 20 + 100
        eye = Matrix.Translation(centre) @ turn @ Matrix.Translation((0, 0, distance))
        projection = Matrix(((1 / (tall * aspect), 0, 0, 0), (0, 1 / tall, 0, 0), (0, 0, -(far + near) / (far - near), -2 * far * near / (far - near)), (0, 0, -1, 0)))
    return None, eye, projection, text




def on_screen(view, projection, point, width, height):
    spot = projection @ view @ Vector((*point, 1.0))
    if spot.w <= 1e-6:
        return None
    return (spot.x / spot.w * 0.5 + 0.5) * width, (spot.y / spot.w * 0.5 + 0.5) * height


def draw_labels(names, view, projection, width, height):
    import blf
    import gpu
    from gpu_extras.batch import batch_for_shader
    gpu.matrix.push()
    gpu.matrix.push_projection()
    try:
        gpu.matrix.load_matrix(Matrix.Identity(4))
        gpu.matrix.load_projection_matrix(Matrix(((2 / width, 0, 0, -1), (0, 2 / height, 0, -1), (0, 0, -1, 0), (0, 0, 0, 1))))
        gpu.state.blend_set("ALPHA")
        gpu.state.depth_test_set("NONE")
        shader = gpu.shader.from_builtin("UNIFORM_COLOR")
        blf.size(0, 24)
        taken = []
        for name, point in names:
            spot = on_screen(view, projection, point, width, height)
            if not spot or not (0 <= spot[0] <= width and 0 <= spot[1] <= height):
                continue
            wide, tall = blf.dimensions(0, name)
            x, y = min(max(spot[0] - wide / 2, 6), width - wide - 6), min(max(spot[1], 6), height - tall - 6)
            for _ in range(12):
                if any(abs(x - other[0]) < (wide + other[2]) / 2 + 12 and abs(y - other[1]) < 32 for other in taken):
                    y += 32
            taken.append((x, y, wide))
            shader.bind()
            shader.uniform_float("color", (0, 0, 0, 0.62))
            batch_for_shader(shader, "TRI_FAN", {"pos": [(x - 6, y - 7, 0), (x + wide + 6, y - 7, 0), (x + wide + 6, y + 23, 0), (x - 6, y + 23, 0)]}).draw(shader)
            blf.position(0, x, y, 0)
            blf.color(0, 1, 1, 1, 1)
            blf.draw(0, name)
    finally:
        gpu.matrix.pop()
        gpu.matrix.pop_projection()


SHADING = "type light studio_light color_type single_color background_type background_color show_cavity cavity_type cavity_ridge_factor cavity_valley_factor curvature_ridge_factor curvature_valley_factor show_shadows shadow_intensity show_xray xray_alpha show_xray_wireframe xray_alpha_wireframe show_backface_culling show_object_outline use_scene_lights use_scene_world use_scene_lights_render use_scene_world_render studiolight_intensity wireframe_color_type show_specular_highlight"
OVERLAY = "show_overlays show_floor show_ortho_grid show_axis_x show_axis_y show_axis_z show_wireframes wireframe_threshold wireframe_opacity show_face_orientation show_bones show_extras show_relationship_lines show_cursor show_outline_selected show_object_origins show_object_origins_all show_text show_stats show_motion_paths bone_wire_alpha show_annotation show_fade_inactive show_light_colors"


def viewport(style, view, projection, camera, width, height, labels, args):
    """Draws the 3D view as a person has it on the screen."""
    import gpu
    scene, layer = bpy.context.scene, bpy.context.view_layer
    with sy.view3d() as area:
        if area is None:
            raise Fix("This Blender has no 3D view open. In its window, switch to the Layout workspace.")
        space = area.spaces.active
        region = next(one for one in area.regions if one.type == "WINDOW")
        shading, overlay = space.shading, space.overlay
        old_type = shading.type
        with keeping((shading, SHADING), (overlay, OVERLAY), (scene.render, "engine"), (space, "clip_start clip_end")):
            shading.type = "SOLID"
            overlay.show_overlays = True
            overlay.show_floor = overlay.show_ortho_grid = overlay.show_axis_x = overlay.show_axis_y = bool(args.get("grid"))
            overlay.show_axis_z = overlay.show_cursor = overlay.show_outline_selected = overlay.show_object_origins = overlay.show_text = overlay.show_stats = overlay.show_relationship_lines = False
            overlay.show_extras = bool(args.get("extras")) or style in {"wire", "bones"}
            overlay.show_bones = style in {"wire", "bones", "xray"} or bool(args.get("extras"))
            overlay.show_wireframes = style in {"edges", "wire"}
            overlay.wireframe_threshold = 1.0
            overlay.show_face_orientation = style == "normals"
            shading.show_xray = style in {"xray", "bones"}
            shading.xray_alpha = 0.45
            shading.light = "STUDIO"
            shading.color_type = {"parts": "RANDOM", "texture": "TEXTURE", "uv": "TEXTURE", "weights": "VERTEX", "colours": "VERTEX", "normals": "SINGLE"}.get(style, "MATERIAL")
            shading.show_cavity = True
            shading.cavity_type = "BOTH"
            shading.show_shadows = style in {"solid", "parts"}
            shading.shadow_intensity = 0.35
            shading.show_object_outline = style not in {"material"}
            shading.show_backface_culling = False
            shading.background_type = "VIEWPORT"
            shading.background_color = (0.13, 0.14, 0.16)
            if style == "wire":
                shading.type = "WIREFRAME"
            elif style == "material":
                scene.render.engine = sy.eevee()
                shading.type = "MATERIAL"
                shading.use_scene_lights = shading.use_scene_world = False
                overlay.show_overlays = False
            graph = bpy.context.evaluated_depsgraph_get()
            if camera is not None:
                shown = camera.evaluated_get(graph)
                view, projection = shown.matrix_world.normalized().inverted(), camera.calc_matrix_camera(graph, x=width, y=height)
            else:
                view = view.inverted()
            off = gpu.types.GPUOffScreen(width, height)
            try:
                for _ in range(3 if style == "material" else 1):
                    off.draw_view3d(scene, layer, space, region, view, projection, do_color_management=True)
                with off.bind():
                    if labels:
                        draw_labels(labels, view, projection, width, height)
                    pixels = gpu.state.active_framebuffer_get().read_color(0, 0, width, height, 4, 0, "UBYTE")
                pixels.dimensions = width * height * 4
                array = np.array(pixels, dtype=np.uint8).reshape(height, width, 4).astype(np.float32) / 255
            finally:
                off.free()
            shading.type = old_type if old_type != "MATERIAL" else "SOLID"
        array[:, :, 3] = 1
        return array, view, projection


def rendered(style, eye, projection, camera, width, height, args, folder):
    """A quick real render from any side, with the scene's own light and materials."""
    scene = bpy.context.scene
    extra = None
    path = os.path.join(folder, "sy_look.png")
    cycles = getattr(scene, "cycles", None)
    pairs = [(scene.render, RENDER), (scene, "camera"), (scene.render.image_settings, "file_format color_mode color_depth"), (scene.eevee, "taa_render_samples")]
    if cycles:
        pairs.append((cycles, "samples use_denoising device use_adaptive_sampling adaptive_threshold time_limit"))
    with keeping(*pairs):
        engine = str(args.get("engine") or "").lower() or ("cycles" if scene.render.engine == "CYCLES" else "eevee")
        scene.render.engine = "CYCLES" if engine == "cycles" else sy.eevee()
        samples = int(args.get("samples") or (48 if engine == "cycles" else 32))
        if engine == "cycles" and cycles:
            cycles.samples, cycles.use_denoising, cycles.use_adaptive_sampling = samples, True, True
            cycles.device = "GPU" if use_gpu() != "CPU" else "CPU"
        else:
            scene.eevee.taa_render_samples = samples
        if camera is None:
            extra = bpy.data.objects.new("sy_camera", bpy.data.cameras.new("sy_camera"))
            scene.collection.objects.link(extra)
            extra.matrix_world = eye
            flat = projection[3][3] == 1
            extra.data.clip_end = 1e5
            extra.data.clip_start = 0.005
            extra.data.sensor_fit = "VERTICAL"
            if flat:
                extra.data.type = "ORTHO"
                extra.data.ortho_scale = 2 / projection[1][1]
            else:
                extra.data.angle = 2 * math.atan(1 / projection[1][1])
            camera = extra
        scene.camera = camera
        scene.render.resolution_x, scene.render.resolution_y, scene.render.resolution_percentage = width, height, 100
        scene.render.use_sequencer = scene.render.use_border = scene.render.film_transparent = False
        scene.render.image_settings.file_format, scene.render.image_settings.color_mode = "PNG", "RGB"
        scene.render.filepath = path
        try:
            bpy.ops.render.render(write_still=True)
        finally:
            if extra:
                data = extra.data
                bpy.data.objects.remove(extra)
                bpy.data.cameras.remove(data)
    array = read_picture(path)
    os.remove(path)
    array[:, :, 3] = 1
    return array


@contextlib.contextmanager
def only(names, hide):
    """Shows only some objects while a picture is taken."""
    if not names and not hide:
        yield
        return
    scene = bpy.context.scene
    keep = set()
    for one in names:
        keep.add(one)
        keep.update(one.children_recursive)
    gone = [one for one in scene.objects if (names and one not in keep and one.type not in {"LIGHT", "CAMERA"}) or one in hide]
    before = [(one, one.hide_get(), one.hide_render) for one in gone]
    try:
        for one in gone:
            one.hide_set(True)
            one.hide_render = True
        yield
    finally:
        for one, here, render in before:
            one.hide_set(here)
            one.hide_render = render


@contextlib.contextmanager
def painted(style, focus, args):
    """For "weights" and "uv": a colour attribute or a checker on the objects while the picture is taken."""
    if style == "weights":
        name = args.get("group")
        made = []
        for one in [one for one in bpy.context.scene.objects if one.type == "MESH" and one.vertex_groups]:
            group = one.vertex_groups.get(name) if name else one.vertex_groups[0]
            if group is None:
                continue
            values = np.zeros(len(one.data.vertices), dtype=np.float32)
            for vert in one.data.vertices:
                for entry in vert.groups:
                    if entry.group == group.index:
                        values[vert.index] = entry.weight
            t = values[:, None]
            tint = np.concatenate([np.clip(1.6 * t - 0.4, 0, 1), np.clip(1 - np.abs(2 * t - 1) * 1.1, 0, 1), np.clip(1 - 1.8 * t, 0, 1), np.ones_like(t)], axis=1)
            attribute = one.data.color_attributes.new("sy_weights", "FLOAT_COLOR", "POINT")
            attribute.data.foreach_set("color", tint.astype(np.float32).ravel())
            made.append((one.data, one.data.color_attributes.active_color_index))
            one.data.color_attributes.active_color = attribute
        if not made:
            raise Fix(f"No object has a vertex group{f' called {name}' if name else ''}.")
        try:
            yield
        finally:
            for data, index in made:
                data.color_attributes.remove(data.color_attributes["sy_weights"])
                with contextlib.suppress(Exception):
                    data.color_attributes.active_color_index = index
        return
    if style == "uv":
        image = bpy.data.images.new("sy_checker", 1024, 1024)
        image.generated_type = "COLOR_GRID"
        paint = bpy.data.materials.new("sy_checker")
        paint.use_nodes = True
        node = paint.node_tree.nodes.new("ShaderNodeTexImage")
        node.image = image
        paint.node_tree.nodes.active = node
        paint.node_tree.links.new(node.outputs[0], paint.node_tree.nodes["Principled BSDF"].inputs["Base Color"])
        old = []
        for one in bpy.context.scene.objects:
            if one.type == "MESH" and one.data.name not in {entry[0].name for entry in old}:
                old.append((one.data, list(one.data.materials), [face.material_index for face in one.data.polygons]))
                for index in range(len(one.data.materials)):
                    one.data.materials[index] = paint
                if not one.data.materials:
                    one.data.materials.append(paint)
        try:
            yield
        finally:
            for data, slots, faces in old:
                data.materials.clear()
                for slot in slots:
                    data.materials.append(slot)
                data.polygons.foreach_set("material_index", faces)
                data.update()
            bpy.data.materials.remove(paint)
            bpy.data.images.remove(image)
        return
    yield


STYLES = ["solid", "edges", "wire", "xray", "parts", "material", "render", "normals", "uv", "texture", "weights", "bones", "colours"]


@op("look")
def look(args):
    scene = bpy.context.scene
    folder, name = args["folder"], args["file"]
    style = args.get("style") or "solid"
    if style not in STYLES:
        raise Fix(f'style is one of {", ".join(STYLES)}.')
    views = args.get("views") or ["persp"]
    if isinstance(views, str):
        views = [views]
    views = views[:9]
    frames = args.get("frames") or [None]
    frames = frames[:9]
    focus = sy.objs(args.get("focus"), empty_ok=True)
    alone = focus if args.get("only") else []
    if args.get("only") and not focus:
        raise Fix("only: true needs focus, the objects to show.")
    hide = sy.objs(args.get("hide"), empty_ok=True)
    visible = [one for one in scene.objects if one.visible_get() and one.type not in {"LIGHT", "CAMERA", "SPEAKER", "LIGHT_PROBE"} and one not in hide and not (one.type == "EMPTY" and not one.instance_collection)]
    shots = [(view, frame) for frame in frames for view in views]
    across = 1 if len(shots) == 1 else 2 if len(shots) in (2, 4) else 3
    whole = int(args.get("width") or (1200 if len(shots) == 1 else 1500))
    width = max(min(whole // across, 2400), 160)
    aspect = float(args.get("aspect") or (scene.render.resolution_x / scene.render.resolution_y if any(str(view).lower().startswith("camera") for view in views) else 4 / 3 if len(shots) > 1 else 1.4))
    height = int(width / aspect)
    zoom = min(max(float(args.get("zoom") or 1), 0.05), 50)
    tiles, seen, spots = [], [], []
    at = scene.frame_current
    warm_up(scene)
    # What an operator left selected would be drawn in orange.
    chosen = [one for one in bpy.context.view_layer.objects if one is not None and one.select_get()]
    for one in chosen:
        one.select_set(False)
    try:
        with only(alone, hide), painted(style, focus, args):
            for view, frame in shots:
                if frame is not None:
                    scene.frame_set(int(frame))
                bpy.context.view_layer.update()
                camera, eye, projection, title = aim(view, focus or visible, width / height, zoom, float(args.get("lens") or 50))
                if style == "render":
                    array = rendered(style, eye, projection, camera, width, height, args, folder)
                else:
                    sharp = 2 if width <= 1200 else 1
                    names = [(one.name, sum(sy.bounds([one]), Vector()) / 2) for one in (focus or visible)[:40]] if args.get("labels") else []
                    array, matrix, lens = viewport(style, eye, projection, camera, width * sharp, height * sharp, names, args)
                    if sharp > 1:
                        array = shrink(array, sharp)
                    if args.get("boxes") and not spots:
                        for one in (focus or visible):
                            low, high = sy.bounds([one])
                            points = [on_screen(matrix, lens, (x, y, z), width, height) for x in (low.x, high.x) for y in (low.y, high.y) for z in (low.z, high.z)]
                            points = [point for point in points if point]
                            if points:
                                left, right = min(p[0] for p in points), max(p[0] for p in points)
                                down, up = min(p[1] for p in points), max(p[1] for p in points)
                                if right > 0 and left < width and up > 0 and down < height:
                                    spots.append(f"  {one.name}: x {left:.0f}-{right:.0f}, y {height - up:.0f}-{height - down:.0f}")
                tiles.append(array)
                seen.append(f"{title}{f' at frame {frame}' if frame is not None else ''}")
    finally:
        for one in chosen:
            one.select_set(True)
        if scene.frame_current != at:
            scene.frame_set(at)
    if len(tiles) > 1:
        rows = []
        gap = 4
        for start in range(0, len(tiles), across):
            row = tiles[start:start + across]
            while len(row) < across:
                row.append(np.ones_like(tiles[0]) * 0.05)
            rows.append(np.concatenate([part for tile in row for part in (tile, np.ones((height, gap, 4), dtype=np.float32))][:-1], axis=1))
        sheet = np.concatenate([part for row in reversed(rows) for part in (row, np.ones((gap, rows[0].shape[1], 4), dtype=np.float32))][:-1], axis=0)
    else:
        sheet = tiles[0]
    full = write_picture(sheet, os.path.join(folder, name + ".png"))
    small = write_picture(sheet, os.path.join(folder, name + ".jpg"), "JPEG", 86)
    where = f"{style}, " + (f"left to right, top to bottom: {', '.join(seen)}" if len(seen) > 1 else seen[0])
    if focus:
        where += f"; around {', '.join(one.name for one in focus[:6])}{'…' if len(focus) > 6 else ''}"
    text = where + (f"\nWhere things are ({width}x{height} picture):\n" + "\n".join(spots[:40]) if spots else "")
    return {"text": text, "images": [{"path": full, "small": small, "caption": where}]}


@op("compare")
def compare(args):
    """A picture of the scene beside (or mixed with) a reference picture."""
    folder, name = args["folder"], args["file"]
    if not os.path.exists(args["reference"]):
        raise Fix(f"There is no picture at {args['reference']}.")
    want = read_picture(args["reference"])
    result = look({**args, "views": [(args.get("views") or ["camera"])[0] if not isinstance(args.get("views"), str) else args["views"]], "aspect": want.shape[1] / want.shape[0], "width": 760, "file": name + "_part"})
    have = read_picture(result["images"][0]["path"])
    rows, columns = have.shape[:2]
    ys, xs = (np.arange(rows) * want.shape[0] / rows).astype(int), (np.arange(columns) * want.shape[1] / columns).astype(int)
    scaled = want[ys][:, xs].copy()
    scaled[:, :, 3] = 1
    parts = [scaled, np.ones((rows, 4, 4), dtype=np.float32), have]
    if args.get("mix"):
        parts += [np.ones((rows, 4, 4), dtype=np.float32), scaled * 0.5 + have * 0.5]
    sheet = np.concatenate(parts, axis=1)
    for old in (result["images"][0]["path"], result["images"][0]["small"]):
        os.remove(old)
    full = write_picture(sheet, os.path.join(folder, name + ".png"))
    small = write_picture(sheet, os.path.join(folder, name + ".jpg"), "JPEG", 86)
    return {"text": f"Left the reference, right the scene ({result['text'].splitlines()[0]}){', then both mixed' if args.get('mix') else ''}.", "images": [{"path": full, "small": small, "caption": "Reference and scene"}]}


# ---- what is wrong ----

def uv_report(target, bm=None):
    """How the UVs are: islands, outside, overlap, stretch, texture density."""
    own = bm is None
    if own:
        bm = bmesh.new()
        bm.from_mesh(target.data)
    layer = bm.loops.layers.uv.active
    if layer is None:
        if own:
            bm.free()
        return None
    scale = target.matrix_world.to_scale()
    outside = flat = 0
    ratios, weights = [], []
    corners = []
    for face in bm.faces:
        uv = [loop[layer].uv for loop in face.loops]
        area = abs(sum(uv[i].x * uv[(i + 1) % len(uv)].y - uv[(i + 1) % len(uv)].x * uv[i].y for i in range(len(uv)))) / 2
        real = face.calc_area() * abs(scale.x * scale.y * scale.z) ** (2 / 3)
        if any(point.x < -1e-4 or point.x > 1.0001 or point.y < -1e-4 or point.y > 1.0001 for point in uv):
            outside += 1
        if area < 1e-12:
            flat += real > 1e-10
        elif real > 1e-12:
            ratios.append(math.sqrt(area / real))
            weights.append(real)
        corners.append(uv)
    # Overlap: the faces are drawn on a coarse grid and cells hit by more than one are counted.
    size = 512
    grid = np.zeros((size, size), dtype=np.int32)
    # Of a very fine mesh every nth face tells enough. Faces that spread a tiling texture over many
    # squares would each cover the whole grid, so there is also a limit on the cells looked at.
    budget = 4_000_000
    for uv in corners[::max(1, len(corners) // 12000)]:
        if budget < 0:
            break
        for i in range(1, len(uv) - 1):
            a, b, c = uv[0], uv[i], uv[i + 1]
            shift = (math.floor((a.x + b.x + c.x) / 3), math.floor((a.y + b.y + c.y) / 3))
            px = np.array([a.x - shift[0], b.x - shift[0], c.x - shift[0]]) * size
            py = np.array([a.y - shift[1], b.y - shift[1], c.y - shift[1]]) * size
            x0, x1, y0, y1 = max(int(px.min()), 0), min(int(px.max()) + 1, size), max(int(py.min()), 0), min(int(py.max()) + 1, size)
            if x1 <= x0 or y1 <= y0:
                continue
            budget -= (x1 - x0) * (y1 - y0) + 200
            gx, gy = np.meshgrid(np.arange(x0, x1) + 0.5, np.arange(y0, y1) + 0.5)
            d = (py[1] - py[2]) * (px[0] - px[2]) + (px[2] - px[1]) * (py[0] - py[2])
            if abs(d) < 1e-9:
                continue
            u = ((py[1] - py[2]) * (gx - px[2]) + (px[2] - px[1]) * (gy - py[2])) / d
            v = ((py[2] - py[0]) * (gx - px[2]) + (px[0] - px[2]) * (gy - py[2])) / d
            grid[y0:y1, x0:x1] += ((u > 0) & (v > 0) & (u + v < 1)).astype(np.int32)
    used = int((grid > 0).sum())
    twice = int((grid > 1).sum())
    # Islands: faces joined over edges whose corners share their UVs.
    parent = list(range(len(bm.faces)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    bm.faces.index_update()
    for edge in bm.edges:
        if len(edge.link_loops) == 2:
            a, b = edge.link_loops
            if (a[layer].uv - b.link_loop_next[layer].uv).length < 1e-5 and (a.link_loop_next[layer].uv - b[layer].uv).length < 1e-5:
                parent[root(a.face.index)] = root(b.face.index)
    islands = len({root(i) for i in range(len(bm.faces))})
    if own:
        bm.free()
    if ratios:
        order = np.argsort(ratios)
        r, w = np.array(ratios)[order], np.array(weights)[order]
        cut = np.cumsum(w) / w.sum()
        low, mid, high = (float(r[min(np.searchsorted(cut, q), len(r) - 1)]) for q in (0.05, 0.5, 0.95))
    else:
        low = mid = high = 0.0
    return {"islands": islands, "outside": outside, "flat": flat, "used": used / size ** 2, "overlap": twice / used if used else 0.0, "density": mid, "spread": high / low if low else 0.0}


def check_mesh(one):
    problems, notes = [], []
    bm = bmesh.new()
    bm.from_mesh(one.data)
    loose = sum(1 for vert in bm.verts if not vert.link_edges)
    wires = sum(1 for edge in bm.edges if not edge.link_faces)
    many_faces = sum(1 for edge in bm.edges if len(edge.link_faces) > 2)
    border = sum(1 for edge in bm.edges if len(edge.link_faces) == 1)
    thin = sum(1 for face in bm.faces if face.calc_area() < 1e-10)
    ngons = sum(1 for face in bm.faces if len(face.verts) > 4)
    against = sum(1 for edge in bm.edges if len(edge.link_loops) == 2 and edge.link_loops[0].vert == edge.link_loops[1].vert)
    size = max(one.dimensions) or 1
    double = len(bm.verts) - len(set((round(vert.co.x / size * 1e5), round(vert.co.y / size * 1e5), round(vert.co.z / size * 1e5)) for vert in bm.verts))
    volume = bm.calc_volume(signed=True) if not border and not many_faces and bm.faces else None
    if not bm.faces:
        problems.append("has no faces")
    if loose:
        problems.append(f"{many(loose, 'loose vert')}")
    if wires and bm.faces:
        problems.append(f"{many(wires, 'edge')} without a face")
    if many_faces:
        problems.append(f"{many(many_faces, 'edge')} with more than two faces (not a solid)")
    if thin:
        problems.append(f"{many(thin, 'face')} without area")
    if against:
        problems.append(f"{many(against, 'edge')} where neighbouring faces look opposite ways: recalculate the normals")
    if volume is not None and volume < -1e-12:
        problems.append("inside out: all normals look inwards")
    if double:
        notes.append(f"{many(double, 'vert')} on top of another (merge by distance, unless parts were joined on purpose)")
    if border:
        notes.append(f"open: {many(border, 'border edge')}")
    if ngons:
        notes.append(many(ngons, "ngon"))
    report = uv_report(one, bm)
    bm.free()
    scale = one.matrix_world.to_scale()
    if one.matrix_world.determinant() < 0:
        problems.append("mirrored by a negative scale: apply it")
    elif max(scale) / max(min(scale), 1e-9) > 1.05:
        problems.append(f"uneven scale {short(scale)}: apply it, or bevels, cloth and textures come out uneven")
    elif abs(scale.x - 1) > 0.01:
        notes.append(f"scale {short(scale.x)} not applied")
    slots = [slot.material for slot in one.material_slots]
    if not slots or not any(slots):
        problems.append("has no material")
    elif any(slot is None for slot in slots):
        used = {face.material_index for face in one.data.polygons}
        if any(slot is None and index in used for index, slot in enumerate(slots)):
            problems.append("faces with an empty material slot")
    pictured = any(slot and slot.use_nodes and any(node.type == "TEX_IMAGE" for node in slot.node_tree.nodes) for slot in slots)
    if report is None:
        (problems if pictured else notes).append("has no UV map" + (" although its material uses a picture" if pictured else ""))
    else:
        if report["flat"]:
            problems.append(f"{many(report['flat'], 'face')} with no room in the UV map")
        if report["overlap"] > 0.02:
            notes.append(f"UVs overlap ({report['overlap']:.0%} of the used area; fine for tiling textures, not for baking)")
        if report["outside"]:
            notes.append(f"{many(report['outside'], 'face')} outside the UV square (fine for tiling textures)")
        if report["spread"] > 4:
            notes.append(f"uneven texture density (x{report['spread']:.1f} between parts)")
    rig = next((mod.object for mod in one.modifiers if mod.type == "ARMATURE" and mod.object), None)
    if rig:
        names = {bone.name for bone in rig.data.bones if bone.use_deform}
        deform = {group.index for group in one.vertex_groups if group.name in names}
        free = sum(1 for vert in one.data.vertices if not any(entry.group in deform and entry.weight > 0.001 for entry in vert.groups))
        if free:
            problems.append(f"{many(free, 'vert')} follow no bone of {rig.name}")
    for mod in one.modifiers:
        for key in ("object", "target", "mirror_object", "curve"):
            if key in mod.bl_rna.properties and mod.type in {"ARMATURE", "BOOLEAN", "CURVE", "LATTICE", "SHRINKWRAP", "HOOK", "SURFACE_DEFORM"} and key != "mirror_object" and getattr(mod, key, None) is None and not (mod.type == "BOOLEAN" and mod.operand_type == "COLLECTION"):
                problems.append(f"modifier {mod.name} has no {key}")
    return problems, notes


@op("check")
def check(args):
    scene = bpy.context.scene
    chosen = sy.objs(args.get("focus"), empty_ok=True) or list(scene.objects)
    lines, bad = [], 0
    looked = {}
    counts = {"mesh": 0, "uv": 0, "material": 0, "picture": 0}
    for one in chosen:
        if one.type != "MESH":
            continue
        counts["mesh"] += 1
        if one.data.name in looked and not one.modifiers:
            # A copy that shares its mesh has the mesh's faults, not faults of its own.
            looked[one.data.name] += 1
            counts["uv"] += bool(one.data.uv_layers)
            counts["material"] += any(slot.material for slot in one.material_slots)
            continue
        looked.setdefault(one.data.name, 1)
        problems, notes = check_mesh(one)
        counts["uv"] += bool(one.data.uv_layers)
        counts["material"] += any(slot.material for slot in one.material_slots)
        bad += len(problems)
        if problems or (notes and args.get("notes", True)):
            lines.append(f"{one.name}: {'; '.join([f'PROBLEM {text}' for text in problems] + (notes if args.get('notes', True) else []))}")
    general = []
    for image in bpy.data.images:
        if image.source == "FILE" and not image.packed_file:
            path = bpy.path.abspath(image.filepath)
            if not os.path.exists(path):
                bad += 1
                general.append(f"PROBLEM picture {image.name} is missing: {path}")
        elif image.source == "GENERATED" and image.users and image.is_dirty:
            general.append(f"picture {image.name} is only in memory: save it or pack it")
        counts["picture"] += image.source in {"FILE", "GENERATED"} and image.users > 0
    if not args.get("focus"):
        if scene.camera is None:
            general.append("no camera")
        if not any(one.type == "LIGHT" for one in scene.objects) and not (scene.world and scene.world.use_nodes and any(node.type in {"TEX_ENVIRONMENT", "TEX_SKY"} for node in scene.world.node_tree.nodes)):
            general.append("no light")
        if not bpy.data.filepath:
            general.append("the file was never saved")
        rigs = [one for one in scene.objects if one.type == "ARMATURE"]
        cloth = [one.name for one in scene.objects if any(mod.type == "CLOTH" for mod in one.modifiers)]
        dust = [one.name for one in scene.objects if one.particle_systems]
        actions = [one.name for one in scene.objects if one.animation_data and one.animation_data.action]
        faces = 0
        graph = bpy.context.evaluated_depsgraph_get()
        for one in scene.objects:
            if one.type == "MESH":
                faces += len(one.evaluated_get(graph).data.polygons)
        general.append(f"What there is: {many(counts['mesh'], 'mesh object')} ({many(faces, 'face')}), {counts['uv']} with a UV map, {counts['material']} with a material; {many(len([m for m in bpy.data.materials if m.users]), 'material')}, {many(counts['picture'], 'picture')}; "
                       f"skeletons: {', '.join(f'{rig.name} ({len(rig.data.bones)} bones)' for rig in rigs) or 'none'}; cloth: {', '.join(cloth) or 'none'}; particles: {', '.join(dust) or 'none'}; animated: {', '.join(actions[:12]) or 'none'}")
    head = f"{many(bad, 'problem')} found." if bad else "No problems found."
    return {"text": "\n".join([head, *general, *lines]), "problems": bad}
