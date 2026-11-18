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

`land-relief/` uses the same grayscale elevation texture, with transparent sea
pixels masked by the detailed Natural Earth coast polygons. The relief layer
sits above the land mask and event layers and stays visible at every supported
zoom. Tiles cover zoom levels 0–3; MapLibre enlarges the highest available tiles
above zoom 3, so zooming preserves texture without adding elevation resolution.
The vector land mask and coastline remain detailed when inspecting the coast.
Only lighting and atmosphere styling diminish as the camera moves closer.

Rebuild with `python scripts/build-land-relief.py /path/to/earth-topology.png`
(requires Pillow and NumPy). These tiles are a visual texture, not a numerical
DEM, and do not change the analysis grid's resolution.

The visual finish uses the existing MapLibre WebGL renderer, with no additional
globe framework or remote imagery. `src/lib/globeLighting.ts` intersects camera
rays with the unit sphere using the custom layer's public camera matrices. It
shows a shaded navy sphere while map sources load, then reveals the surface
over 650 ms, retaining subtle directional shading and a blue Fresnel rim.
MapLibre's native Rayleigh/Mie atmosphere provides the outer scattering layer.
Surface lighting fades out between zoom 3.2 and 4.5 for local grid inspection;
it never modifies the grid values, categories, boundaries, or picking layer.
The light is a presentation light, not a simulation of the selected date's sun.
