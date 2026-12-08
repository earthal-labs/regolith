# Regolith

A Portolan catalog and map viewer in your own AWS account, from one CloudFormation stack. No servers to manage:
S3 holds the catalog, CloudFront serves it, and the viewer is static files built from
[regolith-ui](https://github.com/earthal-labs/regolith-ui).

> **Status: milestone 1, not yet deployed anywhere.** The stack synthesizes and passes `cfn-lint` and unit
> tests; it has not run in AWS. The "Launch stack" button isn't published yet.

## What the stack creates

- **Catalog bucket** (S3, private, encrypted, HTTPS only). The Portolan catalog lives under `catalog/`, the viewer
  under `viewer/`. Nobody reads the bucket directly.
- **CloudFront distribution** with Origin Access Control. `/` serves the viewer, `/catalog/*` serves the catalog
  with CORS and range requests (PMTiles, COG, GeoParquet), so QGIS and other sites can read it too.
- **Viewer**: the map (`/`, `CatalogExplorerApp`) and a dataset portal (`/portal.html`, `CatalogPortalApp`). A
  new stack shows how to publish data until the first push.

Data is added with [Portolan CLI](https://github.com/portolan-sdi/portolan-cli): `portolan push s3://<bucket>/catalog`.
An upload pipeline comes in milestone 2.

**Deleting the stack** removes everything it made, except the catalog bucket, which is kept by default
(`CatalogOnDelete=Retain`). Choose `Delete` to have it emptied and removed too.

## Deploy

[docs/deploy.md](docs/deploy.md) has the step-by-step for deploying from your computer with `cdk deploy`, and
for packaging a one-click release.

## Develop

```bash
pnpm install
pnpm --filter viewer dev     # viewer at http://localhost:5173; VITE_CATALOG_URL=<catalog.json> to point it at a catalog
pnpm check                   # typecheck, unit tests, cdk synth, cfn-lint, emptier tests
```

`pnpm check` needs Python 3 and `cfn-lint` (`pip install cfn-lint`).

| Folder | What |
| --- | --- |
| `viewer/` | Vite + React app on `@earthal-labs/regolith-ui` |
| `infra/` | AWS CDK app (`lib/regolith-stack.ts`) that synthesizes a plain CloudFormation template |
| `scripts/package-release.mjs` | Builds a quick-create release (template plus assets for the public release bucket) |
| `docs/` | Deploy steps |

## Licence

Apache-2.0. See [LICENSE](LICENSE).
