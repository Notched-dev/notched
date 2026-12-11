"""Draws the Notched mark (the split tally stick, as in the Desktop's index.html) as PNG and ICO files.

    python scripts/release/icons/make-icons.py

Writes apps/desktop/assets/icon.png (1024 px), apps/desktop/assets/icon.ico (16 to 256 px) and
plugin-icon.png (1024 px, for the Claude plugin directory) next to this script. Same shapes as the SVG mark:
a 32-unit navy rounded square, the cream left half and the ink-blue right half of a notched stick.
"""
from pathlib import Path
from PIL import Image, ImageDraw

NAVY, CREAM, BLUE = (0x0F, 0x1B, 0x30, 255), (0xF2, 0xED, 0xE4, 255), (0x5B, 0x8D, 0xEF, 255)
LEFT = [(7, 6), (15, 6), (15, 9), (11, 12), (15, 15), (15, 17), (11, 20), (15, 23), (15, 26), (7, 26)]
RIGHT = [(25, 6), (17, 6), (17, 9), (21, 12), (17, 15), (17, 17), (21, 20), (17, 23), (17, 26), (25, 26)]


def mark(size: int) -> Image.Image:
    big = size * 4  # draw large, then shrink: smooth edges
    unit = big / 32
    image = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle((0, 0, big - 1, big - 1), radius=7 * unit, fill=NAVY)
    for shape, colour in ((LEFT, CREAM), (RIGHT, BLUE)):
        draw.polygon([(x * unit, y * unit) for x, y in shape], fill=colour)
    return image.resize((size, size), Image.LANCZOS)


root = Path(__file__).resolve().parents[3]
assets = root / "apps" / "desktop" / "assets"
assets.mkdir(parents=True, exist_ok=True)
large = mark(1024)
large.save(assets / "icon.png")
large.save(Path(__file__).with_name("plugin-icon.png"))
mark(256).save(assets / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print("wrote", assets / "icon.png", assets / "icon.ico", Path(__file__).with_name("plugin-icon.png"))
