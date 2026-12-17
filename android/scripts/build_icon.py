"""Moonlit Agent's app icon, in the layout of Passport's app icon (passport repo,
apps/storefront-mobile/assets/preview/build_icon.py): the mark stacked above the word, both
left-aligned on the margin, the word as wide as the row allows.

Here the mark is the Moonlit dot and the word is "DMS Agent", outlined from the real font file
android/brand/fonts/Quicksand[wght].ttf (SIL OFL 1.1), so no system font is ever used.
Writes SVGs only; scripts/make-icons.mjs turns them into the launcher PNGs.

    pip install fonttools uharfbuzz skia-pathops
    python android/scripts/build_icon.py        # then: node android/scripts/make-icons.mjs
"""
import io, math, os

import pathops, uharfbuzz as hb
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.recordingPen import RecordingPen

HERE = os.path.dirname(os.path.abspath(__file__))
FONT = os.path.join(HERE, "..", "brand", "fonts", "Quicksand[wght].ttf")
OUT = os.path.join(HERE, "icon")

WORD = "DMS Agent"
WEIGHT, TRACK = 600, -0.01   # Quicksand SemiBold, slightly tightened
SIZE = 1024
MARGIN = 100                 # same margin as Passport's icon
MARK_CAP = 1.9               # the dot's diameter, in cap heights of the word
GAP = 0.45                   # space between dot and word, in cap heights
BG = "#111111"               # Passport's icon background
INK = "#FFFFFF"
MOONLIT_BLUE = "#1AA2F8"     # the Moonlit mark

tt = TTFont(FONT)
tt = instancer.instantiateVariableFont(tt, {a.axisTag: (WEIGHT if a.axisTag == "wght" else a.defaultValue) for a in tt["fvar"].axes})
buf = io.BytesIO(); tt.save(buf)
hfont = hb.Font(hb.Face(hb.Blob(buf.getvalue())))
UPEM = tt["head"].unitsPerEm
CAP = tt["OS/2"].sCapHeight


def word_outline(word, size):
    b = hb.Buffer(); b.add_str(word); b.guess_segment_properties(); hb.shape(hfont, b, {"kern": True})
    s = size / UPEM; gs = tt.getGlyphSet(); order = tt.getGlyphOrder(); out = pathops.Path(); x = 0
    for info, pos in zip(b.glyph_infos, b.glyph_positions):
        g = pathops.Path()
        gs[order[info.codepoint]].draw(TransformPen(g.getPen(glyphSet=gs), (s, 0, 0, -s, (x + pos.x_offset) * s, -pos.y_offset * s)))
        out = pathops.op(out, g, pathops.PathOp.UNION); x += pos.x_advance + TRACK * UPEM
    return out


def recording(path):
    rec = RecordingPen(); path.draw(rec); return rec


def d_of(rec, a, tx, ty):
    pen = SVGPathPen(None, ntos=lambda v: f"{round(v, 2):g}")
    rec.replay(TransformPen(pen, (a, 0, 0, a, tx, ty)))
    return pen.getCommands()


def points(rec, a, tx, ty):
    return [(a * x + tx, a * y + ty) for _, args in rec.value for x, y in args]


# --- the block: dot, gap, then the word spanning the row (local pixels, top-left at 0,0) ---
BLOCK_W = SIZE - 2 * MARGIN
unit = word_outline(WORD, 1000); ux0, _, ux1, _ = unit.bounds
EM = BLOCK_W / (ux1 - ux0) * 1000
word = word_outline(WORD, EM); WX0, WY0, WX1, WY1 = word.bounds
word_rec = recording(word)
CAPH = EM * CAP / UPEM
DOT = MARK_CAP * CAPH
# The word's first glyph (D) has a straight stem; the dot's left edge lines up with it.
WORD_TOP = DOT + GAP * CAPH
BLOCK_H = WORD_TOP + (WY1 - WY0)


def block(a, tx, ty):
    """(dot circle (cx, cy, r), word path data) with the block's top-left at (tx, ty), scaled by a."""
    r = a * DOT / 2
    return (tx + r, ty + r, r), d_of(word_rec, a, a * (-WX0) + tx, a * (WORD_TOP - WY0) + ty)


def block_points(a, tx, ty):
    r = a * DOT / 2
    circle = [(tx + r + r * math.cos(t / 32 * 2 * math.pi), ty + r + r * math.sin(t / 32 * 2 * math.pi)) for t in range(32)]
    return circle + points(word_rec, a, a * (-WX0) + tx, a * (WORD_TOP - WY0) + ty)


def svg(dot, word_d, transparent=False):
    cx, cy, r = dot
    bg = "" if transparent else f'<rect width="{SIZE}" height="{SIZE}" fill="{BG}"/>'
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {SIZE} {SIZE}" width="{SIZE}" height="{SIZE}">'
            f'{bg}<circle cx="{cx:.2f}" cy="{cy:.2f}" r="{r:.2f}" fill="{MOONLIT_BLUE}"/>'
            f'<path fill="{INK}" d="{word_d}"/></svg>\n')


os.makedirs(OUT, exist_ok=True)

# Full icon (legacy launchers, listings): the block on the left and bottom margins, like Passport's.
open(os.path.join(OUT, "icon.svg"), "w").write(svg(*block(1, MARGIN, SIZE - MARGIN - BLOCK_H)))

# Android adaptive foreground: 108dp canvas, only the middle 66dp circle is guaranteed visible.
# The same block is scaled and centred until its farthest point sits inside that circle.
R = (66 / 108) * SIZE / 2 * 0.96
cx, cy = BLOCK_W / 2, BLOCK_H / 2
far = max(math.hypot(x - cx, y - cy) for x, y in block_points(1, 0, 0))
A = R / far
open(os.path.join(OUT, "adaptive-foreground.svg"), "w").write(svg(*block(A, SIZE / 2 - A * cx, SIZE / 2 - A * cy), transparent=True))

print(f"em {EM:.1f}px  cap {CAPH:.1f}  dot {DOT:.1f}  block {BLOCK_W:.0f}x{BLOCK_H:.1f}  android scale {A:.3f}")
