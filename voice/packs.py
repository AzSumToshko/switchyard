"""The voices and the hearing model that are downloaded one by one, when their Download is pressed.

packs.json lists every file of each pack: an address that names one fixed version, the size and
the SHA-256. A file that is not exactly the listed one is not kept. Three packs also hold a small
Python package, fetched and checked the same way and unpacked beside the model: what those need is
already in the service's own environment (numpy, onnxruntime, soundfile), so nothing is installed.
What is loaded as code is checked again each time, right before it is loaded (check()).
Two need PyTorch, which is an environment of its own (gpu/pyproject.toml, made by the daemon).

To move a pack to a newer version, change the addresses, sizes and sums in packs.json together; the
sums of large files are in Hugging Face's own listing (/api/models/<repo>/revision/<commit>?blobs=true).

On the disk a pack is <models>/packs/<name>/, and it counts as there once "ready" holds the version
of the listing it was made from: src/jarvis-voices.ts looks for the same.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import stat
import sys
import time
import urllib.error
import urllib.request
import zipfile

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "packs.json"), encoding="utf-8") as _file:
    _listing = json.load(_file)
PACKS: dict[str, dict] = _listing["packs"]
VOICES: dict[str, dict] = _listing["voices"]

BLOCK = 1 << 18
TRIES = 4  # a connection that breaks is picked up where it was
# Numbers and nothing else, and gigabytes of them: of these only the size is looked at again before loading.
NUMBERS = (".safetensors", ".onnx")


def version(name: str) -> str:
    """Changes with any file of the pack."""
    return hashlib.sha256("\n".join(file["sha256"] for file in PACKS[name]["files"]).encode()).hexdigest()[:16]


def folder(models_dir: str, name: str) -> str:
    return os.path.join(models_dir, "packs", name)


def ready(models_dir: str, name: str) -> bool:
    """Whether the pack is here, with the packs it builds on."""
    try:
        with open(os.path.join(folder(models_dir, name), "ready"), encoding="utf-8") as file:
            here = file.read().strip() == version(name)
    except OSError:
        return False
    return here and all(ready(models_dir, need) for need in PACKS[name].get("needs", []))


def _found(top: str) -> list[str]:
    """Every file under a folder, as the listing writes paths. A link is named as if it were a file: none belongs here."""
    names = []
    for where, folders, files in os.walk(top):
        links = [one for one in folders if os.path.islink(os.path.join(where, one)) or os.path.isjunction(os.path.join(where, one))]
        folders[:] = [one for one in folders if one not in links]
        names += [os.path.relpath(os.path.join(where, one), top).replace(os.sep, "/") for one in [*files, *links]]
    return names


def check(models_dir: str, name: str) -> None:
    """Raises unless the pack is what the listing says it is. Called right before something of it is loaded:
    a model may bring Python files, and settings that name them, and the package beside it is Python too.
    Each of those has to have its sum, and a file that nobody listed is reason enough to load nothing."""
    home = folder(models_dir, name)
    changed = RuntimeError("its files are not the ones that were downloaded, so it was not loaded. Remove it and download it again")
    listed = PACKS[name]["files"]
    for file in listed:
        path = os.path.join(home, *file["path"].split("/"))
        if os.path.islink(path) or not (os.path.isfile(path) and os.path.getsize(path) == file["bytes"] if path.endswith(NUMBERS) else _right(path, file)):
            raise changed
    if {f"model/{one}" for one in _found(os.path.join(home, "model"))} - {file["path"] for file in listed}:
        raise changed
    for file in listed:
        if not file.get("unpack"):
            continue
        lib = os.path.join(home, file["unpack"])
        # What Python compiled here earlier would be loaded in place of the files that are checked.
        for where, folders, _files in os.walk(lib):
            if "__pycache__" in folders:
                folders.remove("__pycache__")
                shutil.rmtree(os.path.join(where, "__pycache__"), ignore_errors=True)
        with zipfile.ZipFile(os.path.join(home, *file["path"].split("/"))) as package:
            inside = {one for one in package.namelist() if not one.endswith("/")}
            if set(_found(lib)) != inside:
                raise changed
            for one in inside:
                with open(os.path.join(lib, *one.split("/")), "rb") as here:
                    if here.read() != package.read(one):
                        raise changed


def use_code(models_dir: str, name: str) -> None:
    """Makes the Python package that came with a pack importable, once the whole pack was checked."""
    check(models_dir, name)
    path = os.path.join(folder(models_dir, name), "lib")
    if path not in sys.path:
        # Last, so nothing in it can stand in for a package of the service's own.
        sys.path.append(path)


def _sum(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        while block := file.read(1 << 20):
            digest.update(block)
    return digest.hexdigest()


def _right(path: str, file: dict) -> bool:
    return os.path.isfile(path) and os.path.getsize(path) == file["bytes"] and _sum(path) == file["sha256"]


def _fetch(file: dict, path: str, told) -> None:
    """One file, to `path`. What an earlier try left in .part is gone on with, not fetched again."""
    if _right(path, file):
        told(file["bytes"])
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    part = path + ".part"
    for left in range(TRIES - 1, -1, -1):
        have = os.path.getsize(part) if os.path.isfile(part) else 0
        if have > file["bytes"]:
            os.remove(part)
            have = 0
        try:
            if have < file["bytes"]:
                headers = {"User-Agent": "switchyard", **({"Range": f"bytes={have}-"} if have else {})}
                with urllib.request.urlopen(urllib.request.Request(file["url"], headers=headers), timeout=60) as answer:
                    # A server that does not go on where we were sends all of it, with 200 and not 206.
                    if have and answer.status != 206:
                        have = 0
                    with open(part, "ab" if have else "wb") as out:
                        while block := answer.read(BLOCK):
                            have += len(block)
                            if have > file["bytes"]:
                                raise RuntimeError(f"{os.path.basename(path)} is larger than it should be, so it was not kept")
                            out.write(block)
                            told(have)
            if have == file["bytes"]:
                break
            raise OSError("the connection ended early")
        except urllib.error.HTTPError as err:
            # 416: what is there already is no beginning of this file. Anything else in the 400s will not get better.
            if err.code == 416:
                os.remove(part)
            elif err.code < 500 or not left:
                raise
        except OSError:
            if not left:
                raise
        time.sleep(1.5 * (TRIES - left))
    else:
        raise OSError("the connection kept breaking")
    if _sum(part) != file["sha256"]:
        os.remove(part)
        raise RuntimeError(f"{os.path.basename(path)} is not the expected file, so it was not kept")
    os.replace(part, path)


def _unpack(wheel: str, target: str) -> None:
    """A Python package is a zip. Its names are checked, although the file itself was: nothing may land outside.
    That refuses "..", whole paths and drive letters; a link is refused by its kind."""
    shutil.rmtree(target, ignore_errors=True)
    root = os.path.realpath(target)
    with zipfile.ZipFile(wheel) as package:
        for entry in package.infolist():
            outside = not os.path.realpath(os.path.join(root, entry.filename)).startswith(root + os.sep)
            if outside or ":" in entry.filename or stat.S_ISLNK(entry.external_attr >> 16):
                raise RuntimeError("the package holds a file that belongs nowhere, so it was not unpacked")
        package.extractall(root)


def download(models_dir: str, name: str, report, finish=None) -> None:
    """Fetches a pack and those it builds on. `report(done, total)` is told of the bytes, about once a second.
    `finish(name)` does what is left to do before a pack counts as there."""
    names = [*PACKS[name].get("needs", []), name]
    missing = [one for one in names if not ready(models_dir, one)]
    total = sum(file["bytes"] for one in missing for file in PACKS[one]["files"])
    before = 0
    last = 0.0

    def told(have: int) -> None:
        nonlocal last
        if time.monotonic() - last >= 1:
            last = time.monotonic()
            report(before + have, total)

    for one in missing:
        home = folder(models_dir, one)
        for file in PACKS[one]["files"]:
            path = os.path.join(home, *file["path"].split("/"))
            _fetch(file, path, told)
            if file.get("unpack"):
                _unpack(path, os.path.join(home, file["unpack"]))
            before += file["bytes"]
        if finish:
            finish(one)
        with open(os.path.join(home, "ready"), "w", encoding="utf-8") as mark:
            mark.write(version(one))
    report(total, total)
