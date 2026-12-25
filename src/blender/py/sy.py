# What the tools are made of, and what an agent's own scripts may use: `sy` is there in every
# blender_run. Everything here works without a window and leaves Blender in Object mode.
import ast
import contextlib
import difflib
import fnmatch
import math
import os
import re
import types

import bmesh
import bpy
import numpy as np
from mathutils import Euler, Matrix, Quaternion, Vector


class Fix(Exception):
    """A mistake the caller can fix, said in words it can act on."""


# ---- the list of what can be asked for ----

class Op:
    def __init__(self, fn, changes, resets):
        self.fn, self.changes, self.resets = fn, changes, resets


OPS = {}


def op(name, changes=False, resets=False):
    def add(fn):
        OPS[name] = Op(fn, changes, resets)
        return fn
    return add


NAMESPACE = {}


def forget():
    """After an undo or another file, what a script had stored points at things that are gone: using it would crash Blender."""
    def plain(value, depth=0):
        if value is None or isinstance(value, (bool, int, float, str, bytes, types.ModuleType, types.FunctionType, type, np.ndarray)):
            return True
        if isinstance(value, (Vector, Matrix, Euler, Quaternion)):
            return not getattr(value, "is_wrapped", False)
        if depth > 4:
            return False
        if isinstance(value, (list, tuple, set)):
            return all(plain(one, depth + 1) for one in value)
        if isinstance(value, dict):
            return all(plain(one, depth + 1) for one in value.values())
        return False
    for key in [key for key, value in NAMESPACE.items() if not key.startswith("__") and not plain(value)]:
        del NAMESPACE[key]


def explain(err):
    text = str(err).strip()
    text = re.sub(r"^Error: ", "", text)
    if isinstance(err, RuntimeError) and "context is incorrect" in text:
        text += "\nThe operator needs another mode, selection or active object. sy.acting([objects], mode=\"EDIT\") sets all three."
    return f"{type(err).__name__}: {text}" if not isinstance(err, RuntimeError) else text


def no_path(prop, name):
    """Settings that name a file or a folder are not set as data: which files a tool may reach is decided before it is called."""
    if prop.type == "STRING" and prop.subtype in {"FILE_PATH", "DIR_PATH", "FILEPATH", "DIRPATH", "FILE_NAME"}:
        raise Fix(f'"{name}" is a path, and those are not set here. Pictures go through blender_material and blender_light, files through blender_file; for anything else use blender_run.')


# ---- finding things ----

def near(name, names):
    close = difflib.get_close_matches(str(name), list(names), 3, 0.5) or [one for one in names if str(name).lower() in one.lower()][:3]
    return f' Did you mean {", ".join(close)}?' if close else ""


def obj(name, kind=None):
    """The object of that name. kind: "MESH", "ARMATURE"…"""
    if isinstance(name, bpy.types.Object):
        found = name
    else:
        found = bpy.data.objects.get(str(name))
    if found is None:
        raise Fix(f'There is no object "{name}".{near(name, bpy.data.objects.keys()) or " The scene has none of a similar name."}')
    if kind and found.type != kind:
        raise Fix(f'"{found.name}" is {article(found.type.lower())}, and this needs {article(kind.lower())}.')
    return found


def article(word):
    return f"{'an' if word[:1] in 'aeiou' else 'a'} {word}"


def objs(names, kind=None, empty_ok=False):
    """Several objects: a name, a list, a pattern with *, or "collection:Name"."""
    if names is None or names == "":
        if empty_ok:
            return []
        raise Fix("Say which object (its name).")
    if isinstance(names, (str, bpy.types.Object)):
        names = [names]
    found = []
    for name in names:
        if isinstance(name, bpy.types.Object):
            found.append(name)
        elif name.startswith("collection:"):
            found.extend(coll(name[11:], make=False).all_objects)
        elif any(char in name for char in "*?[") and name not in bpy.data.objects:
            match = [one for one in bpy.data.objects if fnmatch.fnmatchcase(one.name, name)]
            if not match:
                raise Fix(f'No object matches "{name}".')
            found.extend(match)
        else:
            found.append(obj(name))
    unique = list(dict.fromkeys(found))
    if kind:
        wrong = [one for one in unique if one.type != kind]
        if wrong and len(wrong) == len(unique):
            obj(wrong[0], kind)
        unique = [one for one in unique if one.type == kind]
    return unique


def coll(name=None, make=True):
    """A collection by name, made when it is not there. Without a name, the scene's own."""
    if not name:
        return bpy.context.scene.collection
    if isinstance(name, bpy.types.Collection):
        return name
    found = bpy.data.collections.get(name)
    if found is None:
        if not make:
            raise Fix(f'There is no collection "{name}".{near(name, bpy.data.collections.keys())}')
        found = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(found)
    return found


def mat(name):
    if isinstance(name, bpy.types.Material):
        return name
    found = bpy.data.materials.get(str(name))
    if found is None:
        raise Fix(f'There is no material "{name}".{near(name, bpy.data.materials.keys())}')
    return found


def remove(what):
    """Removes objects with the data only they used."""
    for one in list(objs(what, empty_ok=True)):
        data = one.data
        bpy.data.objects.remove(one, do_unlink=True)
        if data is not None and data.users == 0:
            with contextlib.suppress(Exception):
                bpy.data.batch_remove([data])


def put(new, collection=None, parent=None, at=None, rotation=None, scale=None, material=None):
    """Links an object into the scene, places it and gives it a material. rotation in degrees."""
    target = coll(collection)
    if new.name not in target.objects:
        target.objects.link(new)
    if at is not None:
        new.location = at
    if rotation is not None:
        new.rotation_euler = [math.radians(value) for value in rotation]
    if scale is not None:
        new.scale = [scale] * 3 if isinstance(scale, (int, float)) else scale
    if parent is not None:
        attach(new, obj(parent))
    if material is not None:
        assign(new, material)
    return new


def attach(child, parent, keep=True):
    """Makes one object the child of another without moving it."""
    bpy.context.view_layer.update()
    child.parent = parent
    if keep:
        child.matrix_parent_inverse = parent.matrix_world.inverted()


# ---- working like a person: a selection, a mode, a 3D view ----

@contextlib.contextmanager
def view3d():
    """Operators that ask for a 3D view get one, also in a Blender without a window."""
    for window in bpy.context.window_manager.windows:
        for area in window.screen.areas:
            if area.type == "VIEW_3D":
                region = next((one for one in area.regions if one.type == "WINDOW"), None)
                with bpy.context.temp_override(window=window, area=area, region=region):
                    yield area
                return
    yield None


@contextlib.contextmanager
def acting(objects, mode="OBJECT", active=None):
    """Selects these objects, makes the first (or `active`) the active one, and goes into a mode; back in Object mode after."""
    objects = objs(objects)
    layer = bpy.context.view_layer
    if bpy.context.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    layer.update()
    for one in layer.objects:
        one.select_set(False)
    hidden = [one for one in objects if one.hide_get()]
    for one in objects:
        if one.name not in layer.objects:
            raise Fix(f'"{one.name}" is not in the view layer: its collection is excluded.')
        one.hide_set(False)
        one.select_set(True)
    layer.objects.active = obj(active) if active else objects[0]
    with view3d():
        if mode != "OBJECT":
            bpy.ops.object.mode_set(mode=mode)
        try:
            yield objects
        finally:
            if bpy.context.mode != "OBJECT":
                bpy.ops.object.mode_set(mode="OBJECT")
            for one in hidden:
                with contextlib.suppress(Exception):
                    one.hide_set(True)


@contextlib.contextmanager
def editing(target):
    """The mesh as a bmesh, written back at the end."""
    target = obj(target, "MESH")
    bm = bmesh.new()
    bm.from_mesh(target.data)
    bm.verts.ensure_lookup_table()
    bm.edges.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    try:
        yield bm
        bm.normal_update()
        bm.to_mesh(target.data)
        target.data.update()
    finally:
        bm.free()


def final(target):
    """What an object looks like with its modifiers, as a new mesh."""
    graph = bpy.context.evaluated_depsgraph_get()
    return bpy.data.meshes.new_from_object(target.evaluated_get(graph), preserve_all_data_layers=True, depsgraph=graph)


def apply(target, modifiers=None):
    """Applies modifiers (all of them, or those named)."""
    target = obj(target)
    names = [one.name for one in target.modifiers] if modifiers is None else ([modifiers] if isinstance(modifiers, str) else modifiers)
    if target.data.users > 1:
        target.data = target.data.copy()
    with acting([target]):
        for name in names:
            if name not in target.modifiers:
                raise Fix(f'"{target.name}" has no modifier "{name}".{near(name, target.modifiers.keys())}')
            bpy.ops.object.modifier_apply(modifier=name)
    return target


def bounds(targets):
    """The corners of the box around objects as they are shown, in the world: (low, high)."""
    graph = bpy.context.evaluated_depsgraph_get()
    points = []
    for one in objs(targets):
        shown = one.evaluated_get(graph)
        if one.type in {"MESH", "CURVE", "SURFACE", "FONT", "META", "ARMATURE", "LATTICE", "CURVES", "GPENCIL"}:
            points.extend(shown.matrix_world @ Vector(corner) for corner in shown.bound_box)
        elif one.type == "EMPTY" and one.instance_collection:
            for child in one.instance_collection.all_objects:
                points.extend(shown.matrix_world @ child.matrix_world @ Vector(corner) for corner in child.bound_box)
        else:
            points.append(shown.matrix_world.translation.copy())
    points = [point for point in points if all(math.isfinite(value) for value in point)]
    if not points:
        return Vector((-1, -1, -1)), Vector((1, 1, 1))
    return Vector([min(point[i] for point in points) for i in range(3)]), Vector([max(point[i] for point in points) for i in range(3)])


# ---- choosing parts of a mesh by saying what they are like ----

_NODES = (ast.Expression, ast.BoolOp, ast.And, ast.Or, ast.UnaryOp, ast.Not, ast.USub, ast.UAdd, ast.BinOp, ast.Add, ast.Sub, ast.Mult, ast.Div,
          ast.FloorDiv, ast.Mod, ast.Pow, ast.Compare, ast.Lt, ast.LtE, ast.Gt, ast.GtE, ast.Eq, ast.NotEq, ast.In, ast.NotIn, ast.Call, ast.Name, ast.Load, ast.Constant, ast.IfExp, ast.Tuple, ast.List)
_CALLS = {"abs": abs, "min": min, "max": max, "round": round, "sqrt": math.sqrt, "sin": math.sin, "cos": math.cos, "atan2": math.atan2, "hypot": math.hypot, "degrees": math.degrees, "radians": math.radians, "clamp": lambda value, low=0.0, high=1.0: min(max(value, low), high)}
WORDS = "x y z (position in the object), wx wy wz (in the world), nx ny nz (normal), r (distance from the Z axis), a (angle around it, 0-360), index; faces: area, sides, material; edges: length, angle, boundary, seam, sharp, links; verts: links, boundary, group(\"name\")"


def expression(text, names):
    """A formula over a few names. Only arithmetic and comparisons: it is read, never run as a program."""
    try:
        tree = ast.parse(str(text).strip(), mode="eval")
    except SyntaxError as err:
        raise Fix(f'"{text}" is not a formula: {err.msg}. Example: z > 1 and nz > 0.7. It can use {WORDS}.')
    for node in ast.walk(tree):
        if not isinstance(node, _NODES):
            raise Fix(f'"{text}" may only compare and calculate. It can use {WORDS}.')
        if isinstance(node, ast.Call) and not (isinstance(node.func, ast.Name) and (node.func.id in _CALLS or node.func.id == "group")):
            raise Fix(f'"{text}" calls something that is not there. Functions: {", ".join(_CALLS)}, group.')
        if isinstance(node, ast.Name) and node.id not in names and node.id not in _CALLS and node.id not in {"pi", "true", "false"}:
            raise Fix(f'"{node.id}" in "{text}" means nothing here. It can use {WORDS}.')
    return compile(tree, "<where>", "eval")


def pick(target, bm, of="faces", where=None):
    """The faces, edges or verts of a bmesh that a formula is true for."""
    items = {"faces": bm.faces, "edges": bm.edges, "verts": bm.verts}.get(of)
    if items is None:
        raise Fix('of is "faces", "edges" or "verts".')
    if where is None or str(where).strip() in {"", "all", "*"}:
        return list(items)
    names = {"x", "y", "z", "wx", "wy", "wz", "nx", "ny", "nz", "r", "a", "index", "area", "sides", "material", "length", "angle", "boundary", "seam", "sharp", "links", "group"}
    code = expression(where, names)
    world = target.matrix_world
    layer = bm.verts.layers.deform.active
    groups = {group.name: group.index for group in target.vertex_groups}
    slots = [slot.material.name if slot.material else "" for slot in target.material_slots]
    chosen = []
    scope = {**_CALLS, "pi": math.pi, "true": True, "false": False, "__builtins__": {}}
    for item in items:
        if of == "faces":
            centre, normal = item.calc_center_median(), item.normal
            scope.update(area=item.calc_area(), sides=len(item.verts), material=slots[item.material_index] if item.material_index < len(slots) else "")
        elif of == "edges":
            centre = (item.verts[0].co + item.verts[1].co) / 2
            normal = sum((face.normal for face in item.link_faces), Vector()) if item.link_faces else Vector((0, 0, 1))
            normal = normal.normalized()
            scope.update(length=item.calc_length(), angle=math.degrees(item.calc_face_angle(0.0)) if len(item.link_faces) == 2 else 180.0, boundary=item.is_boundary, seam=item.seam, sharp=not item.smooth, links=len(item.link_faces))
        else:
            centre, normal = item.co, item.normal
            scope.update(links=len(item.link_edges), boundary=item.is_boundary, group=lambda name, vert=item: vert[layer].get(groups[name], 0.0) if layer and name in groups else 0.0)
        there = world @ centre
        scope.update(x=centre.x, y=centre.y, z=centre.z, wx=there.x, wy=there.y, wz=there.z, nx=normal.x, ny=normal.y, nz=normal.z, r=math.hypot(centre.x, centre.y), a=math.degrees(math.atan2(centre.y, centre.x)) % 360, index=item.index)
        try:
            if eval(code, scope):
                chosen.append(item)
        except NameError as err:
            raise Fix(f'"{where}" uses something {of} do not have: {err}. It can use {WORDS}.')
        except (TypeError, ValueError, ZeroDivisionError) as err:
            raise Fix(f'"{where}" cannot be worked out: {err}.')
    return chosen


# ---- making shapes ----

def fresh(name, data, replace=True):
    """An object for some data. One of the same name is replaced, so a script can be run again."""
    if replace and name in bpy.data.objects:
        remove(name)
    made = bpy.data.objects.new(name, data)
    return made


def mesh(name, verts, faces=(), edges=(), smooth=False, uv=None, material=None, collection=None, parent=None, at=None, rotation=None, scale=None):
    """A mesh object from points and faces. uv: one (u, v) per corner of every face, in order."""
    data = bpy.data.meshes.new(name)
    data.from_pydata([tuple(vert) for vert in verts], [tuple(edge) for edge in edges], [tuple(face) for face in faces])
    if uv is not None:
        layer = data.uv_layers.new(name="UVMap")
        flat = np.asarray(uv, dtype=np.float32).reshape(-1)
        if len(flat) != len(layer.data) * 2:
            raise Fix(f"uv has {len(flat) // 2} corners, the faces have {len(layer.data)}.")
        layer.data.foreach_set("uv", flat)
    if data.validate(clean_customdata=False):
        pass
    data.update()
    made = fresh(name, data)
    if smooth:
        shade(made, smooth)
    return put(made, collection, parent, at, rotation, scale, material)


def shade(target, smooth=True):
    """Smooth shading. A number keeps edges sharper than that many degrees."""
    target = obj(target, "MESH")
    data = target.data
    data.polygons.foreach_set("use_smooth", [bool(smooth)] * len(data.polygons))
    if smooth is not True and smooth:
        data.set_sharp_from_angle(angle=math.radians(float(smooth)))
    data.update()
    return target


def _surface(rows, closed_u, closed_v, us, vs):
    """Faces and corner UVs for a grid of rows of points (each row the same length)."""
    count_v, count_u = len(rows), len(rows[0])
    faces, uv = [], []
    for v in range(count_v if closed_v else count_v - 1):
        for u in range(count_u if closed_u else count_u - 1):
            a, b = u, (u + 1) % count_u
            c, d = v, (v + 1) % count_v
            faces.append((c * count_u + a, c * count_u + b, d * count_u + b, d * count_u + a))
            uv.extend([(us[u], vs[v]), (us[u + 1], vs[v]), (us[u + 1], vs[v + 1]), (us[u], vs[v + 1])])
    return faces, uv


def smooth_line(points, count=None, step=None, closed=False):
    """A soft curve through points (Catmull-Rom), as evenly spaced points."""
    given = [Vector(point) for point in points]
    if len(given) < 3 and not closed:
        dense = [given[0].lerp(given[-1], i / 64) for i in range(65)]
    else:
        dense = []
        total = len(given)
        for i in range(total if closed else total - 1):
            p = [given[(i + k) % total] if closed else given[min(max(i + k, 0), total - 1)] for k in (-1, 0, 1, 2)]
            for j in range(24):
                t = j / 24
                dense.append(0.5 * ((2 * p[1]) + (p[2] - p[0]) * t + (2 * p[0] - 5 * p[1] + 4 * p[2] - p[3]) * t * t + (3 * p[1] - p[0] - 3 * p[2] + p[3]) * t ** 3))
        dense.append(given[0].copy() if closed else given[-1].copy())
    lengths = [0.0]
    for a, b in zip(dense, dense[1:]):
        lengths.append(lengths[-1] + (b - a).length)
    whole = lengths[-1] or 1e-9
    count = count or max(2, int(round(whole / (step or whole / 32))) + 1)
    result, k = [], 0
    for i in range(count):
        want = whole * i / (count if closed else count - 1)
        while k < len(lengths) - 2 and lengths[k + 1] < want:
            k += 1
        span = lengths[k + 1] - lengths[k] or 1e-9
        result.append(dense[k].lerp(dense[k + 1], (want - lengths[k]) / span))
    return result


def frames(points, closed=False):
    """For every point of a line two directions across it that do not twist: (side, up)."""
    count = len(points)
    along = []
    for i in range(count):
        a = points[(i - 1) % count] if closed or i > 0 else points[i]
        b = points[(i + 1) % count] if closed or i < count - 1 else points[i]
        direction = (b - a)
        along.append(direction.normalized() if direction.length > 1e-9 else (along[-1] if along else Vector((0, 0, 1))))
    first = Vector((0, 0, 1)) if abs(along[0].z) < 0.9 else Vector((1, 0, 0))
    side = along[0].cross(first).normalized()
    result = []
    for i in range(count):
        if i:
            side = (along[i - 1].rotation_difference(along[i]) @ side).normalized()
        side = (side - along[i] * side.dot(along[i])).normalized()
        result.append((side, along[i].cross(side).normalized()))
    if closed:
        # What is left of a twist when the ends meet is spread over the whole ring.
        last = (along[-1].rotation_difference(along[0]) @ result[-1][0]).normalized()
        twist = math.atan2(last.dot(result[0][1]), last.dot(result[0][0]))
        for i in range(count):
            turn = Quaternion(along[i], -twist * i / count)
            result[i] = (turn @ result[i][0], turn @ result[i][1])
    return result


def tube(name, points, radius=0.05, sides=10, closed=False, caps=True, smooth=True, uv_scale=None, **where):
    """A round tube along points. radius: a number, or one per point. UVs run along it in real size, so a rope or wood texture does not stretch."""
    line = [Vector(point) for point in points]
    if len(line) < 2:
        raise Fix("A tube needs at least two points.")
    sizes = list(radius) if hasattr(radius, "__len__") else [radius] * len(line)
    if len(sizes) != len(line):
        raise Fix(f"{len(sizes)} radii for {len(line)} points.")
    across = frames(line, closed)
    rows = [[point + (side * math.cos(2 * math.pi * s / sides) + up * math.sin(2 * math.pi * s / sides)) * size for s in range(sides)] for point, (side, up), size in zip(line, across, sizes)]
    ring = uv_scale or 2 * math.pi * (sum(sizes) / len(sizes) or 1e-6)
    vs = [0.0]
    for a, b in zip(line, line[1:] + ([line[0]] if closed else [])):
        vs.append(vs[-1] + (b - a).length / ring)
    faces, uv = _surface(rows, True, closed, [s / sides for s in range(sides + 1)], vs)
    verts = [vert for row in rows for vert in row]
    if caps and not closed:
        for base, order in ((0, -1), ((len(rows) - 1) * sides, 1)):
            faces.append(tuple(base + s for s in range(sides))[::order])
            uv.extend([(0.5 + 0.5 * math.cos(2 * math.pi * s / sides), 0.5 + 0.5 * math.sin(2 * math.pi * s / sides)) for s in range(sides)][::order])
    return mesh(name, verts, faces, smooth=(60 if smooth is True else smooth), uv=uv, **where)


def rope(name, points, radius=0.02, strands=3, pitch=None, sides=6, step=None, closed=False, **where):
    """A laid rope: strands twisted around each other along points."""
    pitch = pitch or radius * 7
    line = smooth_line(points, step=step or pitch / 8, closed=closed)
    if closed:
        around = sum((b - a).length for a, b in zip(line, line[1:] + line[:1]))
        pitch = around / max(1, round(around / pitch))
    across = frames(line, closed)
    thick = radius * (0.5 if strands <= 3 else 0.42)
    parts = []
    gone = 0.0
    travelled = []
    for i, point in enumerate(line):
        if i:
            gone += (point - line[i - 1]).length
        travelled.append(gone)
    for strand in range(strands):
        offset = 2 * math.pi * strand / strands
        path = [point + (side * math.cos(offset + 2 * math.pi * go / pitch) + up * math.sin(offset + 2 * math.pi * go / pitch)) * (radius - thick) for point, (side, up), go in zip(line, across, travelled)]
        parts.append(tube(f"{name}__{strand}", path, thick, sides, closed=closed))
    return join(parts, name, **where)


def lathe(name, profile, steps=48, angle=360.0, smooth=35, round_profile=0, **where):
    """Turns a profile of (radius, height) points around the Z axis: vases, columns, wheels, domes. round_profile: how many points a soft curve through it gets."""
    points = [Vector((float(r), 0.0, float(z))) for r, z in profile]
    if round_profile:
        points = smooth_line(points, count=int(round_profile))
    whole = angle >= 359.999
    count = steps if whole else steps + 1
    lengths = [0.0]
    for a, b in zip(points, points[1:]):
        lengths.append(lengths[-1] + (b - a).length)
    vs = [value / (lengths[-1] or 1) for value in lengths]
    rows = [[(max(point.x, 0.0) * math.cos(math.radians(angle) * s / steps), max(point.x, 0.0) * math.sin(math.radians(angle) * s / steps), point.z) for s in range(count)] for point in points]
    faces, uv = _surface(rows, whole, False, [s / steps for s in range(steps + 1)], vs)
    made = mesh(name, [vert for row in rows for vert in row], faces, smooth=smooth, uv=uv, **where)
    with editing(made) as bm:
        # Where the profile touches the axis a ring is one point.
        bmesh.ops.remove_doubles(bm, verts=[vert for vert in bm.verts if math.hypot(vert.co.x, vert.co.y) < 1e-6], dist=1e-5)
        bmesh.ops.dissolve_degenerate(bm, edges=bm.edges, dist=1e-7)
    outward(made)
    return made


def plate(name, outline, depth=0.1, holes=(), bevel=0.0, smooth=30, **where):
    """A flat shape in X and Y with a thickness (Z from 0 to depth). holes: more outlines, cut out."""
    curve = bpy.data.curves.new(name, "CURVE")
    curve.dimensions = "2D"
    curve.fill_mode = "BOTH"
    curve.extrude = max(depth / 2 - bevel, 0.0)
    curve.bevel_depth = bevel
    curve.bevel_resolution = 2
    for ring in [outline, *holes]:
        spline = curve.splines.new("POLY")
        spline.points.add(len(ring) - 1)
        for point, (x, y) in zip(spline.points, ring):
            point.co = (x, y, 0, 1)
        spline.use_cyclic_u = True
    holder = bpy.data.objects.new(name + "__outline", curve)
    bpy.context.scene.collection.objects.link(holder)
    bpy.context.view_layer.update()
    data = final(holder)
    remove(holder)
    data.transform(Matrix.Translation((0, 0, depth / 2)))
    data.name = name
    made = fresh(name, data)
    with editing(made) as bm:
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=1e-6)
    uv_box(made)
    if smooth:
        shade(made, smooth)
    return put(made, **where)


def box(name, size=(1, 1, 1), bevel=0.0, segments=2, **where):
    """A box with real sizes (no scale to apply), standing on its centre. bevel rounds its edges."""
    made = mesh(name, [(x * size[0] / 2, y * size[1] / 2, z * size[2] / 2) for z in (-1, 1) for y in (-1, 1) for x in (-1, 1)],
                [(0, 2, 3, 1), (4, 5, 7, 6), (0, 1, 5, 4), (2, 6, 7, 3), (0, 4, 6, 2), (1, 3, 7, 5)], **where)
    if bevel:
        with editing(made) as bm:
            bmesh.ops.bevel(bm, geom=list(bm.edges), offset=bevel, segments=segments, profile=0.5, affect="EDGES")
        shade(made, 40)
    uv_box(made)
    return made


def sheet(name, width=1.0, height=1.0, columns=20, rows=20, plane="XZ", **where):
    """A flat grid with a full UV square, for cloth, flags, leaves and ground. plane: XY, XZ or YZ; it starts at the origin's corner."""
    axes = {"XY": (0, 1), "XZ": (0, 2), "YZ": (1, 2)}[plane.upper()]
    verts = []
    for j in range(rows + 1):
        for i in range(columns + 1):
            point = [0.0, 0.0, 0.0]
            point[axes[0]], point[axes[1]] = width * i / columns, height * j / rows
            verts.append(point)
    grid = [verts[j * (columns + 1):(j + 1) * (columns + 1)] for j in range(rows + 1)]
    faces, uv = _surface(grid, False, False, [i / columns for i in range(columns + 1)], [j / rows for j in range(rows + 1)])
    return mesh(name, verts, faces, smooth=True, uv=uv, **where)


def join(parts, name=None, collection=None, parent=None, at=None, rotation=None, scale=None, material=None):
    """Joins meshes into one object, as they lie; at= moves the whole."""
    parts = objs(parts)
    if len(parts) > 1:
        for one in parts:
            if not one.users_collection:
                bpy.context.scene.collection.objects.link(one)
        bpy.context.view_layer.update()
        for one in parts:
            # Blender joins UV maps by their names: a part whose map is called something else, or that
            # has none, would lie with all its corners on one point.
            if one.type == "MESH" and one.data.users == 1:
                if one.data.uv_layers.active is None:
                    uv_box(one)
                elif "UVMap" not in one.data.uv_layers:
                    one.data.uv_layers.active.name = "UVMap"
        with acting(parts):
            bpy.ops.object.join()
    made = parts[0]
    # The joined mesh lies where its parts lay, with its origin at the world's: `at` then moves the
    # whole, whatever the first part's own place was.
    bpy.context.view_layer.update()
    made.data.transform(made.matrix_world)
    made.parent = None
    made.matrix_world = Matrix.Identity(4)
    if name and made.name != name:
        if name in bpy.data.objects:
            remove(name)
        made.name = name
        made.data.name = name
    if collection:
        for old in list(made.users_collection):
            old.objects.unlink(made)
    return put(made, collection or made.users_collection[0], parent, at, rotation, scale, material)


def uv_of(bm):
    """The UV map of a bmesh, made when there is none. Always of the one name: Blender's own `verify` calls a new one "Float2", and maps of different names do not come together when objects are joined."""
    return bm.loops.layers.uv.active or bm.loops.layers.uv.new("UVMap")


def outward(target):
    """Turns all normals to the outside."""
    with editing(target) as bm:
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    return obj(target)


def uv_box(target, size=1.0, faces=None):
    """UVs from six sides in real size: `size` metres are one texture square, the same on every object."""
    target = obj(target, "MESH")
    with editing(target) as bm:
        layer = uv_of(bm)
        for face in (faces and [bm.faces[i] for i in faces]) or bm.faces:
            axis = max(range(3), key=lambda i: abs(face.normal[i]))
            for loop in face.loops:
                x, y, z = loop.vert.co
                u, v = ((y, z), (x, z), (x, y))[axis]
                loop[layer].uv = (u * (-1 if face.normal[axis] < 0 and axis != 1 or face.normal[axis] > 0 and axis == 1 else 1) / size, v / size)
    return target


def group(target, name, where=None, weight=1.0, mode="REPLACE"):
    """A vertex group of the verts a formula is true for. weight: a number or a formula too, e.g. "1 - z / 2"."""
    target = obj(target, "MESH")
    found = target.vertex_groups.get(name) or target.vertex_groups.new(name=name)
    bm = bmesh.new()
    bm.from_mesh(target.data)
    chosen = pick(target, bm, "verts", where)
    if isinstance(weight, str):
        code = expression(weight, {"x", "y", "z", "r", "a", "index"})
        for vert in chosen:
            value = eval(code, {**_CALLS, "pi": math.pi, "__builtins__": {}, "x": vert.co.x, "y": vert.co.y, "z": vert.co.z, "r": math.hypot(vert.co.x, vert.co.y), "a": math.degrees(math.atan2(vert.co.y, vert.co.x)) % 360, "index": vert.index})
            found.add([vert.index], min(max(float(value), 0.0), 1.0), mode)
    else:
        found.add([vert.index for vert in chosen], float(weight), mode)
    bm.free()
    return found, len(chosen)


# ---- colours and materials ----

def colour(value):
    """A colour for Blender: "#c8a24a" and names are what one sees, so they are turned into linear light; numbers are taken as they are."""
    if isinstance(value, (int, float)):
        return (value, value, value, 1.0)
    if isinstance(value, str):
        text = {"white": "#ffffff", "black": "#000000", "red": "#c0202a", "green": "#1f7a3d", "blue": "#1f4fa0", "yellow": "#e8c020", "orange": "#e07a20", "brown": "#6b4a2b", "grey": "#808080", "gray": "#808080"}.get(value.lower(), value).lstrip("#")
        if len(text) == 3:
            text = "".join(char * 2 for char in text)
        if not re.fullmatch(r"[0-9a-fA-F]{6}([0-9a-fA-F]{2})?", text):
            raise Fix(f'"{value}" is not a colour. Use "#rrggbb" or [r, g, b] from 0 to 1.')
        parts = [int(text[i:i + 2], 16) / 255 for i in range(0, len(text), 2)]
        linear = [part / 12.92 if part <= 0.04045 else ((part + 0.055) / 1.055) ** 2.4 for part in parts[:3]]
        return (*linear, parts[3] if len(parts) > 3 else 1.0)
    value = [float(part) for part in value]
    return tuple(value + [1.0] * (4 - len(value)))


def assign(target, material, where=None, slot=None):
    """Gives an object a material: all of it, or the faces a formula is true for."""
    target = obj(target)
    material = mat(material)
    if target.data is None or not hasattr(target.data, "materials"):
        raise Fix(f'"{target.name}" cannot have a material.')
    slots = target.data.materials
    if where is None:
        slots.clear()
        slots.append(material)
        if target.type == "MESH":
            target.data.polygons.foreach_set("material_index", [0] * len(target.data.polygons))
            target.data.update()
        return len(getattr(target.data, "polygons", []))
    index = next((i for i, one in enumerate(slots) if one == material), None)
    if index is None:
        if len(slots) == 0:
            slots.append(None)
        slots.append(material)
        index = len(slots) - 1
    with editing(target) as bm:
        chosen = pick(target, bm, "faces", where)
        for face in chosen:
            face.material_index = index
        return len(chosen)


def look_at(target, point, roll=0.0):
    """Turns a camera or a light so that it looks at a point."""
    target = obj(target)
    bpy.context.view_layer.update()
    direction = Vector(point) - target.matrix_world.translation
    turn = direction.to_track_quat("-Z", "Y") @ Quaternion((0, 0, 1), math.radians(roll))
    target.rotation_mode = "XYZ"
    target.rotation_euler = turn.to_euler()
    return target


def curves_of(action, owner=None):
    """The curves of an action, in Blender 4 and in the layered actions of Blender 5."""
    if action is None:
        return []
    if hasattr(action, "fcurves") and not getattr(action, "is_action_layered", False):
        return action.fcurves
    try:
        slot = owner.animation_data.action_slot if owner is not None else action.slots[0]
        return action.layers[0].strips[0].channelbag(slot, ensure=True).fcurves
    except Exception:
        return getattr(action, "fcurves", [])


def eevee():
    """EEVEE under the name this version of Blender gives it."""
    scene = bpy.context.scene
    old = scene.render.engine
    for name in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
        try:
            scene.render.engine = name
            scene.render.engine = old
            return name
        except TypeError:
            continue
    raise Fix("This Blender has no EEVEE.")


def inside(folder, path):
    folder, path = os.path.normcase(os.path.abspath(folder)), os.path.normcase(os.path.abspath(path))
    return path == folder or path.startswith(folder.rstrip("\\/") + os.sep)
