# Materials: ready recipes, pictures as textures, node trees written as data, and baking all of it
# down to pictures any other program can read.
import contextlib
import math
import os
import re

import bpy

import sy
from sy import Fix, op


class Graph:
    """Builds a node tree in few words. A source is a node (its first output) or (node, "Output name")."""

    def __init__(self, tree):
        self.tree = tree

    def node(self, kind, label=None, **values):
        try:
            made = self.tree.nodes.new(kind)
        except RuntimeError:
            raise Fix(f'There is no node "{kind}" here. blender with action api finds the name, e.g. "ShaderNodeTexNoise".')
        if label:
            made.name = made.label = label
        for key, value in values.items():
            self.set(made, key.replace("_", " ") if key.replace("_", " ") in made.inputs else key, value)
        return made

    def socket(self, node, name, output=False):
        sockets = node.outputs if output else node.inputs
        if isinstance(name, int):
            if name >= len(sockets):
                raise Fix(f"{node.name} has only {len(sockets)} {'outputs' if output else 'inputs'}.")
            return sockets[name]
        # Some nodes have several sockets of one name (Mix: a float, a vector and a colour A); the one in use counts.
        same = [one for one in sockets if one.name.lower() == str(name).lower() or one.identifier.lower() == str(name).lower()]
        best = next((one for one in same if one.enabled), same[0] if same else None)
        if best is None:
            raise Fix(f'{node.name} ({node.bl_idname}) has no {"output" if output else "input"} "{name}". It has: {", ".join(dict.fromkeys(one.name for one in sockets if one.enabled))}.')
        return best

    def set(self, node, key, value):
        if key in node.inputs or any(one.name.lower() == str(key).lower() for one in node.inputs):
            socket = self.socket(node, key)
            if not hasattr(socket, "default_value"):
                raise Fix(f'"{key}" of {node.name} takes a link, not a value.')
            try:
                if socket.type == "RGBA":
                    socket.default_value = sy.colour(value)
                elif socket.type == "VECTOR" and isinstance(value, (int, float)):
                    socket.default_value = [value] * 3
                elif socket.type == "OBJECT":
                    socket.default_value = sy.obj(value)
                elif socket.type == "MATERIAL":
                    socket.default_value = sy.mat(value)
                elif socket.type == "COLLECTION":
                    socket.default_value = sy.coll(value, make=False)
                elif socket.type == "INT":
                    socket.default_value = int(value)
                else:
                    socket.default_value = value
            except (TypeError, ValueError) as err:
                raise Fix(f'"{key}" of {node.name} cannot be {value!r}: {err}.')
            return
        if key == "image" and isinstance(value, str):
            node.image = picture(value)
            return
        if key == "colorspace":
            node.image.colorspace_settings.name = value
            return
        if key == "ramp":
            ramp = node.color_ramp
            while len(ramp.elements) > 1:
                ramp.elements.remove(ramp.elements[-1])
            for index, (position, tint) in enumerate(value):
                element = ramp.elements[0] if index == 0 else ramp.elements.new(position)
                element.position, element.color = position, sy.colour(tint)
            return
        if key == "node_tree" and isinstance(value, str):
            node.node_tree = bpy.data.node_groups.get(value)
            return
        if key not in node.bl_rna.properties:
            own = [one.identifier for one in node.bl_rna.properties if not one.is_readonly and one.identifier not in bpy.types.Node.bl_rna.properties]
            raise Fix(f'{node.bl_idname} has no input or setting "{key}". Inputs: {", ".join(dict.fromkeys(one.name for one in node.inputs if one.enabled)) or "none"}. Settings: {", ".join(own) or "none"}.')
        sy.no_path(node.bl_rna.properties[key], key)
        try:
            setattr(node, key, value)
        except TypeError as err:
            raise Fix(f'"{key}" of {node.bl_idname} cannot be {value!r}: {str(err).split(":")[-1].strip()}')

    def link(self, source, node, name):
        out = self.socket(source[0], source[1], True) if isinstance(source, tuple) else next(one for one in source.outputs if one.enabled)
        self.tree.links.new(out, self.socket(node, name))
        return node

    # Small things used in nearly every recipe.
    def ramp(self, source, stops, interpolation="LINEAR"):
        made = self.node("ShaderNodeValToRGB", ramp=stops)
        made.color_ramp.interpolation = interpolation
        self.link(source, made, "Fac")
        return made

    def range(self, source, low, high, from_low=0.0, from_high=1.0):
        made = self.node("ShaderNodeMapRange")
        for key, value in (("From Min", from_low), ("From Max", from_high), ("To Min", low), ("To Max", high)):
            made.inputs[key].default_value = value
        self.link(source, made, "Value")
        return made

    def math(self, how, a, b=None):
        made = self.node("ShaderNodeMath")
        made.operation = how
        for index, value in enumerate((a, b)):
            if value is None:
                continue
            if isinstance(value, (int, float)):
                made.inputs[index].default_value = value
            else:
                self.link(value, made, index)
        return made

    def mix(self, factor, a, b, how="MIX"):
        made = self.node("ShaderNodeMix")
        made.data_type, made.blend_type = "RGBA", how
        for name, value in (("Factor", factor), ("A", a), ("B", b)):
            if isinstance(value, (int, float)) and name == "Factor":
                self.socket(made, name).default_value = value
            elif isinstance(value, (str, list)) or isinstance(value, tuple) and not isinstance(value[0], bpy.types.Node):
                self.socket(made, name).default_value = sy.colour(value)
            else:
                self.link(value, made, name)
        return (made, "Result")

    def bump(self, height, strength=0.3, distance=0.01, normal=None):
        made = self.node("ShaderNodeBump")
        made.inputs["Strength"].default_value, made.inputs["Distance"].default_value = strength, distance
        self.link(height, made, "Height")
        if normal:
            self.link(normal, made, "Normal")
        return made


def tidy(tree):
    """Places nodes in columns from right to left, so the tree reads well when a person opens it."""
    depth = {}
    ends = [node for node in tree.nodes if not any(socket.is_linked for socket in node.outputs)]

    def walk(node, level, trail):
        if node in trail or depth.get(node, -1) >= level:
            return
        depth[node] = level
        for socket in node.inputs:
            for link in socket.links:
                walk(link.from_node, level + 1, trail | {node})
    for node in ends:
        walk(node, 0, frozenset())
    columns = {}
    for node in tree.nodes:
        columns.setdefault(depth.get(node, 0), []).append(node)
    for level, nodes in columns.items():
        height = 300
        for node in nodes:
            tall = 90 + 24 * (sum(1 for socket in node.inputs if socket.enabled) + len(node.outputs)) + (200 if node.type in {"VALTORGB", "TEX_IMAGE"} else 0)
            node.location = (-level * 300, height)
            height -= tall + 30


def picture(path, data=False):
    """A picture by name (already in the file) or by path."""
    found = bpy.data.images.get(path)
    if found is None:
        if not os.path.exists(path):
            raise Fix(f'There is no picture "{path}": neither a file nor in the scene.{sy.near(path, bpy.data.images.keys())}')
        found = bpy.data.images.load(path, check_existing=True)
    if data:
        with contextlib.suppress(TypeError):
            found.colorspace_settings.name = "Non-Color"
    return found


INPUTS = {"color": "Base Color", "colour": "Base Color", "metallic": "Metallic", "roughness": "Roughness", "ior": "IOR", "alpha": "Alpha", "transmission": "Transmission Weight", "subsurface": "Subsurface Weight", "subsurface_radius": "Subsurface Radius", "subsurface_scale": "Subsurface Scale",
          "sheen": "Sheen Weight", "sheen_roughness": "Sheen Roughness", "sheen_tint": "Sheen Tint", "coat": "Coat Weight", "coat_roughness": "Coat Roughness", "specular": "Specular IOR Level", "specular_tint": "Specular Tint", "anisotropic": "Anisotropic", "emission": "Emission Color", "emission_strength": "Emission Strength"}
OLD = {"Transmission Weight": "Transmission", "Subsurface Weight": "Subsurface", "Sheen Weight": "Sheen", "Coat Weight": "Clearcoat", "Coat Roughness": "Clearcoat Roughness", "Specular IOR Level": "Specular", "Emission Color": "Emission"}

# What a finish is made of. pattern names a function below; a and b are its two colours.
FINISHES = {
    "gold": dict(color="#e2b04a", metallic=1, roughness=0.22, pattern="smudge"), "old_gold": dict(color="#c79a3c", metallic=1, roughness=0.34, pattern="worn", dirt="#3a2a12"),
    "silver": dict(color="#d9dade", metallic=1, roughness=0.2, pattern="smudge"), "old_silver": dict(color="#b9bbbf", metallic=1, roughness=0.32, pattern="worn", dirt="#1d1c1f"),
    "bronze": dict(color="#a8703a", metallic=1, roughness=0.35, pattern="worn", dirt="#2f5a4a"), "brass": dict(color="#c9a14e", metallic=1, roughness=0.28, pattern="smudge"), "copper": dict(color="#c8714a", metallic=1, roughness=0.3, pattern="smudge"),
    "iron": dict(color="#4a4a4d", metallic=1, roughness=0.5, pattern="worn", dirt="#5b2f1a"), "steel": dict(color="#8f9399", metallic=1, roughness=0.3, pattern="brushed"), "rust": dict(color="#6e3b20", metallic=0.1, roughness=0.9, pattern="stone", b="#3a1d10"),
    "oak": dict(color="#8a5f36", roughness=0.55, pattern="wood", b="#5a3a1d"), "walnut": dict(color="#5b3a22", roughness=0.5, pattern="wood", b="#2f1c10"), "pine": dict(color="#c09058", roughness=0.6, pattern="wood", b="#8a5b2c"), "old_wood": dict(color="#6f6253", roughness=0.85, pattern="wood", b="#3b3128"),
    "planks": dict(color="#8a6a47", roughness=0.75, pattern="planks", b="#4e3823"),
    "marble": dict(color="#e9e6df", roughness=0.2, pattern="marble", b="#8d8a85"), "limestone": dict(color="#cdbf9f", roughness=0.85, pattern="stone", b="#9c8d6d"), "granite": dict(color="#8d8783", roughness=0.6, pattern="granite", b="#3f3b3a"), "sandstone": dict(color="#c69a63", roughness=0.9, pattern="stone", b="#93683a"), "concrete": dict(color="#98968f", roughness=0.85, pattern="stone", b="#75736d"),
    "plaster": dict(color="#e4dcc8", roughness=0.9, pattern="stone", b="#cfc4aa"), "bricks": dict(color="#9a4a32", roughness=0.85, pattern="bricks", b="#7a3522"), "roof_tiles": dict(color="#a5532f", roughness=0.8, pattern="tiles", b="#7c3a20"), "tiles": dict(color="#dcd6c8", roughness=0.3, pattern="tiles", b="#b9b09c"),
    "clay": dict(color="#a86a45", roughness=0.8, pattern="stone", b="#8a5133"), "terracotta": dict(color="#b5633a", roughness=0.75, pattern="stone", b="#94492a"), "ceramic": dict(color="#e8e4da", roughness=0.15, coat=0.6), "porcelain": dict(color="#f2f0ec", roughness=0.1, coat=0.8, subsurface=0.05),
    "glass": dict(color="#f4fbff", roughness=0.02, transmission=1, ior=1.45), "water": dict(color="#cfe6ea", roughness=0.03, transmission=1, ior=1.333, pattern="waves"),
    "cotton": dict(color="#e6dfcf", roughness=0.9, sheen=0.25, pattern="cloth"), "linen": dict(color="#cbb994", roughness=0.92, sheen=0.2, pattern="cloth"), "wool": dict(color="#7a2f2a", roughness=0.95, sheen=0.6, pattern="cloth"), "silk": dict(color="#b8862e", roughness=0.32, sheen=0.5, anisotropic=0.5, pattern="cloth"), "velvet": dict(color="#5a1322", roughness=0.8, sheen=1.0), "canvas": dict(color="#b9a67c", roughness=0.9, sheen=0.15, pattern="cloth"),
    "leather": dict(color="#6a3f24", roughness=0.55, pattern="leather", b="#43250f"), "wicker": dict(color="#b98a4e", roughness=0.7, pattern="wicker", b="#6b4519"), "rope": dict(color="#b59a68", roughness=0.92, pattern="fibres", b="#7d6539"), "straw": dict(color="#cfae62", roughness=0.85, pattern="fibres", b="#a07f35"), "paper": dict(color="#e8dfc6", roughness=0.92, pattern="stone", b="#d3c6a2"),
    "skin": dict(color="#c98f70", roughness=0.5, subsurface=0.15, pattern="smudge"), "bone": dict(color="#dccfae", roughness=0.55, subsurface=0.1, pattern="stone", b="#b59f74"), "ivory": dict(color="#ece2c6", roughness=0.35, subsurface=0.1),
    "grass": dict(color="#5a7a2e", roughness=0.95, pattern="ground", b="#3b5520"), "leaves": dict(color="#4d7030", roughness=0.7, subsurface=0.1, pattern="stone", b="#355221"), "soil": dict(color="#5b4531", roughness=0.97, pattern="ground", b="#3a2a1c"), "sand": dict(color="#cdb383", roughness=0.95, pattern="ground", b="#b0935f"), "gravel": dict(color="#8f8779", roughness=0.95, pattern="cobbles", b="#5f584c"), "cobbles": dict(color="#8a8378", roughness=0.85, pattern="cobbles", b="#4a443b"), "snow": dict(color="#f0f4f8", roughness=0.7, subsurface=0.2, pattern="ground", b="#e0e8f0"),
    "plastic": dict(color="#c03a2a", roughness=0.35), "rubber": dict(color="#1c1c1e", roughness=0.85), "paint": dict(color="#2b5a8a", roughness=0.4, coat=0.3, pattern="smudge"), "chalk": dict(color="#efece4", roughness=1.0), "light": dict(color="#ffffff", emission="#ffe2b0", emission_strength=5),
}


def core_of(material):
    return next((node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED"), None) if material.use_nodes else None


def put_inputs(material, values):
    core = core_of(material)
    if core is None:
        raise Fix(f"{material.name} has no Principled shader to set.")
    for key, value in values.items():
        name = INPUTS.get(key)
        if name is None:
            raise Fix(f'A material has no "{key}". It has: {", ".join(INPUTS)}.')
        socket = core.inputs.get(name) or core.inputs.get(OLD.get(name, ""))
        if socket is None:
            continue
        for link in list(socket.links):
            material.node_tree.links.remove(link)
        socket.default_value = sy.colour(value) if socket.type == "RGBA" else [value] * 3 if socket.type == "VECTOR" and isinstance(value, (int, float)) else value


def principled(name, values=None, fresh=True):
    """A plain material by what it is like: color, metallic, roughness…"""
    material = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    material.use_nodes = True
    if fresh:
        tree = material.node_tree
        tree.nodes.clear()
        graph = Graph(tree)
        core, out = graph.node("ShaderNodeBsdfPrincipled"), graph.node("ShaderNodeOutputMaterial")
        graph.link(core, out, "Surface")
    put_inputs(material, values or {})
    material.diffuse_color = sy.colour((values or {}).get("color", "#b0b0b0"))
    material.metallic = float((values or {}).get("metallic", 0))
    material.roughness = float((values or {}).get("roughness", 0.5))
    with contextlib.suppress(Exception):
        tidy(material.node_tree)
    return material


# ---- the patterns ----

def pattern(material, kind, a, b, scale, strength, coords, rough, dirt=None, axis="x"):
    """Puts a pattern under a Principled shader: its colour, roughness and relief. scale: how many times finer."""
    graph = Graph(material.node_tree)
    core = core_of(material)
    source = graph.node("ShaderNodeTexCoord")
    mapping = graph.node("ShaderNodeMapping")
    mapping.inputs["Scale"].default_value = (scale, scale, scale)
    if axis != "x":
        mapping.inputs["Rotation"].default_value = (0, 0, math.pi / 2) if axis == "y" or kind in FLAT else (0, math.pi / 2, 0)
    origin = (source, {"uv": "UV", "object": "Object", "generated": "Generated"}[coords])
    if coords != "uv" and kind in FLAT:
        # Bricks, threads and tiles are drawn on a plane. Each face takes the plane it looks out of,
        # so a wall, a floor and the side of a box all show them upright and in real size.
        place, facing = graph.node("ShaderNodeSeparateXYZ"), graph.node("ShaderNodeSeparateXYZ")
        graph.link(origin, place, "Vector")
        graph.link((source, "Normal"), facing, "Vector")
        x, y, z = (graph.math("ABSOLUTE", (facing, name)) for name in "XYZ")
        side = graph.math("GREATER_THAN", x, graph.math("MAXIMUM", y, z))
        upright = graph.math("GREATER_THAN", graph.math("MAXIMUM", x, y), z)

        def either(choice, yes, no):
            return graph.math("ADD", graph.math("MULTIPLY", yes, choice), graph.math("MULTIPLY", no, graph.math("SUBTRACT", 1.0, choice)))
        flat = graph.node("ShaderNodeCombineXYZ")
        graph.link(either(side, (place, "Y"), (place, "X")), flat, "X")
        graph.link(either(upright, (place, "Z"), (place, "Y")), flat, "Y")
        origin = (flat, "Vector")
    graph.link(origin, mapping, "Vector")
    at = (mapping, "Vector")

    def noise(size, detail=6.0, distortion=0.0, where=at, roughness=0.55):
        node = graph.node("ShaderNodeTexNoise")
        node.inputs["Scale"].default_value, node.inputs["Detail"].default_value = size, detail
        node.inputs["Distortion"].default_value, node.inputs["Roughness"].default_value = distortion, roughness
        graph.link(where, node, "Vector")
        return (node, "Fac")

    def stretched(x, y, z, where=at):
        node = graph.node("ShaderNodeMapping")
        node.inputs["Scale"].default_value = (x, y, z)
        graph.link(where, node, "Vector")
        return (node, "Vector")

    def finish(tint=None, roughness=None, height=None, relief=0.3, distance=0.01, normal=None):
        if tint is not None:
            graph.link(tint, core, "Base Color")
        if roughness is not None:
            graph.link(roughness, core, "Roughness")
        if height is not None:
            graph.link(graph.bump(height, min(relief * strength, 1.0), distance / max(scale, 1e-6) ** 0.5, normal), core, "Normal")

    if kind == "smudge":
        cloud = noise(3, 8)
        finish(graph.mix(graph.range(cloud, 0, 0.35), a, b), graph.range(cloud, rough * 0.7, min(rough * 1.45, 1)), noise(45, 4), 0.04)
    elif kind == "worn":
        # Dirt stays in the hollows, edges are polished: what hands and years do to metal.
        shape = graph.node("ShaderNodeNewGeometry")
        cloud = noise(4, 10)
        hollow = graph.range((shape, "Pointiness"), 1, 0, 0.42, 0.52)
        spots = graph.range(cloud, 0, 1, 0.48, 0.68)
        amount = graph.math("MINIMUM", graph.math("ADD", graph.math("MULTIPLY", hollow, 0.7), graph.math("MULTIPLY", spots, 0.55)), 1.0)
        amount = graph.math("MULTIPLY", amount, min(strength, 1.5) * 0.75)
        finish(graph.mix(amount, a, dirt or b), graph.range(amount, rough * 0.8, min(rough + 0.45, 1)), noise(28, 8), 0.12)
        graph.link(graph.range(amount, 1.0, 0.25), core, "Metallic")
    elif kind == "brushed":
        lines = noise(6, 6, 0, stretched(1, 60, 60))
        finish(graph.mix(graph.range(lines, 0, 0.5), a, b), graph.range(lines, rough * 0.7, rough * 1.5), lines, 0.08)
    elif kind == "wood":
        bend = noise(1.4, 4, 0.6, stretched(0.35, 2, 2))
        rings = graph.node("ShaderNodeTexWave")
        rings.wave_type, rings.bands_direction = "BANDS", "Y"
        for key, value in (("Scale", 2.2), ("Distortion", 7.0), ("Detail", 4.0), ("Detail Scale", 1.4)):
            rings.inputs[key].default_value = value
        graph.link(stretched(0.18, 1, 1), rings, "Vector")
        grain = noise(9, 8, 0.2, stretched(0.6, 14, 14))
        lines = graph.math("ADD", graph.math("MULTIPLY", (rings, "Fac"), 0.45), graph.math("ADD", graph.math("MULTIPLY", grain, 0.4), graph.math("MULTIPLY", bend, 0.2)))
        finish(graph.ramp(lines, [(0.28, b), (0.62, a), (0.85, a)]), graph.range(lines, min(rough * 1.25, 1), rough * 0.8), lines, 0.25)
    elif kind in {"planks", "bricks", "tiles"}:
        wall = graph.node("ShaderNodeTexBrick")
        wall.offset = 0.5 if kind != "tiles" else 0.0
        size = {"planks": (2.0, 0.22, 0.012), "bricks": (0.5, 0.16, 0.02), "tiles": (0.4, 0.4, 0.012)}[kind]
        for key, value in (("Scale", 1.0), ("Brick Width", size[0]), ("Row Height", size[1]), ("Mortar Size", size[2]), ("Mortar Smooth", 0.3), ("Bias", 0.0)):
            wall.inputs[key].default_value = value
        wall.inputs["Color1"].default_value, wall.inputs["Color2"].default_value = sy.colour(a), sy.colour(b)
        wall.inputs["Mortar"].default_value = sy.colour("#1c140d" if kind == "planks" else "#b7ab97")
        graph.link(at, wall, "Vector")
        rub = noise(7, 8, 0.2, stretched(0.6, 9, 9)) if kind == "planks" else noise(14, 8)
        tint = graph.mix(graph.range(rub, 0, 0.55), (wall, "Color"), "#2a2018", "MULTIPLY")
        height = graph.math("SUBTRACT", graph.math("MULTIPLY", rub, 0.3), (wall, "Fac"))
        finish(tint, graph.range(rub, rough * 0.85, min(rough * 1.15, 1)), height, 0.6)
    elif kind in {"stone", "ground"}:
        big, fine = noise(2.2 if kind == "stone" else 1.1, 10, 0.3), noise(22 if kind == "stone" else 40, 8)
        both = graph.math("ADD", graph.math("MULTIPLY", big, 0.65), graph.math("MULTIPLY", fine, 0.35))
        finish(graph.ramp(both, [(0.32, b), (0.62, a)]), graph.range(fine, rough * 0.88, min(rough * 1.08, 1)), both, 0.35 if kind == "stone" else 0.8, 0.02)
    elif kind == "marble":
        warp = noise(1.6, 12, 1.8)
        veins = graph.math("ABSOLUTE", graph.math("SUBTRACT", warp, 0.5))
        finish(graph.ramp(veins, [(0.0, b), (0.035, a), (1.0, a)]), graph.range(veins, rough * 1.2, rough))
    elif kind == "granite":
        cells = graph.node("ShaderNodeTexVoronoi")
        cells.inputs["Scale"].default_value = 30
        graph.link(at, cells, "Vector")
        speck = graph.math("ADD", graph.math("MULTIPLY", (cells, "Distance"), 0.6), graph.math("MULTIPLY", noise(60, 6), 0.5))
        finish(graph.ramp(speck, [(0.3, b), (0.5, a), (0.75, "#d8d2cc")]), None, speck, 0.12)
    elif kind == "cobbles":
        cells = graph.node("ShaderNodeTexVoronoi")
        cells.feature = "DISTANCE_TO_EDGE"
        cells.inputs["Scale"].default_value = 5
        tone = graph.node("ShaderNodeTexVoronoi")
        tone.inputs["Scale"].default_value = 5
        graph.link(at, cells, "Vector")
        graph.link(at, tone, "Vector")
        gap = graph.range((cells, "Distance"), 0, 1, 0.0, 0.12)
        single = graph.node("ShaderNodeSeparateColor")
        graph.link((tone, "Color"), single, "Color")
        finish(graph.mix(gap, "#2d261f", graph.mix((single, "Red"), a, b)), graph.range(gap, 1.0, rough), graph.math("ADD", gap, graph.math("MULTIPLY", noise(30, 6), 0.15)), 0.9, 0.03)
    elif kind in {"cloth", "wicker"}:
        # Threads over and under each other: two waves, each strong where the other one dips.
        count = 60 if kind == "cloth" else 7
        parts = graph.node("ShaderNodeSeparateXYZ")
        graph.link(at, parts, "Vector")
        x, y = graph.math("MULTIPLY", (parts, "X"), count * math.pi), graph.math("MULTIPLY", (parts, "Y"), count * math.pi * (1 if kind == "cloth" else 2.2))
        over = graph.math("SINE", x)
        under = graph.math("SINE", y)
        weave = graph.math("MULTIPLY", over, under)
        thread_x, thread_y = graph.math("ABSOLUTE", over), graph.math("ABSOLUTE", under)
        choose = graph.math("GREATER_THAN", weave, 0.0)
        height = graph.math("ADD", graph.math("MULTIPLY", thread_x, choose), graph.math("MULTIPLY", thread_y, graph.math("SUBTRACT", 1.0, choose)))
        cloud = noise(5, 8)
        tone = graph.math("ADD", graph.math("MULTIPLY", height, 0.5 if kind == "cloth" else 0.7), graph.math("MULTIPLY", cloud, 0.4))
        finish(graph.ramp(tone, [(0.15, b), (0.75, a)]), graph.range(height, min(rough * 1.1, 1), rough * 0.9), height, 0.25 if kind == "cloth" else 0.8, 0.002 if kind == "cloth" else 0.01)
    elif kind == "leather":
        cells = graph.node("ShaderNodeTexVoronoi")
        cells.feature = "DISTANCE_TO_EDGE"
        cells.inputs["Scale"].default_value = 70
        graph.link(at, cells, "Vector")
        cloud = noise(3, 8)
        crease = graph.range((cells, "Distance"), 0, 1, 0, 0.12)
        finish(graph.mix(graph.range(cloud, 0.1, 0.8), a, b), graph.range(cloud, rough * 0.75, min(rough * 1.3, 1)), graph.math("ADD", crease, graph.math("MULTIPLY", cloud, 0.6)), 0.25, 0.004)
    elif kind == "fibres":
        lines = noise(8, 8, 0.4, stretched(3, 26, 26))
        finish(graph.ramp(lines, [(0.3, b), (0.7, a)]), None, lines, 0.5, 0.004)
    elif kind == "waves":
        finish(None, None, noise(2.5, 6, 0.5), 0.25, 0.05)
    else:
        raise Fix(f'There is no pattern "{kind}". There are: {", ".join(PATTERNS)}.')


FLAT = {"planks", "bricks", "tiles", "cloth", "wicker"}
PATTERNS = ["smudge", "worn", "brushed", "wood", "planks", "bricks", "tiles", "stone", "ground", "marble", "granite", "cobbles", "cloth", "wicker", "leather", "fibres", "waves"]


def finish(name, kind=None, **values):
    """A ready material: finish("Rim", "oak", scale=2). Any value of the recipe can be given another."""
    recipe = {}
    if kind:
        if kind not in FINISHES:
            raise Fix(f'There is no finish "{kind}".{sy.near(kind, FINISHES)} There are: {", ".join(FINISHES)}.')
        recipe = dict(FINISHES[kind])
    given = {key: value for key, value in values.items() if value is not None}
    recipe.update(given)
    drawn, scale, strength, coords, axis = recipe.pop("pattern", None), recipe.pop("scale", 1.0), recipe.pop("strength", 1.0), recipe.pop("coords", "object"), recipe.pop("axis", "x")
    second, dirt = recipe.pop("b", None), recipe.pop("dirt", None)
    material = principled(name, recipe)
    if drawn and drawn != "none":
        first = recipe.get("color", "#b0b0b0")
        if second is None or ("color" in given and "b" not in given and kind):
            tint = sy.colour(first)
            second = [part * 0.45 for part in tint[:3]]
        pattern(material, drawn, first, second, float(scale), float(strength), coords, float(recipe.get("roughness", 0.5)), dirt, axis)
        tidy(material.node_tree)
    if recipe.get("transmission"):
        with contextlib.suppress(AttributeError):
            material.use_raytrace_refraction = True
    if recipe.get("alpha", 1) != 1:
        with contextlib.suppress(AttributeError, TypeError):
            material.surface_render_method = "DITHERED"
    return material


MAPS = {"color": ("Base Color", False), "roughness": ("Roughness", True), "metallic": ("Metallic", True), "normal": ("Normal", True), "alpha": ("Alpha", True), "emission": ("Emission Color", False), "height": ("Normal", True), "ao": ("Base Color", True), "transmission": ("Transmission Weight", True)}


def textured(name, maps, uv_scale=1.0, strength=1.0, fresh=True, extension="REPEAT", uv_map=None, **values):
    """A material whose surface comes from pictures: {"color": path, "normal": path, "roughness": path…}."""
    material = principled(name, values, fresh)
    graph, core = Graph(material.node_tree), core_of(material)
    coord = graph.node("ShaderNodeUVMap") if uv_map else graph.node("ShaderNodeTexCoord")
    if uv_map:
        coord.uv_map = uv_map
    place = graph.node("ShaderNodeMapping")
    place.inputs["Scale"].default_value = (*([uv_scale] * 2 if isinstance(uv_scale, (int, float)) else uv_scale), 1)
    graph.link((coord, "UV"), place, "Vector")
    made = {}
    for key, path in maps.items():
        if key not in MAPS:
            raise Fix(f'"{key}" is no kind of map. There are: {", ".join(MAPS)}.')
        node = graph.node("ShaderNodeTexImage", key.capitalize())
        node.image = picture(path, MAPS[key][1])
        node.extension = extension
        graph.link((place, "Vector"), node, "Vector")
        made[key] = node
    if "color" in made:
        tint = (made["color"], "Color")
        if "ao" in made:
            tint = graph.mix(1.0, tint, (made["ao"], "Color"), "MULTIPLY")
        graph.link(tint, core, "Base Color")
        if maps.get("alpha") == maps["color"]:
            graph.link((made["color"], "Alpha"), core, "Alpha")
    for key in ("roughness", "metallic", "alpha", "transmission", "emission"):
        if key in made and not (key == "alpha" and maps.get("alpha") == maps.get("color")):
            graph.link((made[key], "Color"), core, MAPS[key][0])
    normal = None
    if "normal" in made:
        normal = graph.node("ShaderNodeNormalMap")
        normal.inputs["Strength"].default_value = strength
        graph.link((made["normal"], "Color"), normal, "Color")
    if "height" in made:
        normal = graph.bump((made["height"], "Color"), min(strength, 1), 0.01, normal)
    if normal:
        graph.link(normal, core, "Normal")
    if "emission" in made and "emission_strength" not in values:
        core.inputs["Emission Strength"].default_value = 1
    tidy(material.node_tree)
    return material


def build(tree, nodes, links, clear=True):
    """A node tree from data: nodes {"n": {"type": "ShaderNodeTexNoise", "Scale": 4}}, links ["n.Fac -> bsdf.Roughness"]."""
    if clear:
        tree.nodes.clear()
    graph = Graph(tree)
    made = {node.name: node for node in tree.nodes}
    for name, given in (nodes or {}).items():
        given = dict(given)
        kind = given.pop("type", None)
        if name in made and (kind is None or made[name].bl_idname == kind):
            node = made[name]
        else:
            if kind is None:
                raise Fix(f'Node "{name}" needs a type, e.g. "ShaderNodeTexNoise".')
            kind = {"output": "ShaderNodeOutputMaterial", "principled": "ShaderNodeBsdfPrincipled", "noise": "ShaderNodeTexNoise", "voronoi": "ShaderNodeTexVoronoi", "wave": "ShaderNodeTexWave", "brick": "ShaderNodeTexBrick", "image": "ShaderNodeTexImage", "coords": "ShaderNodeTexCoord", "mapping": "ShaderNodeMapping", "ramp": "ShaderNodeValToRGB", "mix": "ShaderNodeMix", "math": "ShaderNodeMath", "bump": "ShaderNodeBump", "range": "ShaderNodeMapRange", "emission": "ShaderNodeEmission"}.get(kind, kind)
            node = graph.node(kind)
            node.name = node.label = name
            made[name] = node
        # Settings first: they decide which inputs a node has.
        for key in sorted(given, key=lambda key: key in node.inputs):
            graph.set(node, key, given[key])
    for text in links or []:
        match = re.fullmatch(r"\s*(.+?)\.([^.]+?)\s*->\s*(.+?)\.([^.]+?)\s*", text) if isinstance(text, str) else None
        if not match:
            raise Fix(f'"{text}" is not a link. Write "noise.Fac -> bsdf.Roughness".')
        a, out, b, into = match.groups()
        for name in (a, b):
            if name not in made:
                raise Fix(f'Link "{text}": there is no node "{name}".{sy.near(name, made)}')
        graph.link((made[a], int(out) if out.isdigit() else out), made[b], int(into) if into.isdigit() else into)
    tidy(tree)
    return made


# What a script may call.
sy.finish, sy.principled, sy.textured, sy.nodes, sy.Graph, sy.tidy = finish, principled, textured, build, Graph, tidy


@op("material", changes=True)
def material(args):
    action = args.get("action") or "make"
    if action == "assign":
        lines = []
        for one in sy.objs(args.get("to")):
            count = sy.assign(one, args.get("name"), args.get("where"))
            if args.get("where") and not count:
                raise Fix(f'No face of {one.name} fits "{args["where"]}".')
            lines.append(f"{one.name}: {args['name']}{f' on {count:,} faces' if args.get('where') else ''}")
        return {"text": "\n".join(lines)}
    name = args.get("name")
    if not name:
        raise Fix("name is missing: what to call the material.")
    if action in {"make", "set"}:
        values = {key: args[key] for key in (*INPUTS, "pattern", "scale", "strength", "coords", "b", "dirt", "axis") if args.get(key) is not None}
        values.update(args.get("values") or {})
        if action == "set":
            made = sy.mat(name)
            put_inputs(made, {key: value for key, value in values.items() if key in INPUTS})
            if "color" in values:
                made.diffuse_color = sy.colour(values["color"])
        else:
            made = finish(name, args.get("finish"), **values)
    elif action == "pictures":
        maps = args.get("maps")
        if not maps:
            raise Fix('maps is missing: {"color": "C:/…/wood_color.png", "normal": …}.')
        made = textured(name, maps, args.get("uv_scale") or 1, float(args.get("strength") or 1), extension=(args.get("extension") or "repeat").upper(), uv_map=args.get("uv_map"), **{key: args[key] for key in INPUTS if args.get(key) is not None and key not in maps})
    elif action == "nodes":
        made = bpy.data.materials.get(name) or bpy.data.materials.new(name)
        made.use_nodes = True
        build(made.node_tree, args.get("nodes"), args.get("links"), clear=not args.get("keep", False))
        if not any(node.type == "OUTPUT_MATERIAL" and node.inputs["Surface"].is_linked for node in made.node_tree.nodes):
            raise Fix("Nothing goes into the material's output: add a node of type output and link a shader to its Surface.")
    elif action == "remove":
        bpy.data.materials.remove(sy.mat(name))
        return {"text": f"Removed {name}."}
    else:
        raise Fix("action is make, set, pictures, nodes, assign or remove.")
    if args.get("to"):
        for one in sy.objs(args["to"]):
            if not sy.assign(one, made, args.get("where")) and args.get("where"):
                raise Fix(f'No face of {one.name} fits "{args["where"]}".')
    return {"text": f"Material {made.name}{' (' + args['finish'] + ')' if args.get('finish') else ''}{' on ' + ', '.join(one.name for one in sy.objs(args['to'])[:8]) if args.get('to') else ''}, {len(made.node_tree.nodes)} nodes."}


# ---- baking ----

CHANNELS = {"color": ("Base Color", (0.8, 0.8, 0.8, 1), False), "roughness": ("Roughness", 0.5, True), "metallic": ("Metallic", 0.0, True), "alpha": ("Alpha", 1.0, True), "emission": ("Emission Color", (0, 0, 0, 1), False), "normal": (None, None, True), "ao": (None, None, True), "combined": (None, None, False)}


@op("bake", changes=True)
def bake(args):
    chosen = sy.objs(args.get("name"), "MESH")
    if not chosen:
        raise Fix("None of these is a mesh.")
    maps = args.get("maps") or ["color", "roughness", "normal"]
    for key in maps:
        if key not in CHANNELS:
            raise Fix(f'There is no map "{key}". There are: {", ".join(CHANNELS)}.')
    size = int(args.get("size") or 1024)
    folder = args["folder"]
    os.makedirs(folder, exist_ok=True)
    scene = bpy.context.scene
    source = sy.objs(args.get("source"), "MESH") if args.get("source") else []
    if source and len(chosen) > 1:
        raise Fix("Baking from detailed meshes goes onto one object at a time.")
    together = bool(args.get("together")) and len(chosen) > 1
    import see
    text = []
    old_engine = scene.render.engine
    with see.keeping((scene.cycles, "samples device use_denoising"), (scene.render.bake, "margin margin_type use_pass_direct use_pass_indirect use_pass_color use_selected_to_active cage_extrusion use_clear")):
        scene.render.engine = "CYCLES"
        scene.cycles.device = "GPU" if see.use_gpu() != "CPU" else "CPU"
        try:
            for group in ([chosen] if together else [[one] for one in chosen]):
                stem = bpy.path.clean_name(args.get("as") or (group[0].name if len(group) == 1 else "Atlas"))
                for one in group:
                    if not one.data.uv_layers:
                        raise Fix(f"{one.name} has no UV map; blender_uv makes one.")
                    if one.data.users > 1:
                        one.data = one.data.copy()
                    if not any(slot.material for slot in one.material_slots):
                        if not source:
                            raise Fix(f"{one.name} has no material to bake.")
                        sy.assign(one, principled(f"{one.name} base", {}))
                    # A material used elsewhere too is copied first: baking adds nodes to it.
                    for slot in one.material_slots:
                        if slot.material:
                            slot.material = slot.material.copy()
                            slot.material["sy_copy"] = True
                files = {}
                for key in maps:
                    channel, fallback, data = CHANNELS[key]
                    image = bpy.data.images.new(f"{stem}_{key}", size, size, alpha=False, float_buffer=False)
                    if data:
                        image.colorspace_settings.name = "Non-Color"
                    undo = []
                    inside = [slot.material for one in group for slot in one.material_slots if slot.material]
                    worked = [slot.material for one in source for slot in one.material_slots if slot.material] if source else inside
                    for material in dict.fromkeys(inside):
                        node = material.node_tree.nodes.new("ShaderNodeTexImage")
                        node.image = image
                        for other in material.node_tree.nodes:
                            other.select = False
                        node.select = True
                        material.node_tree.nodes.active = node
                        undo.append((material, node))
                    wired = []
                    if channel:
                        # The input is sent to a plain light and that is baked: it gives the exact
                        # colour also for metal, which has no diffuse colour of its own.
                        for material in dict.fromkeys(worked):
                            tree, core = material.node_tree, core_of(material)
                            out = next((node for node in tree.nodes if node.type == "OUTPUT_MATERIAL" and node.is_active_output), None)
                            if core is None or out is None:
                                continue
                            glow = tree.nodes.new("ShaderNodeEmission")
                            socket = core.inputs.get(channel) or core.inputs.get(OLD.get(channel, ""))
                            before = out.inputs["Surface"].links[0].from_socket if out.inputs["Surface"].is_linked else None
                            if socket.is_linked:
                                tree.links.new(socket.links[0].from_socket, glow.inputs["Color"])
                            else:
                                value = socket.default_value
                                glow.inputs["Color"].default_value = tuple(value) if hasattr(value, "__len__") else (value, value, value, 1)
                            tree.links.new(glow.outputs[0], out.inputs["Surface"])
                            wired.append((tree, glow, before, out))
                    kind = "EMIT" if channel else {"normal": "NORMAL", "ao": "AO", "combined": "COMBINED"}[key]
                    scene.cycles.samples = int(args.get("samples") or {"EMIT": 4, "NORMAL": 8, "AO": 128, "COMBINED": 128}[kind])
                    scene.cycles.use_denoising = False
                    extra = {}
                    if source:
                        extra = dict(use_selected_to_active=True, cage_extrusion=float(args.get("distance") or max(group[0].dimensions) * 0.02))
                    try:
                        with sy.acting([*source, *group], active=group[0]):
                            bpy.ops.object.bake(type=kind, margin=int(args.get("margin") or max(size // 64, 4)), use_clear=True, **extra)
                    except RuntimeError as err:
                        bpy.data.images.remove(image)
                        raise Fix(f"Blender could not bake {key} of {stem}: {str(err).strip()}")
                    finally:
                        for tree, glow, before, out in wired:
                            if before:
                                tree.links.new(before, out.inputs["Surface"])
                            tree.nodes.remove(glow)
                        for material, node in undo:
                            material.node_tree.nodes.remove(node)
                    path = os.path.join(folder, f"{stem}_{key}.png")
                    image.filepath_raw, image.file_format = path, "PNG"
                    image.save()
                    bpy.data.images.remove(image)
                    files[key] = path
                if args.get("use", True):
                    flat = {key: path for key, path in files.items() if key != "combined"}
                    if "combined" in files and "color" not in files:
                        flat["color"] = files["combined"]
                    for old in [image for image in bpy.data.images if image.filepath and os.path.normcase(bpy.path.abspath(image.filepath)) in {os.path.normcase(path) for path in files.values()}]:
                        old.reload()
                    extras = {}
                    first = next((core_of(slot.material) for slot in group[0].material_slots if slot.material and core_of(slot.material)), None)
                    if first and len(group) == 1 and len(group[0].material_slots) == 1:
                        for key in ("sheen", "coat", "coat_roughness", "subsurface", "transmission", "ior", "specular"):
                            socket = first.inputs.get(INPUTS[key]) or first.inputs.get(OLD.get(INPUTS[key], ""))
                            if socket is not None and not socket.is_linked:
                                extras[key] = socket.default_value
                    if "metallic" not in files and first and not first.inputs["Metallic"].is_linked:
                        extras["metallic"] = first.inputs["Metallic"].default_value
                    made = textured(args.get("material") or f"{stem} baked", flat, **extras)
                    copies = {slot.material for one in group for slot in one.material_slots if slot.material and slot.material.get("sy_copy")}
                    for one in group:
                        sy.assign(one, made)
                    for old in copies:
                        if old.users == 0:
                            bpy.data.materials.remove(old)
                text.append(f"{', '.join(one.name for one in group[:6])}: {', '.join(os.path.basename(path) for path in files.values())} ({size}x{size})")
        finally:
            scene.render.engine = old_engine
    return {"text": "\n".join(text) + f"\nIn {folder}." + (" The objects use them now, in one material each." if args.get("use", True) else "")}
