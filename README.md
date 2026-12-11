# Regolith

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/brand/regolith-logo-dark.svg" />
  <img src="docs/brand/regolith-logo.svg" alt="" width="240" />
</picture>

A Portolan catalog and map viewer in your own AWS account, from one CloudFormation stack: S3 holds the catalog, CloudFront serves it, and the viewer is
static files built from [regolith-ui](https://github.com/earthal-labs/regolith-ui). No servers to manage.

## Status

Early access. A stack built from `main` runs in AWS, with a staging stack in front of it: every merge to `main` deploys
staging, smoke-tests it, then deploys the live stack ([docs/ci.md](docs/ci.md)). Data comes in with Portolan CLI or the
Add Data wizard in the browser, sign-in is Cognito by default (any OpenID Connect provider works), and members, groups
and sharing live in the stack. Still to come: private catalogs served through signed cookies, and the public one-click
"Launch stack" link with versioned releases.

## Deploy

From your computer with the AWS CDK, for testing:

```bash
pnpm install
pnpm stack:bootstrap   # once per account and region
pnpm stack:deploy --parameters AdminEmail=you@example.com
```

Then publish a catalog with the `PublishCommand` the stack prints (`portolan push s3://<bucket>/catalog`). The full walkthrough, parameters, outputs, a test
checklist and clean-up are in [docs/deploy.md](docs/deploy.md).

| Parameter              | Default          | Meaning                                                                                                |
| ---------------------- | ---------------- | ------------------------------------------------------------------------------------------------------ |
| `SiteTitle`            | blank            | Header title; blank uses the catalog's title                                                           |
| `CatalogOnDelete`      | `Retain`         | `Retain` keeps the catalog bucket when the stack is deleted; `Delete` empties it too                   |
| `PriceClass`           | `PriceClass_100` | CloudFront edge locations (100 = North America and Europe, the cheapest)                               |
| `WriterPrincipal`      | blank            | Account ID or role ARN that may publish to `catalog/` and invalidate the cache                         |
| `SignIn`               | `Cognito`        | Add Data sign-in: `Cognito` (in the stack), `OIDC` (any provider) or `None`                            |
| `AdminEmail`           | **required**     | The first admin (Cognito emails them a temporary password)                                             |
| `SignInMfa`            | `Off`            | `Required`: everyone also signs in with an authenticator app code (Cognito only)                       |
| `DomainName`           | blank            | Your own address, e.g. `maps.example.org`, with `CertificateArn` ([docs](docs/custom-domain.md))       |
| `CertificateArn`       | blank            | An issued ACM certificate in us-east-1 covering `DomainName`                                           |
| `ApiRequestsPerSecond` | `50`             | Most requests per second the API takes from everyone together; past it, a free 429                     |
| `WebAclArn`            | blank            | A web ACL to attach, e.g. from a CloudFront pricing plan, so updates keep it ([docs](docs/traffic.md)) |

## What's in it

- **Catalog bucket**: S3, private, encrypted, HTTPS only, versioned (a replaced or deleted file can be restored for 30 days). The catalog lives under
  `catalog/`, the viewer under `viewer/`. Nobody reads the bucket directly.
- **CloudFront** with Origin Access Control. `/` serves the viewer. `/catalog/*` serves the catalog with CORS and range requests, so PMTiles, COG and
  GeoParquet work in the browser, and QGIS or any STAC client can read it too.
- **Viewer**: the map at `/` (`CatalogExplorerApp`) and a dataset portal at `/portal.html` (`CatalogPortalApp`). A new stack says its catalog is
  empty and offers Add data (or the Portolan CLI steps) until the first dataset. Administrators can put a banner under the top bar of every page
  (maintenance, an outage, news) from Organization > Site > Banner.
- **Publishing from outside**: an optional writer role for pipelines and short cache lifetimes for catalog
  JSON. See [docs/publishing.md](docs/publishing.md).
- **Add Data**: a four-step wizard at `/add.html` (source, check, details, add) for uploads, file URLs, REST feature services, WFS and Carto. A Fargate task
  runs Portolan CLI and writes licence, providers, publisher and dates. Sign-in is any OpenID Connect provider, Cognito by default. See
  [docs/add-data.md](docs/add-data.md).
- **Locked-down pages**: the viewer sends a Content-Security-Policy that only runs its own scripts, and files opened straight from `catalog/` run no
  script at all. How the stack is secured, and what stays your job, is in [docs/security.md](docs/security.md).
- **Private by default**: nothing is sent to Earthal Labs, there are no analytics, and visitors' IP addresses aren't logged. What personal data the
  stack keeps, which outside services the viewer calls, and how to remove someone are in [docs/privacy.md](docs/privacy.md).
- **Cheap under load**: browsers keep scripts, data files and drawn thumbnails; CloudFront answers repeat requests, signed-out
  API reads included; the API has a rate ceiling. What a flood costs and the paid protections you can add are in
  [docs/traffic.md](docs/traffic.md).
- **Clean deletes**: deleting the stack removes everything it made, log groups included, except the catalog bucket (unless `CatalogOnDelete=Delete`).
  Administrators can also delete the site from Organization > Deployment, which leaves one IAM role behind
  ([docs/deploy.md](docs/deploy.md#from-the-site-delete-site)).
- **Nothing unexplained**: every resource the stack makes is listed with its purpose, cost and delete behaviour in
  [docs/resources.md](docs/resources.md), tagged `regolith:component`, and named after the stack. After an install, administrators see the live list at
  `/receipt.html` (the `ReceiptUrl` output); `pnpm stack:receipt` prints it from a terminal, and each Deploy run puts it in its summary.

| Folder                        | What                                                                                              |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| `infra/`                      | AWS CDK app (`lib/regolith-stack.ts`) that synthesizes a plain CloudFormation template            |
| `viewer/`                     | Vite + React app on `@earthal-labs/regolith-ui`                                                   |
| `ingest/`                     | The Add Data worker: Python around Portolan CLI, and its Dockerfile                               |
| `infra/lambda/api/`           | The Add Data API (Node, no dependencies): OIDC check, upload URLs, jobs                           |
| `scripts/package-release.mjs` | Packages a one-click release (template and assets for the public release bucket)                  |
| `samples/daily-temperature/`  | A small dated Portolan catalog for tests and trying the time map ([docs](docs/sample-catalog.md)) |
| `docs/publishing.md`          | Writer role and cache lifetimes                                                                   |
| `docs/deploy.md`              | Manual deploy and test steps                                                                      |
| `docs/custom-domain.md`       | Serving the site at your own domain                                                               |
| `docs/traffic.md`             | Caching, rate limits, what a flood costs, and optional DDoS protection                            |
| `docs/resources.md`           | Every resource the stack creates: purpose, cost, tags, names (generated, `pnpm docs:resources`)   |
| `docs/security.md`            | Who can do what, headers, data protection, your responsibilities, known gaps                      |
| `docs/privacy.md`             | Personal data kept, outside services, browser storage, removing someone                           |

## Develop

Needs Node 22, pnpm 10, Python 3, `cfn-lint` and `ruff` (`pip install cfn-lint==1.62.0 ruff==0.16.9`, the versions CI uses;
`pnpm check` says so when one is missing). Works on Windows, macOS and Linux.

| Command                    | What it does                                                                                                       |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `pnpm install`             | Installs everything, including regolith-ui from its release tag                                                    |
| `pnpm check`               | Typecheck, lint (ESLint, ruff), format check, tests, build (viewer and `cdk synth`), then `cfn-lint`. CI runs this |
| `pnpm --filter viewer dev` | Viewer at <http://localhost:5173>. `VITE_CATALOG_URL=<catalog.json>` points it at a catalog                        |
| `pnpm format`              | Prettier                                                                                                           |
| `pnpm stack:bootstrap`     | CDK bootstrap, once per account and region (needed for `stack:deploy` only)                                        |
| `pnpm stack:diff`          | What a deploy would change in your AWS account                                                                     |
| `pnpm stack:deploy`        | Deploys to the AWS account in your environment (`AWS_PROFILE` or `--profile`, SSO included)                        |
| `pnpm stack:destroy`       | Deletes the stack                                                                                                  |

## Releasing

Merging to `main` deploys the staging stack and then the live one from GitHub Actions, with smoke tests in between
([docs/ci.md](docs/ci.md)).

1. In a PR, bump `version` in `package.json` and add its `## [X.Y.Z] - YYYY-MM-DD` section to [CHANGELOG.md](CHANGELOG.md). Once
   it merges and CI passes, the Release workflow tags the commit `vX.Y.Z`, creates the GitHub release and publishes the
   worker image for that tag.
2. `pnpm release:package vX.Y.Z --regions us-east-1` writes `release/vX.Y.Z/`: the template (assets referenced from `earthal-regolith-releases-<region>`,
   no CDK bootstrap needed) and a `PUBLISH.md` with the upload commands and the quick-create link.
3. Upload with credentials for the release account. This step isn't set up yet: it waits on the AWS account decision.

## Security

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The viewer's bundled packages and their licences are listed in
`third-party-licenses.md`, built beside the viewer and served with it.
