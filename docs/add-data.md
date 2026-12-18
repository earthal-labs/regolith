# Add Data

A signed-in admin adds a dataset to the catalog from the browser at `/add.html`, in four steps. Under the hood it is Portolan CLI doing the work, so what lands in the catalog is exactly what `portolan add` and
`portolan push` would make by hand, with the metadata filled in.

## The steps

| Step       | What the person does                                                                                                                                                             | What runs                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 1. Source  | Upload files (drag and drop, zips welcome), or give a file URL, a REST feature service (FeatureServer/MapServer), a WFS, a Carto table, or a link to data that stays where it is | Browser uploads straight to S3 with presigned URLs, two files at a time                                           |
| 2. Check   | Sees what Portolan made of it: format, rows, fields, bounds, CRS, Portolan's findings; picks service layers                                                                      | An "inspect" job: fetch, `portolan add` (or `extract --dry-run`), `portolan check --json`, in a throwaway catalog |
| 3. Details | New dataset or a new time step of an existing one; title, id, description, tags, licence, source and its link, date                                                              | Nothing yet; the id is checked against the live catalog                                                           |
| 4. Add     | Reviews and publishes                                                                                                                                                            | A "publish" job: fetch, convert, describe, check, `portolan push`, CloudFront invalidation                        |

The worker writes what a good STAC collection needs and Portolan's `check` asks for: licence (with a `license` link), producer and licensor
providers, one host provider (the catalog, at the stack's URL), asset titles, `contacts` with the uploader as publisher (name from the sign-in
token, never from the request body), `created` on a new collection and `updated` every time.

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

- **Sign-in is plain OpenID Connect.** `SignIn=Cognito` (the default) makes a user pool in the stack; `SignIn=OIDC` uses any provider
  instead: give `OidcIssuer` and the client id of a public client whose redirect URLs are the viewer's pages (`<viewer>/`, `/index.html`, `/portal.html`, `/add.html`, `/receipt.html`). `SignIn=None` turns
  Add Data off and the API answers 503.
- **The Cognito sign-in page looks like the site.** The pool is on the Essentials plan (free up to AWS's monthly active user
  allowance) so it can use the newer managed sign-in page, styled by `infra/lib/sign-in-branding.ts`: the site's blue buttons,
  the hero's navy behind a white form, and the site's mark above it. Fonts are the sign-in page's own. Another provider's page
  is styled in that provider.
- **Roles are Regolith's, not the token's.** The provider only proves who someone is. `AdminEmail`, the one required parameter, becomes
  the first administrator on their first sign-in with that email verified (Cognito also emails them a temporary password). Everyone
  else is invited from the portal, one at a time or many from a CSV file (`POST /api/portal/users/bulk`, at most 100 per
  request); Add Data needs a role that may add content (Publisher or Administrator). See [sharing.md](sharing.md).
- **Cognito sends at most 50 invitation emails a day** with its built-in email. A bulk invite past that limit saves the
  ones whose email went out and reports the rest as "not sent" (they aren't kept as invitations), so the file's leftover rows
  can be sent again the next day. For more, configure the user pool to send through your own verified email (Amazon SES).
- **The API trusts only the token.** It accepts tokens whose `aud`, `client_id` or `azp` is the client id and whose issuer matches, rejects `alg: none`
  and expired tokens, and reads the publisher's name from the token.
- **The worker refuses private addresses.** URLs must be `https` and resolve to public IPs, checked again on every redirect, so a URL can't reach the
  task's credential endpoint or anything in the VPC. Zips are unpacked with size, entry and path checks.
- **The task can write `catalog/` and invalidate this distribution, nothing else.** The Lambda can run only this task definition on this cluster.
- **Nothing outlives the stack** except the catalog bucket: the work bucket is emptied and deleted, and every log group is removed.

## Who owns a dataset

The person who publishes a new dataset owns it: when the wizard sees the job finish, the API records the dataset as their
portal item, shared with everyone (its files are public). Its owner, with a role that may edit their own content, and
administrators may edit it, add to it, replace it and delete it. Datasets published before this record existed, or with
Portolan CLI, have no owner: administrators can change them, and can hand them to a member with Change owner.

## Editing a dataset's details

On a dataset's item page, its owner (with a role that may edit their own content) or an administrator can choose Edit and
change the title, summary, description, terms of use, acknowledgements, tags and licence. The description, terms and
acknowledgements are Markdown, with a formatting tool bar (tables included); the viewer never turns HTML in them into
markup. Saving calls `PATCH /api/portal/items/:id/details`: the API checks the person with the portal's rules, writes the
fields into the dataset's `collection.json` (`regolith:summary`, `description`, `regolith:terms`,
`regolith:acknowledgements`, `keywords`, `license`, and `updated`), updates the title on the catalog's link to it, and
clears CloudFront's copies. The catalog bucket is versioned, so an earlier version can be restored from the S3 console.

- The API may read and write only the catalog's `.json` documents, never its data files.
- A later Add Data run on the same dataset keeps the edits (the worker starts from the published `collection.json`). A
  `portolan push` from a copy of the catalog on someone's computer replaces them with that copy's text.
- Portolan's generated `README.md` for the dataset is not rewritten until the next Add Data run.

## A dataset's history, new versions, styles and deletion

- **History** reads the dataset's own `versions.json` (Portolan's version log), so it needs no API. **Restore** calls
  `POST /api/portal/items/:id/restore {version}`: the API checks the person as for Edit, finds the dataset in the catalog
  and starts a `restore` job. The worker lists the bucket's object versions under the dataset's folder, copies back each
  file as it was just before the next version was made (S3 versioning keeps them), removes files added since, and adds a
  version "Restored from X" to `versions.json`, so the history only moves forwards.
- **Upload new version** opens `add.html?update=<id>`. The wizard takes one upload (a shapefile's parts are fine) and the
  worker drops the dataset's data and source files, names the upload after the old data file, and runs `portolan add`:
  Portolan converts it and records a new version. Datasets made of several items are refused; add to them instead.
- **Delete** (`DELETE /api/portal/items/:id`) starts a `delete` job: the catalog stops linking the dataset, then its files
  get delete markers. Earlier versions stay in the bucket and can be restored from the S3 console.
- **Save a style** (`POST /api/portal/items/:id/styles`, from the map's symbology panel) is done by the API itself: it
  writes `styles/<name>.json` beside the collection (a MapLibre style with the symbology in its metadata) and lists it
  as an asset with roles `style` (and `default` for the one maps open with, which also becomes `regolith:symbology`).
- **New thumbnail** (Edit details > Thumbnail, `PUT /api/portal/items/:id/thumbnail`) is done by the API itself: a PNG,
  JPEG, WebP or GIF of at most 1 MB, checked against its first bytes, goes to `thumbnails/<time>.<ext>` beside the
  collection and becomes its only `thumbnail` asset (an animated one stops showing). Older pictures stay, unlisted. A
  later local `portolan push` of the collection overwrites it.
- **Change owner** (`PUT /api/portal/items/:id/owner {userId}`, administrators) hands a dataset or web map to an active
  member; its sharing stays as it was. `GET /api/portal/items/:id/owner` names the owner to anyone who may see the item.
- **Organization > Status** shows counts and the catalog's size (from the root `versions.json`) and a catalog check: a
  `check` job downloads the catalog's JSON and Markdown, runs `portolan check --metadata --no-data --live` against the
  site's address, and writes the findings to `health/latest.json` in the work bucket.
- Publishing a dataset records it in **Organization > Activity** when the person following the job sees it succeed.
- The collection's host provider is the organization as described on **Organization > Site > Organization** (name,
  link, contact email); without one it is the catalog's title.

## Portolan 0.10 gotchas the worker handles

- `portolan pull` fetches data files and `versions.json` but not the collection and item JSON; without them a later `add` drops the older items. The
  worker downloads them after `pull`.
- Rasters must sit in `collection/item/` folders; vectors in `collection/`. Mixed uploads are refused with a plain message.
- Zips aren't supported by `add`: the worker unpacks them first (keeping `.gdb` folders whole).
- `info` only works on cloud-native files, so the Check step reads `check --json` and the collection Portolan wrote.
- DuckDB's spatial and httpfs extensions are installed into the image at build time; the task has no reason to download code at run time.
- A raster in a projection other than Web Mercator gets a Web Mercator overview beside it (`<name>.web.tif`, the STAC
  object's `visual` asset, with statistics and overviews), as the Portolan spec recommends: maps draw it tile by tile at
  full detail instead of warping a small overview in the browser. `add` would take that file for new data, so the
  worker uploads it itself before `push` publishes the JSON that names it; it is not in `versions.json`.
  [`ingest/regolith_ingest/overviews.py`]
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

## Members, groups and sharing

See [sharing.md](sharing.md).
