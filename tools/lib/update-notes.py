"""The notes the desktop app shows when it offers an update (latest.json), from this version's
section of the changelog: its first paragraph, which says what the release is about, in at most
600 characters, cut after a whole sentence (or, failing that, a whole word) and never in the
middle of one. Without such a paragraph the section's lines are taken, one after another.

Usage: python update-notes.py <latest.json> <notes.md>     writes the notes into latest.json
       python update-notes.py --text <notes.md>            prints them
"""
import json
import re
import sys

MAX = 600


def plain(line):
    """A line of the changelog as plain text: no list mark, heading mark or emphasis."""
    line = re.sub(r"^\s*(?:[-*]\s+|#+\s+)", "", line.strip())
    return re.sub(r"\*\*|__|`", "", line).strip()


def cut(text, limit=MAX):
    """`text` in at most `limit` characters, ending after a sentence, or after a word with an ellipsis."""
    if len(text) <= limit:
        return text
    room = text[:limit]
    ends = [match.end() for match in re.finditer(r"[.!?](?=\s|$)", room)]
    # A sentence end late enough to keep most of what fits; otherwise the last whole word.
    if ends and ends[-1] >= limit // 3:
        return room[: ends[-1]].strip()
    words = room[: limit - 1].rsplit(" ", 1)[0].rstrip(" ,;:-")
    return words + "…"


def notes(markdown):
    lines = markdown.strip().splitlines()
    first = []
    for line in lines:
        if not line.strip():
            if first:
                break
            continue
        if not first and re.match(r"^\s*(?:[-*]\s|#)", line):
            break
        first.append(plain(line))
    if first:
        return cut(" ".join(first))
    # No opening paragraph: each line is a piece, ended as a sentence so the cut can find its end.
    pieces = [plain(line) for line in lines if plain(line)]
    pieces = [piece if re.search(r"[.!?:]$", piece) else piece + "." for piece in pieces]
    return cut(" ".join(pieces))


if __name__ == "__main__":
    if sys.argv[1] == "--text":
        sys.stdout.reconfigure(encoding="utf-8")
        print(notes(open(sys.argv[2], encoding="utf-8").read()))
    else:
        path, source = sys.argv[1], sys.argv[2]
        data = json.load(open(path, encoding="utf-8"))
        data["notes"] = notes(open(source, encoding="utf-8").read())
        json.dump(data, open(path, "w", encoding="utf-8"), indent=2)
