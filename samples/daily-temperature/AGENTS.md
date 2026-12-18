# AGENTS.md: Regolith sample, daily temperature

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
