# Changelog

All notable changes to Regolith. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Milestone 1: a CDK stack with a private S3 catalog bucket, CloudFront with Origin Access Control, CORS and range reads for `/catalog/*`, and the
  regolith-ui viewer (map and portal) with a getting-started screen for empty stacks.
- `CatalogOnDelete` parameter: the catalog bucket is kept on stack delete by default, or emptied and removed with `Delete`.
- One-click release packaging (`pnpm release:package`) for a quick-create template that needs no CDK bootstrap.
- `WriterPrincipal` parameter: an optional writer role scoped to `catalog/` and cache invalidation, for pipelines outside the stack ([#2]).
- Separate cache lifetimes: catalog JSON and Portolan's `items.parquet` indexes 60 seconds, data files 1 day, both honouring `Cache-Control` ([#4]).
- `samples/daily-temperature/`: a small dated Portolan catalog (three daily COGs) with a generator script, tests and
  [docs/sample-catalog.md](docs/sample-catalog.md).
- Shared conventions with regolith-ui: Prettier, ESLint, `.editorconfig`, and one `pnpm check` entry point that CI runs.

### Changed

- The viewer uses regolith-ui 0.4.2: animated raster layers (`regolith:animate`, `regolith:zoom`), viewer settings from the root catalog (`regolith:viewer`), mobile layout, time slider and thumbnail fixes.
- `pnpm test` finds a working Python 3 on Windows instead of calling `python3`, which is often the Microsoft Store alias there.
- `pnpm stack:*` scripts work with SSO and other AWS CLI profiles: they pass the profile's temporary credentials to CDK. New `pnpm stack:bootstrap`.
- The viewer uses regolith-ui 0.2.1: single-band COGs are coloured with a legend, and item-only dated collections can be switched on, so the
  sample no longer needs an `overview` asset.

[#2]: https://github.com/earthal-labs/regolith/issues/2
[#4]: https://github.com/earthal-labs/regolith/issues/4
