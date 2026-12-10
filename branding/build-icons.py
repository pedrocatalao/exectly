#!/usr/bin/env python3
"""Builds every Exectly icon from branding/logo.svg.

Needs Pillow and resvg-py, e.g. in a throwaway venv:
    python3 -m venv /tmp/icons && /tmp/icons/bin/pip install pillow resvg-py
    /tmp/icons/bin/python branding/build-icons.py
"""
import io
import shutil
from pathlib import Path

import resvg_py
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
SVG = ROOT / 'branding' / 'logo.svg'
DARK = (22, 24, 29, 255)  # the page's dark background


def render(size: int) -> Image.Image:
    png = resvg_py.svg_to_bytes(svg_string=SVG.read_text(), width=size, height=size)
    return Image.open(io.BytesIO(bytes(png))).convert('RGBA')


def save(img: Image.Image, rel: str) -> None:
    img.save(ROOT / rel, optimize=True)
    print('wrote', rel)


save(render(1024), 'branding/icon-1024.png')
save(render(512), 'branding/github-app-logo.png')  # upload in the GitHub App's settings
save(render(512), 'public/icon-512.png')
save(render(192), 'public/icon-192.png')
save(render(192), 'public/logo.png')  # header (28px) and sign-in page (72px)

# iOS fills transparency with black and rounds the corners itself.
touch = Image.new('RGBA', (180, 180), DARK)
touch.alpha_composite(render(160), (10, 10))
save(touch.convert('RGB'), 'public/apple-touch-icon.png')

render(256).save(ROOT / 'public/favicon.ico', sizes=[(16, 16), (32, 32), (48, 48)])
print('wrote public/favicon.ico')
shutil.copyfile(SVG, ROOT / 'public/favicon.svg')
print('wrote public/favicon.svg')

# Social card for link previews (og:image), 1200x630. Text uses a system font:
# Helvetica on macOS, Pillow's own font elsewhere.
from PIL import ImageDraw, ImageFont


def font(size: int, bold: bool) -> ImageFont.ImageFont:
    for path, index in (('/System/Library/Fonts/HelveticaNeue.ttc', 1 if bold else 0), ('/System/Library/Fonts/Helvetica.ttc', 1 if bold else 0)):
        try:
            return ImageFont.truetype(path, size, index=index)
        except OSError:
            continue
    return ImageFont.load_default(size)


card = Image.new('RGBA', (1200, 630), DARK)
card.alpha_composite(render(300), (90, 165))
draw = ImageDraw.Draw(card)
draw.text((450, 190), 'Exectly.at', font=font(96, True), fill=(240, 242, 244, 255))
for i, line in enumerate(('Execute your GitHub workflows', 'exactly at the time you set.')):
    draw.text((454, 320 + i * 56), line, font=font(44, False), fill=(190, 198, 204, 255))
draw.text((454, 455), 'GitHub Actions cron that runs on time', font=font(30, False), fill=(240, 33, 63, 255))
save(card.convert('RGB'), 'public/og.png')
