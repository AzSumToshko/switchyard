# A render in a Blender of its own: the scene was written to a file, and the one an agent works in
# stays free. Progress goes out as marked lines of JSON.
import contextlib
import json
import math
import os
import sys
import time

import bpy
from mathutils import Vector

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import see  # noqa: E402
import sy  # noqa: E402

path, mark = sys.argv[sys.argv.index("--") + 1:][:2]
with open(path, encoding="utf-8") as file:
    job = json.load(file)


def say(**body):
    sys.__stdout__.write(f"\n{mark} {json.dumps(body, ensure_ascii=False)}\n")
    sys.__stdout__.flush()


scene = bpy.context.scene
render = scene.render
device = see.use_gpu()
engine = job.get("engine") or ("cycles" if render.engine == "CYCLES" else "eevee")
if engine == "cycles":
    render.engine = "CYCLES"
    scene.cycles.device = "GPU" if device != "CPU" else "CPU"
    if job.get("samples"):
        scene.cycles.samples = int(job["samples"])
    scene.cycles.use_adaptive_sampling = True
    scene.cycles.use_denoising = bool(job.get("denoise", True))
    # Hair, cloth and many copies fill a small card: tiles keep the picture's own memory low.
    scene.cycles.use_auto_tile = True
    scene.cycles.tile_size = 1024
    render.use_persistent_data = bool(job.get("frames"))
elif engine == "workbench":
    render.engine = "BLENDER_WORKBENCH"
else:
    render.engine = sy.eevee()
    if job.get("samples"):
        scene.eevee.taa_render_samples = int(job["samples"])
if job.get("size"):
    render.resolution_x, render.resolution_y = job["size"]
render.resolution_percentage = 100
render.use_border = False
if job.get("transparent"):
    render.film_transparent = True
render.image_settings.file_format = "PNG"
render.image_settings.color_mode = "RGBA" if job.get("transparent") else "RGB"
render.image_settings.color_depth = "8"
if job.get("motion_blur") is not None:
    render.use_motion_blur = bool(job["motion_blur"])

folder, stem = job["folder"], job["name"]
os.makedirs(folder, exist_ok=True)
made = []
begun = time.time()
cameras = [bpy.data.objects[name] for name in job.get("cameras") or ([scene.camera.name] if scene.camera else [])]
frames = job.get("frames")
stills = job.get("stills") or [scene.frame_current]
todo = []

if job.get("turntable"):
    # Once around what is there, at the height and distance of the camera, or framed when there is none.
    turn = job["turntable"]
    targets = sy.objs(turn.get("target"), empty_ok=True) or [one for one in scene.objects if one.type in {"MESH", "CURVE"} and not one.hide_render and one.name != "Backdrop"]
    low, high = sy.bounds(targets)
    centre = (low + high) / 2
    count = int(turn.get("count") or 72)
    pivot = bpy.data.objects.new("sy_pivot", None)
    scene.collection.objects.link(pivot)
    pivot.location = centre
    camera = bpy.data.objects.new("sy_turntable", bpy.data.cameras.new("sy_turntable"))
    scene.collection.objects.link(camera)
    camera.data.lens = float(turn.get("lens") or 50)
    camera.data.clip_end = 1e4
    e = math.radians(float(turn.get("elevation") if turn.get("elevation") is not None else 15))
    wide = 18 / camera.data.lens * min(render.resolution_x / render.resolution_y, 1)
    tall = 18 / camera.data.lens / max(render.resolution_x / render.resolution_y, 1)
    reach = max(math.hypot(high.x - low.x, high.y - low.y) / 2 / wide, (high.z - low.z) / 2 / tall + math.hypot(high.x - low.x, high.y - low.y) / 2) * 1.08
    camera.parent = pivot
    camera.location = (0, -math.cos(e) * reach, math.sin(e) * reach)
    camera.rotation_euler = (math.pi / 2 - e, 0, 0)
    cameras = [camera]
    frames = None
    for index in range(count):
        todo.append((camera, scene.frame_current, os.path.join(folder, f"{stem}_frames", f"{index + 1:04d}.png"), 2 * math.pi * index / count))
elif frames:
    # Simulations that were not baked are only right when every frame before was played.
    for frame in range(scene.frame_start, frames[0]):
        scene.frame_set(frame)
    for number, frame in enumerate(range(frames[0], frames[1] + 1, int(job.get("step") or 1))):
        todo.append((cameras[0], frame, os.path.join(folder, f"{stem}_frames", f"{number + 1:04d}.png"), None))
else:
    for camera in cameras:
        for frame in stills:
            ending = (f"_{bpy.path.clean_name(camera.name)}" if len(cameras) > 1 else "") + (f"_{frame:04d}" if len(stills) > 1 else "")
            todo.append((camera, frame, os.path.join(folder, f"{stem}{ending}.png"), None))

say(state="started", total=len(todo), device=device if engine == "cycles" else "graphics card")
current = None
for number, (camera, frame, target, angle) in enumerate(todo):
    if angle is not None:
        pivot.rotation_euler = (0, 0, angle)
        bpy.context.view_layer.update()
    if frame != current:
        if current is None and not frames:
            for before in range(scene.frame_start, frame):
                if any(mod.type in {"CLOTH", "SOFT_BODY", "PARTICLE_SYSTEM"} for one in scene.objects for mod in one.modifiers):
                    scene.frame_set(before)
        scene.frame_set(frame)
        current = frame
    scene.camera = camera
    if job.get("resume") and os.path.exists(target):
        say(state="done", number=number + 1, path=target)
        continue
    os.makedirs(os.path.dirname(target), exist_ok=True)
    render.filepath = target
    started = time.time()
    bpy.ops.render.render(write_still=True)
    made.append(target)
    say(state="done", number=number + 1, path=target, took=round(time.time() - started, 1))

if (frames or job.get("turntable")) and job.get("video", True):
    # The pictures are put together by Blender itself, so nothing else has to be installed.
    say(state="video")
    pictures = [entry[2] for entry in todo]
    width, height = render.resolution_x, render.resolution_y
    film = bpy.data.scenes.new("sy_film")
    film.render.resolution_x, film.render.resolution_y, film.render.resolution_percentage = width // 2 * 2, height // 2 * 2, 100
    film.render.fps = int(job.get("fps") or scene.render.fps)
    film.view_settings.view_transform = "Standard"
    film.sequence_editor_create()
    editor = film.sequence_editor
    strips = getattr(editor, "strips", None) or editor.sequences
    strip = strips.new_image("film", pictures[0], 1, 1)
    for one in pictures[1:]:
        strip.elements.append(os.path.basename(one))
    strip.frame_final_duration = len(pictures)
    film.frame_start, film.frame_end = 1, len(pictures)
    film.render.use_sequencer = True
    film.render.use_compositing = False
    with contextlib.suppress(Exception):
        film.render.image_settings.media_type = "VIDEO"
    film.render.image_settings.file_format = "FFMPEG"
    film.render.ffmpeg.format = "MPEG4"
    film.render.ffmpeg.codec = "H264"
    film.render.ffmpeg.constant_rate_factor = "HIGH"
    film.render.ffmpeg.ffmpeg_preset = "GOOD"
    video = os.path.join(folder, f"{stem}.mp4")
    film.render.filepath = video
    bpy.ops.render.render(animation=True, scene=film.name)
    say(state="done", number=len(todo), path=video, video=True)

say(state="finished", took=round(time.time() - begun, 1))
sys.__stdout__.flush()
os._exit(0)
