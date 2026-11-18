"""Build land-only relief tiles; transparent sea preserves event colors.

Usage: python scripts/build-land-relief.py /path/to/earth-topology.png
Requires Pillow and NumPy. Uses the same grayscale elevation texture as the
original basemap, with the detailed Natural Earth coast mask used by the UI.
This is a visual texture, not a numerical elevation dataset.
"""
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
MAX_ZOOM = 3
SIZE = 256 * 2 ** MAX_ZOOM
SUPERSAMPLE = 2
MAX_LATITUDE = 85.05112878

texture = np.asarray(Image.open(sys.argv[1]).convert('L'), dtype=np.float32)
height, width = texture.shape

# Sample at pixel centers when converting equirectangular texture to Mercator.
longitude_x = (np.arange(SIZE) + 0.5) / SIZE * width - 0.5
latitude = np.arctan(np.sinh(math.pi * (1 - 2 * (np.arange(SIZE) + 0.5) / SIZE)))
texture_y = (0.5 - latitude / math.pi) * height - 0.5
texture_y = np.clip(texture_y, 0, height - 1)
lower_y = np.floor(texture_y).astype(int)
upper_y = np.minimum(lower_y + 1, height - 1)
blend_y = (texture_y - lower_y)[:, None]
rows = texture[lower_y] * (1 - blend_y) + texture[upper_y] * blend_y
lower_x = np.floor(longitude_x).astype(int)
upper_x = (lower_x + 1) % width
blend_x = longitude_x - lower_x
relief = rows[:, lower_x % width] * (1 - blend_x) + rows[:, upper_x] * blend_x

mask = Image.new('L', (SIZE * SUPERSAMPLE, SIZE * SUPERSAMPLE))
draw = ImageDraw.Draw(mask)


def project(ring):
    points = []
    for longitude, latitude in ring:
        radians = math.radians(max(-MAX_LATITUDE, min(MAX_LATITUDE, latitude)))
        points.append(((longitude + 180) / 360 * SIZE * SUPERSAMPLE,
                       (1 - math.asinh(math.tan(radians)) / math.pi) / 2 * SIZE * SUPERSAMPLE))
    return points


land = json.loads((ROOT / 'public/maps/land-detail.geojson').read_text())
for feature in land['features']:
    geometry = feature['geometry']
    polygons = [geometry['coordinates']] if geometry['type'] == 'Polygon' else geometry['coordinates']
    for polygon in polygons:
        draw.polygon(project(polygon[0]), fill=255)
        for hole in polygon[1:]:
            draw.polygon(project(hole), fill=0)

alpha = np.asarray(mask.resize((SIZE, SIZE), Image.Resampling.LANCZOS))
pixels = np.empty((SIZE, SIZE, 4), dtype=np.uint8)
for channel, base in enumerate((40, 43, 47)):
    pixels[:, :, channel] = np.clip(base + relief * 0.26, 0, 255).astype(np.uint8)
pixels[:, :, 3] = alpha
world = Image.fromarray(pixels)

destination = ROOT / 'public/maps/land-relief'
for zoom in range(MAX_ZOOM + 1):
    count = 2 ** zoom
    level = world.resize((256 * count, 256 * count), Image.Resampling.LANCZOS)
    for y in range(count):
        directory = destination / str(zoom) / str(y)
        directory.mkdir(parents=True, exist_ok=True)
        for x in range(count):
            level.crop((x * 256, y * 256, (x + 1) * 256, (y + 1) * 256)).save(
                directory / f'{x}.png', optimize=True)

print(f'Built 85 transparent land-relief tiles (zooms 0–{MAX_ZOOM})')
