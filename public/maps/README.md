# Globe basemap

`land.geojson` is Natural Earth's public-domain 1:110m land dataset.

Source: https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_110m_land.geojson

Terms: https://www.naturalearthdata.com/about/terms-of-use/

The basemap is served locally so globe rotation and event selection do not depend on a third-party tile service.

The globe uses charcoal land, off-white ocean, and colored event overlays.
It does not load satellite imagery. Event overlays use complete grid cells at
0.25 degrees or coarser, without smoothing or clipping cells to invented outlines.
The synthetic demonstration is explicitly labeled and contains seven exclusive
combinations, with fractions calculated from synthetic depth masks. It is not
observed data. Actual analysis frames bypass demo generation entirely. See
`docs/FRONTEND_GRID_CONTRACT.md` for the integration and aggregation notes.

`land-detail.geojson` comes from Natural Earth's public-domain 1:10m land dataset,
simplified with topology preservation at 0.004 degrees. It replaces the 1:110m
outline when zoomed in and masks event fills over land.

Source: https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_10m_land.geojson

Rebuild detailed land and the synthetic fixture with
`python scripts/build-map-demo.py /path/to/ne_10m_land.geojson` (requires Shapely).

`relief/` contains local grayscale Web Mercator tiles generated from the elevation
texture at https://cdn.jsdelivr.net/npm/three-globe/example/img/earth-topology.png,
masked with the Natural Earth land polygons. It retains only topographic relief;
ocean is light gray and land is charcoal. No natural-color or satellite imagery
is used. These original tiles are retained as source assets; the viewer now uses
the land-only tiles described below.

`land-shade-v2.pmtiles` is the active land texture. It uses the public-domain
[Natural Earth 1:10m shaded relief](https://www.naturalearthdata.com/downloads/10m-raster-data/10m-shaded-relief/)
from the [high-resolution SR_HR archive](https://naturalearth.s3.amazonaws.com/10m_raster/SR_HR.zip),
toned to neutral gray with lifted shadows and clearer regional relief, using a
soft elevation tint from the original `earth-topology.png` texture. The same
detailed coastline masks out the sea. The archive contains 512 px WebP tiles
at z0–6; larger zooms
request finer tiles instead of stretching the old z3 texture. The vector
coastline remains sharp at maximum zoom. The source is a visual reference,
not a numerical DEM or a change to the ocean analysis grid.

`land-linework-v1.geojson` adds subtle vector lines from Natural Earth's
[1:50m rivers](https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_50m_rivers_lake_centerlines.geojson)
and [land boundaries](https://github.com/nvkelso/natural-earth-vector/blob/master/geojson/ne_50m_admin_0_boundary_lines_land.geojson).
Boundaries are for visual context, not authoritative delimitation.

Rebuild both assets with `python scripts/build-shaded-land.py SR_HR.tif earth-topology.png rivers.geojson boundaries.geojson`
(requires Pillow, NumPy, Shapely 2+, and `pmtiles==3.8.1`). Serve the PMTiles
archive as a static file supporting HTTP byte ranges (`206 Partial Content`);
clients transfer only requested tiles. The older `land-relief/` z0–3 tiles are
retained for older frontend releases and are not requested by the current map.

The visual finish uses the existing MapLibre WebGL renderer, with no additional
globe framework or remote imagery. `src/lib/globeLighting.ts` intersects camera
rays with the unit sphere using the custom layer's public camera matrices. It
shows a shaded navy sphere while map sources load, then reveals the surface
over 650 ms, retaining subtle directional shading and a blue Fresnel rim.
MapLibre's native Rayleigh/Mie atmosphere provides the outer scattering layer.
Surface lighting fades out between zoom 3.2 and 4.5 for local grid inspection;
it never modifies the grid values, categories, boundaries, or picking layer.
The light is a presentation light, not a simulation of the selected date's sun.
