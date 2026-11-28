#!/usr/bin/env python3
"""Build Switchyard's vector and raster brand assets.

The SVG mark and the Pillow renderers below share the same normalized geometry.
Small icon frames deliberately use a heavier, pixel-aligned rendering rather
than being resized from the 1024 px application icon.
"""

from __future__ import annotations

import io
import math
import struct
from pathlib import Path

from PIL import Image, ImageDraw


ROOT = Path(__file__).resolve().parents[1]
ICONS = ROOT / "icons"
UI = ROOT / "ui"
IMG = UI / "img"

TILE = (24, 24, 27, 255)          # #18181B
EDGE = (42, 42, 48, 255)          # #2A2A30
INK = (237, 237, 240, 255)        # #EDEDF0
SIGNAL = (70, 176, 108, 255)      # #46B06C


LOGO_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none">
  <path d="M11.4 20.25V3.75" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"/>
  <path d="M11.4 11.25C13.45 10.85 14.85 7.45 18.8 4.85" stroke="currentColor" stroke-width="2.25" stroke-linecap="round"/>
  <circle cx="11.4" cy="11.25" r="1.40625" fill="currentColor"/>
</svg>
"""


EMPTY_TASKS_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" fill="none">
  <g stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
    <g opacity="0.42" stroke-width="1.5">
      <path d="M28 42H292M28 54H292M28 84H292M28 96H292M28 126H292M28 138H292"/>
      <path d="M42 38V58M62 38V58M82 38V58M102 38V58M122 38V58M142 38V58M162 38V58M182 38V58M202 38V58M222 38V58M242 38V58M262 38V58M282 38V58"/>
      <path d="M42 80V100M62 80V100M82 80V100M102 80V100M122 80V100M142 80V100M162 80V100M182 80V100M202 80V100M222 80V100M242 80V100M262 80V100M282 80V100"/>
      <path d="M42 122V142M62 122V142M82 122V142M102 122V142M122 122V142M142 122V142M162 122V142M182 122V142M202 122V142M222 122V142M242 122V142M262 122V142M282 122V142"/>
    </g>
    <path d="M28 42H292M28 54H292M28 84H292M28 96H292M28 126H292M28 138H292"/>
    <path d="M86 54C119 55 143 75 166 84M84 42C120 43 149 69 174 84"/>
    <path d="M176 96C201 111 222 125 258 126M168 96C197 117 219 137 258 138"/>
    <g opacity="0.58">
      <path d="M72 28V39M67 28H77V19H67Z"/>
      <circle cx="72" cy="23.5" r="1.6" fill="currentColor" stroke="none"/>
      <path d="M248 141V153M243 153H253V162H243Z"/>
      <circle cx="248" cy="157.5" r="1.6" fill="currentColor" stroke="none"/>
    </g>
    <circle cx="86" cy="48" r="2.4" fill="currentColor" stroke="none"/>
    <circle cx="172" cy="90" r="2.4" fill="currentColor" stroke="none"/>
  </g>
</svg>
"""


EMPTY_USAGE_SVG = """<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180" fill="none">
  <g stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
    <g opacity="0.42" stroke-width="1.5">
      <path d="M42 139H278M42 151H278"/>
      <path d="M58 135V155M80 135V155M102 135V155M124 135V155M146 135V155M168 135V155M190 135V155M212 135V155M234 135V155M256 135V155"/>
    </g>
    <path d="M42 139H278M42 151H278"/>
    <path d="M160 48V136M151 136H169M154 139V132H166V139"/>
    <rect x="153" y="25" width="14" height="24" rx="7"/>
    <circle cx="160" cy="33" r="2.1" fill="currentColor" stroke="none" opacity="0.58"/>
    <path d="M68 77H252M68 72V82M252 72V82"/>
    <g opacity="0.58" stroke-width="1.5">
      <path d="M86 74V80M104 74V80M122 74V80M140 72V82M160 70V84M180 72V82M198 74V80M216 74V80M234 74V80"/>
    </g>
    <path d="M205 66V88M199 66H211M202 62H208L211 66H199Z"/>
    <circle cx="205" cy="77" r="2.5" fill="currentColor" stroke="none"/>
    <path d="M133 98H187M139 103H181" opacity="0.42"/>
  </g>
</svg>
"""


def cubic_points(p0, p1, p2, p3, count=48):
    points = []
    for i in range(count + 1):
        t = i / count
        u = 1.0 - t
        x = u**3 * p0[0] + 3 * u**2 * t * p1[0] + 3 * u * t**2 * p2[0] + t**3 * p3[0]
        y = u**3 * p0[1] + 3 * u**2 * t * p1[1] + 3 * u * t**2 * p2[1] + t**3 * p3[1]
        points.append((x, y))
    return points


def _line_with_round_caps(draw, points, fill, width):
    draw.line(points, fill=fill, width=width, joint="curve")
    radius = width / 2
    # ImageDraw can leave hairline wedges between very wide polyline segments.
    # Overlapping round joins keep the sampled Bezier visually continuous.
    for x, y in points:
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=fill)


def _snap(value, stroke):
    """Place a centerline so integer-width strokes land on whole pixels."""
    if int(round(stroke)) % 2 == 0:
        return float(round(value))
    return round(value - 0.5) + 0.5


def render_icon(size, *, small=False):
    supersample = 8 if size <= 128 else 4
    scale = supersample
    canvas = Image.new("RGBA", (size * scale, size * scale), (0, 0, 0, 0))
    draw = ImageDraw.Draw(canvas)

    if small:
        margin = max(1.0, round(size * 0.055, 2))
        radius = (size - 2 * margin) * 0.22
        edge_width = max(0.75, size / 64)
    else:
        margin = size * (48 / 1024)
        radius = (size - 2 * margin) * 0.22
        edge_width = max(1.0, size / 1024)

    box = tuple(v * scale for v in (margin, margin, size - margin, size - margin))
    draw.rounded_rectangle(
        box,
        radius=radius * scale,
        fill=TILE,
        outline=EDGE,
        width=max(1, round(edge_width * scale)),
    )

    if small:
        stroke = max(2.0, size * 0.094)
        main_x = _snap(size * 0.48, stroke)
        top_y = _snap(size * 0.235, stroke)
        junction_y = _snap(size * 0.515, stroke)
        bottom_y = _snap(size * 0.785, stroke)
        branch_x = _snap(size * 0.715, stroke)
        branch_y = _snap(size * 0.275, stroke)
        dot_radius = max(1.0, stroke * (0.5 if size <= 24 else 0.625))
    else:
        stroke = size * 0.068
        main_x = size * 0.475
        top_y = size * 0.215
        junction_y = size * 0.505
        bottom_y = size * 0.785
        branch_x = size * 0.72
        branch_y = size * 0.255
        dot_radius = stroke * 0.625

    stroke_px = max(1, round(stroke * scale))
    main = [(main_x * scale, bottom_y * scale), (main_x * scale, top_y * scale)]
    _line_with_round_caps(draw, main, INK, stroke_px)

    curve = cubic_points(
        (main_x, junction_y),
        (main_x + size * 0.080, junction_y - size * 0.012),
        (main_x + size * 0.120, branch_y + size * 0.080),
        (branch_x, branch_y),
    )
    curve = [(x * scale, y * scale) for x, y in curve]
    _line_with_round_caps(draw, curve, INK, stroke_px)

    cx, cy, rr = main_x * scale, junction_y * scale, dot_radius * scale
    draw.ellipse((cx - rr, cy - rr, cx + rr, cy + rr), fill=SIGNAL)

    return canvas.resize((size, size), Image.Resampling.LANCZOS)


def save_png(image, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    image.save(path, "PNG", optimize=True)


def save_ico(frames, path):
    """Write independent PNG-backed ICO frames without automatic resizing."""
    encoded = []
    for size, image in frames:
        stream = io.BytesIO()
        image.save(stream, "PNG", optimize=True)
        encoded.append((size, stream.getvalue()))

    count = len(encoded)
    header = struct.pack("<HHH", 0, 1, count)
    directory = bytearray()
    payload = bytearray()
    offset = 6 + count * 16
    for size, png in encoded:
        dimension = 0 if size == 256 else size
        directory.extend(struct.pack("<BBBBHHII", dimension, dimension, 0, 0, 1, 32, len(png), offset))
        payload.extend(png)
        offset += len(png)
    path.write_bytes(header + directory + payload)


def main():
    ICONS.mkdir(parents=True, exist_ok=True)
    IMG.mkdir(parents=True, exist_ok=True)

    (IMG / "logo.svg").write_text(LOGO_SVG, encoding="utf-8", newline="\n")
    (IMG / "empty-tasks.svg").write_text(EMPTY_TASKS_SVG, encoding="utf-8", newline="\n")
    (IMG / "empty-usage.svg").write_text(EMPTY_USAGE_SVG, encoding="utf-8", newline="\n")

    save_png(render_icon(1024), ICONS / "icon.png")
    save_png(render_icon(128), UI / "icon.png")
    save_png(render_icon(64, small=True), ICONS / "tray.png")

    ico_sizes = (16, 20, 24, 32, 40, 48, 64, 128, 256)
    frames = [(size, render_icon(size, small=size <= 64)) for size in ico_sizes]
    save_ico(frames, ICONS / "icon.ico")


if __name__ == "__main__":
    main()
