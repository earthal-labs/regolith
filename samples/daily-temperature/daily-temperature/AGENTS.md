# AGENTS.md: daily temperature (synthetic)

## Overview

Daily mean temperature in °C over Washington State (-124.8, 45.5, -116.9, 49.0), one grid per day for
2026-12-01 to 2026-12-03. Made up for testing time maps: a west-to-east gradient with a band that drifts south each
day. Do not use it for analysis.

## Accessing the data

Each item folder holds `temperature.tif` (the `data` asset, a 64 x 40 COG in EPSG:3857, one band, °C) and
`temperature.thumb.jpg` (the `thumbnail` asset). `items.parquet` indexes the items.

```python
import rasterio

with rasterio.open("2026-12-01/temperature.tif") as grid:
    celsius = grid.read(1)
```

## Usage notes

- Items differ only by `datetime`; a viewer shows them as one layer with a time slider.
- Colouring comes from `render:colormap_name` and the band statistics on each item.
