<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/regolith-logo-dark.svg" />
    <img src="docs/brand/regolith-logo.svg" alt="Regolith" width="260" />
  </picture>
</p>

<p align="center"><strong>A complete GIS portal in your own AWS account, from one CloudFormation stack.</strong></p>

<p align="center">
  <a href="https://earthal-labs.github.io/regolith/">Docs</a> ·
  <a href="https://earthal-labs.github.io/regolith/deploy/">Deploy guide</a> ·
  <a href="https://earthal-labs.github.io/regolith-ui/demo/">Live demo</a> ·
  <a href="https://www.earthallabs.com/regolith">Website</a> ·
  <a href="https://github.com/earthal-labs/regolith-ui">regolith-ui</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

Regolith gives your organization a searchable data catalog, item pages, shareable maps, sign-in, members and groups, all
served from files in S3. There are no servers or databases to babysit, and when nobody is using it, it costs close to
nothing. Your data is stored as a [Portolan](https://github.com/portolan-sdi/portolan-spec) catalog (GeoParquet,
PMTiles and COG, indexed with STAC), so any STAC client or desktop GIS can read it too.

Regolith is open source and free to self-host. Earthal Labs also runs it for you on
[hosted and managed plans](https://www.earthallabs.com/pricing): same code, same version.

![The home page of a Regolith site: a search box, recently updated datasets and the catalog.](docs/images/regolith-home.jpg)

## Why Regolith

- **One stack, no servers.** S3 holds the catalog, CloudFront serves it, and the viewer is static files.
- **Your data stays yours.** It lives in your account, in open formats, and the bucket outlives the stack.
- **Add data from the browser.** Upload files or connect a service, and a four-step wizard publishes it.
- **People and permissions.** Cognito sign-in out of the box, or any OpenID Connect provider; roles, groups and sharing.
- **Maps worth sharing.** Explore any layer, build a web map, save it and send the link.
- **Nothing unexplained.** Every resource is tagged, named after the stack, and listed with its purpose and cost.

## Status

Early access. Members, groups, sharing and protected datasets are built in. Every merge to `main` deploys a staging
stack and then a live one. Coming next: versioned releases and a public one-click **Launch stack** link.

## Deploy

You need Node 22, pnpm 10 and AWS credentials.

```bash
pnpm install
pnpm stack:bootstrap                                    # once per account and region
pnpm stack:deploy --parameters AdminEmail=you@example.com
```

Open the `ViewerUrl` output, sign in with the emailed password, and add your first dataset. Parameters, custom domains and
clean-up are in the [deploy guide](https://earthal-labs.github.io/regolith/deploy/). Coding with an AI assistant?
`npx skills add earthal-labs/regolith` teaches it Regolith ([more](docs/ai.md)).

## What's in it

| Folder     | What                                                         |
| ---------- | ------------------------------------------------------------ |
| `infra/`   | AWS CDK app that synthesizes a plain CloudFormation template |
| `viewer/`  | The site: map, catalog and portal, built on regolith-ui      |
| `ingest/`  | The Add Data worker, built around Portolan CLI               |
| `samples/` | A small dated catalog for tests and demos                    |
| `docs/`    | The docs site's pages; `site/` builds them                   |
| `skills/`  | An agent skill for AI coding assistants                      |

Publishing from pipelines, custom domains, security, privacy, traffic and cost, and every resource the stack creates
are on the [docs site](https://earthal-labs.github.io/regolith/).

## Develop

Needs Node 22, pnpm 10, Python 3, `cfn-lint` and `ruff` (`pip install cfn-lint==1.62.0 ruff==0.16.9`). Works on Windows,
macOS and Linux.

```bash
pnpm check                  # typecheck, lint, format, tests, build, cdk synth, cfn-lint (what CI runs)
pnpm --filter viewer dev    # the site at http://localhost:5173 (VITE_CATALOG_URL=<catalog.json> to point it at one)
pnpm stack:diff             # what a deploy would change
pnpm --filter site dev      # the docs site, from docs/
```

## Releasing

Bump `version` in `package.json` and add its section to [CHANGELOG.md](CHANGELOG.md) in a PR. After it merges, the
Release workflow tags `vX.Y.Z`, publishes the GitHub release and the worker image. `pnpm release:package vX.Y.Z` builds
the one-click template ([docs/ci.md](docs/ci.md)).

## Security

Report vulnerabilities privately: see [SECURITY.md](SECURITY.md).

## Licence

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Built by [Earthal Labs](https://www.earthallabs.com).
