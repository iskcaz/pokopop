#!/usr/bin/env python3
"""Generate the public, metadata-free PokoPop splash image set."""
from pathlib import Path
from PIL import Image, ImageDraw

out = Path(__file__).parents[1] / "apps/ios/ios/App/App/Assets.xcassets/Splash.imageset"
size = 2732
# Three slots map to 1x/2x/3x in the Capacitor asset catalog. Keep a calm
# palette and a single folded-paper plane so the launch screen has no private art.
colors = [(247, 210, 153), (245, 207, 150), (249, 218, 171)]
for index, color in enumerate(colors):
    image = Image.new("RGB", (size, size), color)
    draw = ImageDraw.Draw(image)
    cx, cy = size // 2, size // 2
    plane = [(cx - 390, cy - 155), (cx + 430, cy - 325), (cx + 100, cy + 340), (cx - 35, cy + 55)]
    draw.polygon(plane, fill=(71, 57, 43))
    draw.line([plane[0], (cx + 90, cy + 25), plane[2]], fill=(247, 210, 153), width=22, joint="curve")
    draw.line([(cx - 35, cy + 55), (cx + 90, cy + 25)], fill=(247, 210, 153), width=22)
    image.save(out / f"splash-2732x2732{'-' + str(index) if index else ''}.png", format="PNG", optimize=True)
