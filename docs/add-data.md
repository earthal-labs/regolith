# Add Data

A signed-in admin adds a dataset to the catalog from the browser at `/add.html`, in four steps modelled on a hosted GIS portal's
Add Item flow. Under the hood it is Portolan CLI doing the work, so what lands in the catalog is exactly what `portolan add` and
`portolan push` would make by hand, with the metadata filled in.

## The steps

| Step       | What the person does                                                                                                                                              | What runs                                                                                                         |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1. Source  | Upload files (drag and drop, zips welcome), or give a file URL, a REST FeatureServer/MapServer, a WFS, a Carto table, or a link to data that stays where it is | Browser uploads straight to S3 with presigned URLs, two files at a time                                           |
| 2. Check   | Sees what Portolan made of it: format, rows, fields, bounds, CRS, Portolan's findings; picks service layers                                                       | An "inspect" job: fetch, `portolan add` (or `extract --dry-run`), `portolan check --json`, in a throwaway catalog |
| 3. Details | New dataset or a new time step of an existing one; title, id, description, tags, licence, source and its link, date                                               | Nothing yet; the id is checked against the live catalog                                                           |
| 4. Add     | Reviews and publishes                                                                                                                                             | A "publish" job: fetch, convert, describe, check, `portolan push`, CloudFront invalidation                        |

The worker writes what a good STAC collection needs and Portolan's `check` asks for: licence (with a `license` link), producer and licensor
providers, one host provider (the catalog, at the stack's URL), asset titles, `contacts` with the uploader as publisher (name from the sign-in
token, never from the request body), `created` on a new collection and `updated` every time ([#25]).

## How it fits together

```
browser /add.html ──OIDC (PKCE)──▶ Cognito or any OIDC provider
   │
   ├─ /api/* (CloudFront) ─▶ API Gateway HTTP API ─▶ Lambda (Node 22, no dependencies)
   │                             verifies the JWT (discovery + JWKS), checks the admin claim,
   │                             presigns uploads, starts and reads jobs
   │
   └─ PUT uploads ─▶ work bucket (uploads/ 3 days, jobs/ 30 days)
                          │
                 ECS RunTask ─▶ Fargate task (2 vCPU, 8 GB, 50 GiB disk, public subnets, no NAT)
                                 python -m regolith_ingest: Portolan CLI 0.10, DuckDB spatial/httpfs preinstalled
                                 writes jobs/<id>/status.json, pushes to catalog/, invalidates the cache
```

- **Sign-in is plain OpenID Connect.** `SignIn=Cognito` (the default) makes a user pool, an `admins` group and the first admin from `AdminEmail`.
  `AdminEmail` is the one required parameter: with Cognito it gets a temporary password by email, and under any provider a
  token with that email, verified, is an admin. `SignIn=OIDC` uses any provider instead (Clerk, Keycloak, Auth0, Entra, your own): give `OidcIssuer` and the client id of a public client whose
  redirect URL is `<viewer>/add.html`. `AdminClaim` (a dotted path into the token, default `cognito:groups`) and `AdminValue` (default `admins`)
  say who is an admin; with Keycloak that might be `realm_access.roles` and `regolith-admin`. `SignIn=None` turns Add Data off and the API answers 503.
- **The API trusts only the token.** It accepts tokens whose `aud`, `client_id` or `azp` is the client id and whose issuer matches, rejects `alg: none`
  and expired tokens, and reads the publisher's name from the token.
- **The worker refuses private addresses.** URLs must be `https` and resolve to public IPs, checked again on every redirect, so a URL can't reach the
  task's credential endpoint or anything in the VPC. Zips are unpacked with size, entry and path checks.
- **The task can write `catalog/` and invalidate this distribution, nothing else.** The Lambda can run only this task definition on this cluster.
- **Nothing outlives the stack** except the catalog bucket: the work bucket is emptied and deleted, and every log group is removed.

## Portolan 0.10 gotchas the worker handles

- `portolan pull` fetches data files and `versions.json` but not the collection and item JSON; without them a later `add` drops the older items. The
  worker downloads them after `pull`.
- Rasters must sit in `collection/item/` folders; vectors in `collection/`. Mixed uploads are refused with a plain message.
- Zips aren't supported by `add`: the worker unpacks them first (keeping `.gdb` folders whole).
- `info` only works on cloud-native files, so the Check step reads `check --json` and the collection Portolan wrote.
- DuckDB's spatial and httpfs extensions are installed into the image at build time; the task has no reason to download code at run time.
- `push` merges child links into the remote `catalog.json` with conditional writes; the worker rebases the local root on the remote one first so a
  fresh catalog never overwrites another dataset's link.

## Not tested yet

- Nothing here has run in AWS. `pnpm check` covers synth, cfn-lint, the API (OIDC and routes, against forged and tampered tokens), and the worker
  (20 Python tests). The worker was also run end to end with the real Portolan CLI against a local S3 (moto): inspect, publish a new dataset,
  append a raster time step, id clash, SSRF refusal.
- The worker image is built and smoke-tested (Portolan runs, DuckDB extensions load with no network) by GitHub Actions
  (`.github/workflows/ingest-image.yml`) on every pull request that touches `ingest/`. Main publishes
  `ghcr.io/earthal-labs/regolith-ingest:main`, which `pnpm stack:deploy` uses; a tag `vX.Y.Z` publishes the image that release's template names.
  Nobody deploying Regolith needs Docker. The package must be made public once in its GitHub settings.

## Next: users, groups and sharing

The owner decided (2026-12-09) that users, roles and groups live in Regolith's own store (DynamoDB), portal-style, not in the sign-in token.
The sign-in provider only proves who someone is (`sub`, `email`); members create groups and invite people inside Regolith.

- The API will implement the REST contract regolith-ui's `createHttpPortal` speaks (regolith-ui `docs/portal-api.md`: `/me`, `/roles`, `/users`,
  `/groups`, `/groups/:id/members`, `/items/:id/sharing`, `/featured`), with the library's reference rules for who sees what.
- The first admin comes from `AdminEmail`. `AdminClaim`/`AdminValue` stay only until the role store lands, then go.
- Each dataset is shared with its **owner**, **groups**, the **organization** (anyone signed in) or **everyone**, chosen in the Details step.
- The server enforces it ([#26]): public data stays under `catalog/`; everything else is published to a separate root per audience, behind CloudFront
  signed cookies the API issues after sign-in. The public `catalog.json`, `versions.json` and Portolan's side files never mention a restricted
  collection, and a leak test proves it.

[#25]: https://github.com/earthal-labs/regolith/issues/25
[#26]: https://github.com/earthal-labs/regolith/issues/26
