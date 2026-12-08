# Changelog

All notable changes to Regolith. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Milestone 1: a CDK stack with a private S3 catalog bucket, CloudFront with Origin Access Control, CORS and range reads for `/catalog/*`, and the
  regolith-ui viewer (map and portal) with a getting-started screen for empty stacks.
- `CatalogOnDelete` parameter: the catalog bucket is kept on stack delete by default, or emptied and removed with `Delete`.
- One-click release packaging (`pnpm release:package`) for a quick-create template that needs no CDK bootstrap.
- Shared conventions with regolith-ui: Prettier, ESLint, `.editorconfig`, and one `pnpm check` entry point that CI runs.
