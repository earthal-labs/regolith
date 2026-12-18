"""Builds samples/daily-temperature: a small dated Portolan catalog for tests and docs.

Three synthetic daily temperature grids over Washington State, one Cloud Optimized GeoTIFF per day in EPSG:3857,
added with Portolan CLI so the result is exactly what `portolan push` publishes. Pushed to a Regolith stack, it
shows a map with a time slider without any custom code.

    uv run --with portolan-cli python scripts/make-sample-catalog.py

Needs portolan-cli (it brings rasterio, numpy and pyproj). The values are made up: they are not a forecast.
"""

import json
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
import rasterio
from pyproj import Transformer
from rasterio.transform import from_bounds

ROOT_AGENTS = """# AGENTS.md: Regolith sample, daily temperature

Notes for AI agents working with this catalog. It is a test fixture: three made-up daily temperature grids over
Washington State. The values are synthetic, not observations or a forecast.

## Collections

- `daily-temperature/`: one item per day (2026-12-01 to 2026-12-03), each a single-band Cloud Optimized GeoTIFF.
  See its `AGENTS.md`.

## Data access

Read `catalog.json`, follow its child link to `daily-temperature/collection.json`, and each item's `data` asset.
Published to a Regolith stack, the catalog is at `<ViewerUrl>/catalog/catalog.json`. Files are served with byte
ranges, so COG readers fetch only the tiles they need.

## Licence

CC0-1.0.
"""
COLLECTION_AGENTS = """# AGENTS.md: daily temperature (synthetic)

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
"""
ROOT = Path(__file__).resolve().parent.parent / "samples" / "daily-temperature"
COLLECTION = "daily-temperature"
DAYS = ["2026-12-01", "2026-12-02", "2026-12-03"]
WIDTH, HEIGHT = 64, 40
BOUNDS = (-124.8, 45.5, -116.9, 49.0)  # Washington State, lon/lat
AGENT_NOTES = {
    "AGENTS.md": ROOT_AGENTS,
    f"{COLLECTION}/AGENTS.md": COLLECTION_AGENTS,
}
PORTOLAN = str(Path(sys.executable).with_name("portolan"))


def portolan(*args):
    subprocess.run([PORTOLAN, *args], cwd=ROOT, check=True)


def write_grid(path, day_index):
    to_mercator = Transformer.from_crs(4326, 3857, always_xy=True)
    x0, y0 = to_mercator.transform(BOUNDS[0], BOUNDS[1])
    x1, y1 = to_mercator.transform(BOUNDS[2], BOUNDS[3])
    rows, cols = np.mgrid[0:HEIGHT, 0:WIDTH]
    # A west-to-east gradient with a band that drifts south each day: easy to see change between steps.
    values = 5 + 10 * cols / WIDTH + 4 * np.sin((rows + day_index * 6) / 6.0) + day_index * 1.5
    profile = dict(driver="COG", width=WIDTH, height=HEIGHT, count=1, dtype="float32", crs="EPSG:3857", nodata=-9999)
    with rasterio.open(path, "w", transform=from_bounds(x0, y0, x1, y1, WIDTH, HEIGHT), **profile) as dst:
        dst.write(values.astype("float32"), 1)
        dst.set_band_description(1, "temperature_c")


def main():
    if ROOT.exists():
        shutil.rmtree(ROOT)
    ROOT.mkdir(parents=True)
    portolan(
        "init",
        "--id",
        "regolith-sample",
        "--title",
        "Regolith sample: daily temperature",
        "--description",
        "Synthetic daily temperature grids over Washington State, for testing time maps. Not real data.",
        "--license",
        "CC0-1.0",
    )
    for i, day in enumerate(DAYS):
        folder = ROOT / COLLECTION / day
        folder.mkdir(parents=True)
        write_grid(folder / "temperature.tif", i)
        portolan("add", f"{COLLECTION}/{day}/temperature.tif", "--datetime", f"{day}T00:00:00Z")

    # Metadata Portolan asks for and can't infer: who made it, and what it is.
    path = ROOT / COLLECTION / "collection.json"
    collection = json.loads(path.read_text())
    collection["title"] = "Daily temperature (synthetic)"
    collection["description"] = "Made-up daily mean temperature in °C over Washington State, one grid per day. For testing only."
    collection["providers"] = [{"name": "Earthal Labs", "roles": ["producer", "processor", "host"], "url": "https://www.earthallabs.com"}]
    path.write_text(json.dumps(collection, indent=2) + "\n")
    for day in DAYS:
        item_path = ROOT / COLLECTION / day / f"{day}.json"
        item = json.loads(item_path.read_text())
        item["assets"]["data"].update(
            title=f"Temperature, {day}", description="Daily mean temperature in °C (synthetic), Cloud Optimized GeoTIFF in EPSG:3857."
        )
        item["assets"]["thumbnail"].update(title=f"Preview, {day}", description="Small preview image of the grid.")
        item_path.write_text(json.dumps(item, indent=2) + "\n")
    (ROOT / COLLECTION / "README.md").write_text(
        "# Daily temperature (synthetic)\n\nSource: generated by `scripts/make-sample-catalog.py` in earthal-labs/regolith. "
        "The values are made up for testing; they are not observations or a forecast.\n"
    )
    # Portolan writes AGENTS.md templates; keep the filled-in notes for agents.
    for path, text in AGENT_NOTES.items():
        (ROOT / path).write_text(text)
    portolan("check")


if __name__ == "__main__":
    main()
