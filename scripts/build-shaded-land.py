"""Build the local shaded-relief atlas and subtle vector linework.

Usage: python scripts/build-shaded-land.py SR_HR.tif earth-topology.png rivers.geojson boundaries.geojson
Requires Pillow, NumPy, Shapely >= 2 and pmtiles == 3.8.1.
The Natural Earth source URLs and deployment notes are in public/maps/README.md.
"""

import argparse
from io import BytesIO
import json
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from pmtiles.tile import Compression, TileType, tileid_to_zxy
from pmtiles.writer import Writer
import shapely
from shapely.geometry import Polygon, box, shape
from shapely.strtree import STRtree


MAPS = Path(__file__).resolve().parents[1] / 'public/maps'
MAX_LATITUDE = 85.05112878
# A 512 px tile covers the same samples as four 256 px children, with
# fewer HTTP requests. The finest level is 32768 px wide at the equator.
TILE_SIZE = 512
MAX_ZOOM = 6
ANTIALIAS = 2

# Lift the dark flats and open up the midtones so regional relief is legible
# at globe scale. The upper end stays restrained even on sunlit ridges.
SHADES = np.interp(np.arange(256), [0, 100, 155, 185, 205, 220, 245, 255],
                   [52, 58, 65, 74, 84, 108, 135, 146]).astype(np.uint8)

# This broad elevation tint separates plains, basins and uplands without
# smoothing or replacing the fine detail supplied by the shaded relief.
ELEVATION_TONE = np.interp(np.arange(256), [0, 30, 100, 200, 255],
                          [0, 3, 14, 34, 42]).astype(np.uint8)


def polygons(geometry):
    if geometry.geom_type == 'Polygon':
        yield geometry
    elif geometry.geom_type in ('MultiPolygon', 'GeometryCollection'):
        for part in geometry.geoms:
            yield from polygons(part)


def mercator(coordinates):
    longitude, latitude = coordinates.T
    phi = np.deg2rad(np.clip(latitude, -MAX_LATITUDE, MAX_LATITUDE))
    return np.column_stack(((longitude + 180) / 360, (1 - np.arcsinh(np.tan(phi)) / np.pi) / 2))


def land_index():
    features = json.loads((MAPS / 'land-detail.geojson').read_text())['features']
    projected = []
    for feature in features:
        for part in polygons(shape(feature['geometry'])):
            polygon = Polygon(mercator(np.asarray(part.exterior.coords)),
                              [mercator(np.asarray(h.coords)) for h in part.interiors])
            # The Antarctica ring can self-touch where its polar cap flattens
            # at the Mercator limit. Rect clipping assumes a valid polygon.
            projected.extend(polygons(polygon if polygon.is_valid else shapely.make_valid(polygon)))
    shapely.prepare(projected)
    return STRtree(projected)


def alpha_tile(tree, count, x, y):
    bounds = (x / count, y / count, (x + 1) / count, (y + 1) / count)
    tile = box(*bounds)
    candidates = tree.geometries[tree.query(tile)]
    if not len(candidates):
        return None
    if shapely.covers(candidates, tile).any():
        return 255
    size = TILE_SIZE * ANTIALIAS
    mask = Image.new('L', (size, size))
    draw = ImageDraw.Draw(mask)

    def points(ring):
        return [((a * count - x) * size, (b * count - y) * size) for a, b in ring.coords]

    # Preserve islands inside other polygons' holes by filling each polygon
    # separately before unioning its mask with the rest of the tile.
    for source in candidates:
        for part in polygons(shapely.clip_by_rect(source, *bounds)):
            if part.is_empty:
                continue
            if not part.interiors:
                draw.polygon(points(part.exterior), fill=255)
                continue
            fragment = Image.new('L', (size, size))
            fragment_draw = ImageDraw.Draw(fragment)
            fragment_draw.polygon(points(part.exterior), fill=255)
            for hole in part.interiors:
                fragment_draw.polygon(points(hole), fill=0)
            mask.paste(255, mask=fragment)

    if mask.getbbox():
        return mask.resize((TILE_SIZE, TILE_SIZE), Image.Resampling.BOX)
    return None


def texture_sampler(texture, zoom):
    """Build an overview mip once per level, then sample Mercator pixel centers."""
    world = TILE_SIZE * 2**zoom
    width = min(texture.width, world * 2)
    mip = texture if width == texture.width else texture.resize((width, width // 2), Image.Resampling.LANCZOS)
    values = np.asarray(mip)
    centers = (np.arange(world) + 0.5) / world
    longitude = centers * mip.width - 0.5
    latitude = np.arctan(np.sinh(np.pi * (1 - 2 * centers)))
    rows = (0.5 - latitude / np.pi) * mip.height - 0.5
    col = np.floor(longitude).astype(int)
    row = np.floor(rows).astype(int)
    fx = (longitude - col).astype(np.float32)
    fy = (rows - row).astype(np.float32)
    x0, x1 = col % width, (col + 1) % width
    y0, y1 = np.clip(row, 0, mip.height - 1), np.clip(row + 1, 0, mip.height - 1)

    def sample(x, y):
        xs = slice(x * TILE_SIZE, (x + 1) * TILE_SIZE)
        ys = slice(y * TILE_SIZE, (y + 1) * TILE_SIZE)
        a, b = fx[xs], fy[ys, None]
        left, right = x0[xs], x1[xs]
        top = values[np.ix_(y0[ys], left)] * (1 - a) + values[np.ix_(y0[ys], right)] * a
        bottom = values[np.ix_(y1[ys], left)] * (1 - a) + values[np.ix_(y1[ys], right)] * a
        return np.rint(top * (1 - b) + bottom * b).astype(np.uint8)

    return sample


def webp(image, **options):
    output = BytesIO()
    image.save(output, format='WEBP', **options)
    return output.getvalue()


def build_atlas(source, topology, destination):
    # Natural Earth's 1 arc-minute global source is intentionally > 200 MP.
    Image.MAX_IMAGE_PIXELS = 21600 * 10800
    with Image.open(source) as image, Image.open(topology) as topology_image:
        if image.size != (21600, 10800) or image.mode != 'L':
            raise ValueError('Expected Natural Earth SR_HR grayscale raster (21600 × 10800)')
        elevation_tone = topology_image.convert('L')
        tree = land_index()
        transparent = webp(Image.new('RGBA', (TILE_SIZE, TILE_SIZE)), lossless=True)
        with destination.open('wb') as stream:
            archive = Writer(stream)
            start = 0
            for zoom in range(MAX_ZOOM + 1):
                count = 2**zoom
                sample = texture_sampler(image, zoom)
                sample_elevation = texture_sampler(elevation_tone, zoom)
                land_tiles = 0
                for tile_id in range(start, start + count**2):
                    _, x, y = tileid_to_zxy(tile_id)
                    alpha = alpha_tile(tree, count, x, y)
                    encoded = transparent
                    if alpha is not None:
                        luminance = SHADES[sample(x, y)] + ELEVATION_TONE[sample_elevation(x, y)]
                        tile = Image.fromarray(np.stack((luminance, luminance + 2, luminance + 3), axis=-1))
                        if isinstance(alpha, Image.Image):
                            tile.putalpha(alpha)
                        encoded = webp(tile, quality=86, method=3)
                        land_tiles += 1
                    archive.write_tile(tile_id, encoded)
                start += count**2
                print(f'z{zoom}: {land_tiles:,} land tiles', flush=True)
            archive.finalize({'tile_type': TileType.WEBP, 'tile_compression': Compression.NONE,
                              'min_lon_e7': -1800000000, 'max_lon_e7': 1800000000,
                              'min_lat_e7': -850511288, 'max_lat_e7': 850511288,
                              'center_lon_e7': 0, 'center_lat_e7': 0, 'center_zoom': 2},
                             {'name': 'Natural Earth shaded land', 'format': 'webp',
                              'attribution': 'Made with Natural Earth (public domain)'})


def build_linework(rivers, boundaries, destination):
    lines = []
    for kind, source in [('river', rivers), ('boundary', boundaries)]:
        for feature in json.loads(source.read_text())['features']:
            props = feature['properties']
            if kind == 'river' and props['featurecla'] != 'River':
                continue
            lines.append({'type': 'Feature', 'geometry': feature['geometry'],
                          'properties': {'kind': kind, 'rank': props.get('scalerank', 1)}})
    destination.write_text(json.dumps({'type': 'FeatureCollection', 'features': lines}, separators=(',', ':')))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('relief', type=Path)
    parser.add_argument('topology', type=Path)
    parser.add_argument('rivers', type=Path)
    parser.add_argument('boundaries', type=Path)
    parser.add_argument('--output', type=Path, default=MAPS)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    build_linework(args.rivers, args.boundaries, args.output / 'land-linework-v1.geojson')
    build_atlas(args.relief, args.topology, args.output / 'land-shade-v2.pmtiles')


if __name__ == '__main__':
    main()
