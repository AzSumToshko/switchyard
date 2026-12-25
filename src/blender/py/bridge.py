# Switchyard's side inside Blender. Blender is started with this file and stays open between an
# agent's calls, so a scene is worked on the way a person does: step by step, looking in between.
#
# Requests come in as one line of JSON on standard input; there is no port to connect to, so
# nothing but the process that started this Blender can reach it. An answer is written to a file,
# and a marked line on standard output says it is there: Blender prints a lot of its own, and an
# answer in between could be torn apart.
import contextlib
import ctypes
import json
import os
import queue
import sys
import threading
import time
import traceback

import bpy

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import sy  # noqa: E402
import make  # noqa: E402
import see  # noqa: E402

ARGS = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
FOLDER = ARGS[0]
MARK = ARGS[1]
ANSWERS = os.path.join(FOLDER, "answers")
RECOVERY = os.path.join(FOLDER, "recovery.blend")
os.makedirs(ANSWERS, exist_ok=True)

inbox = queue.Queue()
MAIN = threading.main_thread().ident


class Stopped(BaseException):
    """Raised in the main thread when a call ran out of time or was cancelled."""


running = {"id": None}
lock = threading.Lock()


def interrupt(call):
    # Only reaches Python code: a render or a bake inside Blender ends first. The process that
    # started us ends Blender when even that takes too long.
    with lock:
        if running["id"] == call:
            ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(MAIN), ctypes.py_object(Stopped))


def read():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            continue
        if request.get("op") == "cancel":
            interrupt(request.get("call"))
        else:
            inbox.put(request)
    inbox.put(None)


def answer(call, body):
    path = os.path.join(ANSWERS, f"{call}.json")
    with open(path + ".part", "w", encoding="utf-8") as file:
        json.dump(body, file, ensure_ascii=False, default=str)
    os.replace(path + ".part", path)
    sys.__stdout__.write(f"\n{MARK} {call}\n")
    sys.__stdout__.flush()


# ---- what changed, undo and recovery ----

saved = {"at": 0.0, "took": 0.0}
# Whether something changed since the file was written. Blender's own mark says so right after saving too.
state = {"dirty": False}


def push(label):
    with contextlib.suppress(Exception):
        bpy.ops.ed.undo_push(message=label[:60])


def back_to_last_step():
    """Takes back what a failed call had already done, so the next one starts from a known state."""
    with contextlib.suppress(Exception):
        if bpy.context.mode != "OBJECT":
            bpy.ops.object.mode_set(mode="OBJECT")
    push("failed")
    with contextlib.suppress(Exception):
        bpy.ops.ed.undo()
    sy.forget()


def keep_recovery():
    # A crash of Blender must not take the work with it. A small scene is copied after every
    # change; one that takes long to write, less often.
    now = time.time()
    if now - saved["at"] < saved["took"] * 15:
        return
    started = time.time()
    try:
        bpy.ops.wm.save_as_mainfile(filepath=RECOVERY, copy=True, relative_remap=True, compress=False)
    except Exception:
        pass
    saved["at"] = time.time()
    saved["took"] = saved["at"] - started


def handle(request):
    call = request.get("id")
    op = sy.OPS.get(request.get("op"))
    args = request.get("args") or {}
    started = time.time()
    if op is None:
        return answer(call, {"ok": False, "text": f"Blender's side does not know \"{request.get('op')}\"."})
    before = see.snapshot() if op.changes else None
    timer = None
    limit = request.get("limit")
    with lock:
        running["id"] = call
    if limit:
        timer = threading.Timer(float(limit), interrupt, [call])
        timer.daemon = True
        timer.start()
    body = {"ok": True, "text": ""}
    failed = False
    try:
        result = op.fn(args)
        body.update(result if isinstance(result, dict) else {"text": str(result or "")})
    except sy.Fix as err:
        failed = True
        body = {"ok": False, "text": str(err)}
    except Stopped:
        failed = True
        body = {"ok": False, "text": f"Stopped after {time.time() - started:.0f} seconds."}
    except Exception as err:
        failed = True
        body = {"ok": False, "text": sy.explain(err), "trace": traceback.format_exc()[-4000:]}
    finally:
        with lock:
            running["id"] = None
        if timer:
            timer.cancel()
    try:
        if op.changes:
            if failed and not args.get("keep_on_error"):
                back_to_last_step()
                body["text"] += "\nNothing was changed: what it had done until then was taken back."
            else:
                if bpy.context.mode != "OBJECT" and not args.get("keep_mode"):
                    with contextlib.suppress(Exception):
                        bpy.ops.object.mode_set(mode="OBJECT")
                if not op.resets:
                    body["changed"] = see.difference(before, see.snapshot())
                push(f"{request.get('op')}")
                keep_recovery()
    except Stopped:
        pass
    if not failed:
        name = request.get("op")
        if name in {"file_new", "file_open"} or (name == "file_save" and not args.get("copy")):
            state["dirty"] = False
        elif op.changes or name == "undo":
            state["dirty"] = True
    body["took"] = round(time.time() - started, 2)
    body["file"] = bpy.data.filepath
    body["dirty"] = state["dirty"]
    body["objects"] = len(bpy.data.objects)
    answer(call, body)


@sy.op("ping")
def ping(_args):
    return {"text": f"Blender {bpy.app.version_string}", "version": list(bpy.app.version), "window": not bpy.app.background}


@sy.op("quit")
def quit_blender(_args):
    inbox.put(None)
    return {"text": "Closed."}


def prepare():
    prefs = bpy.context.preferences
    prefs.edit.undo_steps = 64
    prefs.edit.undo_memory_limit = 0
    prefs.filepaths.save_version = 1
    prefs.filepaths.use_scripts_auto_execute = False
    see.use_gpu()
    push("start")


def loop():
    while True:
        try:
            request = inbox.get()
            if request is None:
                break
            handle(request)
        except Stopped:
            continue  # the time ran out just as the call ended
    sys.__stdout__.flush()
    # Ends without Blender's own clean-up, which can hang on a graphics driver.
    os._exit(0)


def tick():
    """The same loop for a Blender with a window: a look at the queue between two redraws."""
    try:
        request = inbox.get_nowait()
    except queue.Empty:
        return 0.05
    if request is None:
        # Whoever started this is gone. The window is the user's to look at: it stays.
        return None
    try:
        # Not inside a borrowed 3D view: a call that opens a file or takes a step back replaces the
        # areas on the screen, and giving the old one back afterwards would crash Blender.
        handle(request)
        for window in bpy.context.window_manager.windows:
            for area in window.screen.areas:
                area.tag_redraw()
    except Stopped:
        pass
    return 0.01


threading.Thread(target=read, daemon=True).start()
prepare()
answer("ready", {"ok": True, "text": f"Blender {bpy.app.version_string}", "version": list(bpy.app.version)})
if bpy.app.background:
    loop()
else:
    bpy.app.timers.register(tick, first_interval=0.1, persistent=True)
