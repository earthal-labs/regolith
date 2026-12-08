# Sample catalog: push a time series, get a time map

`samples/daily-temperature/` is a small, real Portolan catalog with one collection of three dated items: made-up daily
temperature grids over Washington State, one Cloud Optimized GeoTIFF per day. It shows what any dated catalog
gets from a Regolith stack, with no custom code. It's also what the stack's tests check against.

The values are synthetic. They are not observations or a forecast.

## Try it on a stack

```bash
cd samples/daily-temperature
portolan push s3://<CatalogBucketName>/catalog     # the stack's PublishCommand output
```

Open `ViewerUrl`. The catalog lists **Daily temperature (synthetic)**. Turn it on to see the grid, and step through
1 to 3 December with the time slider, which starts at the latest day.

Known gaps in regolith-ui 0.2.0, tracked in the library:

- The grid draws as a solid dark rectangle, because single-band COGs aren't coloured yet
  ([regolith-ui#19](https://github.com/earthal-labs/regolith-ui/issues/19)).
- A collection whose COGs are only on its items can't be switched on, so the sample also gives the collection an
  `overview` asset pointing at the latest day ([regolith-ui#18](https://github.com/earthal-labs/regolith-ui/issues/18)).

Pushing the sample replaces whatever catalog the stack had. Use a test stack.

## What makes a catalog "dated"

What the viewer looks for, and what the sample shows:

- One collection with **two or more items** whose `datetime` (or `start_datetime`) values differ. Portolan CLI
  sets them with `portolan add <file> --datetime <ISO time>`, one item per folder.
- Each item has **one drawable asset**: a COG in EPSG:3857 (as here), a PMTiles archive, or a small GeoParquet file
  with the `data` role.
- The collection's temporal extent covers the items. Portolan fills it in.

For vector data that changes over time, such as fixed boundaries coloured by each run's values, see regolith-ui's
documentation for the `regolith:join` collection field (0.2.0 and later).

## Rebuild it

```bash
python3 -m venv .venv && .venv/bin/pip install portolan-cli
.venv/bin/python scripts/make-sample-catalog.py
```

The script writes the grids, runs `portolan init` and `portolan add` for each day, fills in the title, providers and
README that Portolan asks for, and finishes with `portolan check`. It was last run with Portolan CLI 0.10.0. In
environments that can't download DuckDB extensions, also install `duckdb-extension-spatial`, matching the installed
`duckdb` version.
