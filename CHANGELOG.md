# Changelog

All notable changes to Regolith. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- With online basemaps off, an organization's style basemap that keeps its tiles, fonts or icons on other hosts now
  draws in full (regolith-ui v0.78.0, which also lets site bar tabs carry a label per language).

### Security

- A removed member's access tokens are deleted with them, and so are yours when you delete your account. Before, a
  token outlived its member, and because it carried their verified email it could rejoin an organization that lets
  that email domain join, or accept a new invitation to the same address. A token now only ever matches the member
  it was made for. If your organization uses "join by email domain", update to close this.

### Changed

- The viewer and the API move from regolith-ui v0.80.1 to v0.84.0. New for sites: the Map tab is back beside Catalog,
  and the map page carries the site's tabs. A saved web map opens view-only, as its author left it, with Edit (for
  people who may save it) or Open in Map leading to the workspace, and a dataset's View is the same map with its
  tools. Export, copy link and embed are one Share tool on the map instead of buttons in the header. On a phone a
  mark stands in for the site's name (the site's logo, or a Home icon when it has none; a site with a logo never
  shows the icon first) and two or more tabs fold into a menu button. Pages keep their shape while they load.
- Maps open on the area of the catalog's own data instead of North America: the box around the datasets a visitor may
  open, where a layer that spans the world only counts when nothing smaller is there. Organization > Site > Maps >
  "Opens on" still decides when it names one dataset's area, and so does a catalog's own start view
  (`"regolith:viewer".view`). A catalog with no dataset that says where it is keeps the old view.
- The Deploy and Sharing pages say what to do when a sign-in email never arrived or its temporary password ran out
  (7 days): one command resends the first administrator's, and a member is removed and invited again.
- The install screen and the docs describe sign-in as it is now: for the whole site (members, sharing and Add Data),
  not only Add Data. The Traffic page no longer says group sharing alone stops downloads (that needs "Protect its
  files too"), and the Sharing, Add Data, Deploy, Security and Privacy pages drop notes that were out of date.
- Organization > Site is grouped into Identity, Pages and Maps (seven sections instead of ten), and Organization >
  Status shows one health card with each catalog-check finding under the grade area it counts against, plus "Save
  drawn thumbnails" (regolith-ui v0.77.0). [docs/organization.md](docs/organization.md) describes every Organization tab.

### Added

- Five more interface languages: Chinese (Simplified), Arabic, Portuguese, Japanese and Hindi, beside English, German,
  French and Spanish. Arabic reads right to left: the layout mirrors, while maps, time sliders and colour ramps stay as
  they are. German, French and Spanish were read through again, dates and numbers follow the chosen language, and a
  page no longer shows English for a moment while its language loads (regolith-ui v0.79.0).
- Add Data, Organization > Deployment, Delete site and the first page of a new site are in all nine languages too
  (they were English in every language), with the default home headline and the Deployment tab's name. In Arabic a
  field for a web address keeps the address left to right (regolith-ui v0.80.1). What the server and Portolan say in
  their own words is still English: an error's detail, a check's findings and the descriptions in the resource list.
- A signed-in smoke test for staging (`scripts/smoke-signed-in.mjs`, [docs/ci.md](docs/ci.md)): with an access token it
  publishes a small dataset, protects its files, checks they are refused without access and open with the member's
  cookies and a signed link, opens them again and deletes the dataset. It runs after each staging deploy once the
  `STAGING_SMOKE_TOKEN` secret is set, and doesn't block the live deploy yet.
- Error pages: a link to a map, dataset or group that is missing or not shared shows "not found" (the same page for
  both), members' pages ask to sign in or say there is no access, and administrators can reword each page on
  Organization > Site > Error pages (regolith-ui v0.76.0).
- `OwnCatalogBucket`: at install, keep the catalog in your own empty S3 bucket in the stack's region. The stack checks
  and sets it up, refuses to switch buckets on a running site, and never deletes it.
- Access tokens: members make tokens on their Account page for scripts and tools (`Authorization: Bearer rgl_pat_...`),
  1 to 365 days, revocable; only hashes are stored, and tokens can't manage tokens (regolith-ui v0.75.0).
- Links for desktop tools: signed links to a protected dataset's files, for 1 or 7 days, from its item page; each one
  made is logged (regolith-ui v0.74.0).
- Activity archive: every activity entry is also kept in its own table, so Organization > Activity reaches back as far
  as the period asks (not just the latest 300), and "Download CSV" exports it (regolith-ui v0.73.0).
- `SignInEmailFrom` / `SignInEmailIdentity`: Cognito sends sign-in and invitation emails from your own Amazon SES
  address, past the shared sender's 50 a day.
- `MonthlyBudget`: an optional monthly cost budget that emails the admin at 80% spent and when the forecast passes 100%.
- Protected files: the share dialog's "Protect its files too" moves a dataset behind sign-in (restricted/, CloudFront
  signed cookies per dataset). Members it's shared with find it in their catalog and get cookies for its files, renewed
  while the site is open and cleared on sign-out; everyone else gets neither. Making it public moves it back.
- Web maps are shared all or nothing: sharing a map wider than one of its layers lists those layers and offers to share
  them too (regolith-ui v0.72.0).
- Who finds a dataset: a dataset added with Add Data can be shared with the organization or some groups, and the
  catalog then lists it only for them. Every catalog.json is now answered by the API for the visitor (signed-out copies
  are cached for a minute). The dataset's files stay public to anyone with a link, and the share dialog says so
  (regolith-ui v0.71.0).

### Changed

- The ingest worker image is pinned by digest: releases and CI deploys resolve the tag once and the stack pulls exactly
  that image.
- The viewer and the API move from regolith-ui v0.57.1 to v0.63.0. New for sites: a language menu when the catalog is
  published in more than one language, with the opening language and the menu under Organization > Site; large
  GeoParquet tables paged over byte ranges; the map asks for PMTiles instead of reading a GeoParquet file over 25 MB;
  long filter values and tags cut cleanly; item-page tables fill their card; mobile full-screen maps and the theme
  tokens from v0.58 to v0.61.
- regolith-ui v0.64.0: the site's own text (menus, buttons, map tools, item pages, Home) in English, German, French and
  Spanish. The language menu switches the interface and a translated catalog together, and Organization > Site >
  Language picks which interface languages it offers.
- regolith-ui v0.65.0: the admin screens (Organization, groups, content and sharing, account, Add Data) in the same four
  languages.
- regolith-ui v0.66.0: bring your own basemap. Organization > Site > Basemaps lists the organization's basemaps (a
  `.pmtiles` file uploaded into the catalog bucket's basemaps/, or the address of a PMTiles file, style or tile service),
  picks the one maps open on, and can switch the public basemaps off so no map calls an outside basemap service.
  Uploaded files are served at /basemaps/ to everyone who can open the site; a file no basemap names any more is removed
  a day after upload. The catalog bucket now also accepts presigned PUTs from the browser (CORS), and the API may write,
  list and delete basemaps/ only.
- regolith-ui v0.67.0: Organization > Catalog grades the catalog after the Portolan catalog rubric (five areas a
  program can check, capped by the check's errors), and the catalog check keeps each rule's wording and who can fix it.
- regolith-ui v0.68.0: rasters and GeoParquet in other projections (UTM, national grids, longitude/latitude) draw on the
  map; a raster item in another projection used to draw nothing.
- regolith-ui v0.69.0: no change for Regolith sites (the library adds site settings and a starter for sites without a
  backend).
- regolith-ui v0.70.0: map buttons in the site's language and basemap place names in the reader's language where the
  tiles carry them; on phones the item page's band fits the screen and description tables scroll instead of squeezing.

### Added

- Add Data writes a Web Mercator overview (`visual` asset) for each raster in another projection, so maps draw it at
  full detail. The data file is published unchanged.

### Fixed

- Saving the organization's banner did nothing: the API still ran regolith-ui v0.46.2's portal engine, which drops
  fields it doesn't know. The API now pins v0.47.0, and a test fails whenever the viewer and the API pin different
  releases.

### Added

- Organization-wide banner (regolith-ui v0.47.0): administrators turn on a notice under the top bar of every page from
  Organization > Site > Banner, with a type (info, warning, critical), an optional link and time window, and whether
  visitors may close it. It is stored with the site's other settings; signed-out visitors see a change within a minute.
- A new stack's first page sits under the site bar (sign-in, the banner), says the catalog is empty, and offers Add data
  in the browser, with the Portolan CLI steps one click away. Stacks without sign-in show the CLI steps directly.

- `SignInMfa` parameter (default `Off`): `Required` makes everyone using the stack's Cognito sign-in add an
  authenticator app (one-time codes) at their next sign-in. Changing it is an in-place update of the user pool.
- The viewer sends a Permissions-Policy (camera, microphone, payment and USB off; location and full screen for its own
  pages), and the smoke test checks it.
- The viewer build writes `third-party-licenses.md` (every bundled package with its licence text), served beside the
  viewer; the smoke test checks it is there.
- `SECURITY.md`, `docs/security.md` (who can do what, headers, data, your responsibilities, known gaps) and
  `docs/privacy.md` (personal data kept, outside services, browser storage, removing someone).
- Dependabot: weekly grouped updates for npm, the ingest worker's Python packages and base image, and GitHub Actions
  (regolith-ui and Portolan CLI stay pinned by hand).

- A map the catalog publishes (in the root catalog's `regolith:webmaps`, or the one made from an older
  `regolith:viewer`) can be edited (`PATCH /api/portal/items/:id/details`: title, summary, description, tags) and
  deleted (`DELETE /api/portal/items/:id`, at once, no worker job; its layers stay) by its owner or an administrator.
  Both write the root catalog's map list. A later publish that writes the root catalog itself replaces the list.
- `GET /api/portal/activity?since=<ISO time>`: the activity log from a time.
- Every resource carries a `regolith:deployment` tag: the stack's unique id (the last part of its ARN), the same
  through updates, so one account can tell several Regolith sites apart. Organization > Deployment shows it with the
  Regolith version the site runs (the receipt's new `deployment` field; the API gets `REGOLITH_VERSION`).
- `GET /api/portal/items/owners`: every owner the caller may see, so cards name an item's owner by the member's name.
- regolith-ui v0.44.0: Organization > Status lets an administrator Accept a kind of catalog check finding that can't
  truthfully be fixed (kept in the organization settings, out of the counts, with Undo).
- Item pages: administrators can hand a dataset or web map to another member (Change owner, `GET`/`PUT
/api/portal/items/:id/owner`; reading the owner works signed out for items the visitor may see), and a dataset's owner
  or an administrator can upload a new thumbnail from Edit details (`PUT /api/portal/items/:id/thumbnail`: PNG, JPEG,
  WebP or GIF up to 1 MB, checked against its first bytes, saved as `thumbnails/<time>.<ext>` beside the collection and
  listed as its only thumbnail asset). The API may write only into a dataset's `thumbnails/` folder for this.
- Update guard: `pnpm check` fails if a change would make CloudFormation replace (and so delete) the catalog bucket, the
  user pool, the portal table or the cookie signing key during a stack update, or would remove a parameter, change its
  type, drop its default, narrow its allowed values or add one without a default. Any other change to those resources or
  to the parameters is accepted on purpose into `infra/test/update-baseline.json` (`infra/test/update-safety.test.ts`).

### Changed

- regolith-ui v0.46.2: a tall layer row can be dragged to the very top or bottom of the Layers list (v0.46.1), and a
  custom role that may manage members can no longer give anyone, its holder included, a role with more privileges than
  its own, such as Administrator (the portal engine runs in the API, so the server refuses it too).
- regolith-ui v0.46.0: long lists page, Activity opens on the last 30 days, a short last page of cards keeps a full
  page's size, catalog maps count in My content, accepted findings are hidden until Check now, copy buttons show
  success without adding text, and layer dragging is smoother.
- regolith-ui v0.45.0: cards in a grid all the same size, owners named by their member name, My content's sharing as
  one icon, and the Data tab reads tables joined to boundaries.
- regolith-ui v0.43.0: one More actions menu on item pages, owner and thumbnail editing, web map pages filled in like
  dataset pages, an animated thumbnail that keeps its place, and "Browse catalog" on Home.
- regolith-ui v0.42.1: plain titles on Status for the remaining kinds of catalog check findings.
- regolith-ui v0.42.0: Organization > Status groups the catalog check's findings, one row per kind of problem.
- regolith-ui v0.41.0: Sign out beside Edit profile on Account, and Organization > Status usage styled again.
- Organization > Deployment: Delete site looks like Account's Delete account: a "Delete site" heading over a red-edged
  card, what it does at the left and the button at the right.

- regolith-ui v0.40.0 (viewer and API): Account is a plain settings page (Profile, Sign-in, Delete account cards), Home
  has its full-height band back with a richer Recently updated panel, and Organization > Status shows why a failed first
  check failed (v0.39.0).

- regolith-ui v0.38.0 (viewer and API): Home on wide screens shows the three most recently updated items as full cards,
  cards in a row match in size, item pages end with their side cards, a new Account layout, and the only administrator's
  role is fixed in Members.
- Organization > Deployment: the stack on a card of its own (name, status, resources, region, installed, last updated,
  AWS console and Download), the resources under it, and Delete site in its own card at the foot.

### Fixed

- Removing a member (Organization > Members) also deletes their user in the stack's Cognito pool, as deleting your own
  account already did, so a removed person's email and password don't stay behind. An invitation nobody took up is
  deleted by its email. With another sign-in provider, its accounts are left alone.
- Catalog checks reported "range requests unsupported": CloudFront answers a ranged GET from its cache with 206 but no
  `Accept-Ranges` header. The catalog's response headers now carry `Accept-Ranges: bytes` (unless S3's own arrives), and
  the deploy smoke test asks for a byte range and expects both.
- Add Data gives every file a description as well as a title, saved styles get one too, and a dataset's README says
  where the data comes from when a source was named, so Portolan's check stops warning about them.
- The browser tab no longer flashes Regolith's default name and icon on a refresh: `brand-early.js` puts the site's
  name and icon from the last visit on the tab before the app loads (CSP-safe: a file of the site, no inline script).
  It now runs after each page's own title, so the app can still put that title back when a site has no name of its own.
- Delete site left three empty log groups (`catalog-emptier`, `key-maker`, `website-upload`) behind: the clean-up
  functions were still logging after CloudFormation removed their groups, and Lambda made the groups again. Every function
  may now only write to its own log group, not create one.

### Fixed

- Delete site with "Also delete the catalog" stopped part-way (`DELETE_FAILED`): it removed the catalog bucket before the
  stack delete, and the website uploads then failed to clear their files from it. Delete site now tags the bucket, and the
  stack's catalog emptier (now always in the stack, and told the CatalogOnDelete choice) removes it after the uploads and the
  bucket policy are gone.
- Delete site couldn't remove the cookie key group and its public key: CloudFront matches those actions only on `*`, and
  the site remover role named an ARN pattern. They now have their own statement.

### Added

- Dataset history and lifecycle, on regolith-ui v0.37.0: Restore an earlier version (a `restore` job copies back the
  bucket's object versions and logs a new version), Upload new version (`add.html?update=<id>`, a `replace` publish),
  Delete (a `delete` job), and named styles saved into the catalog as Portolan style assets. docs/add-data.md.
- Organization: Roles (custom roles), Access (starting role, default sharing and licence), Status (counts, catalog size,
  and a `portolan check` of the published catalog as a `check` job) and Activity. The organization's name, link and
  contact from Organization > Site become new datasets' host provider. Joining by email domain stays off: the stack's
  Cognito pool takes no sign-ups.
- The ingest task may list and read the catalog bucket's object versions (Restore); the API and the task share
  `health/*` in the work bucket. No new resources.

- Delete site (Organization > Deployment): an administrator types the stack's name, chooses whether the catalog and
  its data go too, and the stack deletes itself through CloudFormation as a new site remover role (inline permissions
  limited to this stack's resources). That role is kept, since a role can't delete itself; the docs say how to remove it.
  The page also links the stack in the CloudFormation console, to watch the delete or finish it by hand.

- `WebAclArn`: attach a web ACL to the distribution, such as the one a CloudFront flat-rate plan makes in the console, so a
  stack update keeps it attached instead of trying to remove it. docs/traffic.md has the plan upgrade steps.
- Your own domain: `DomainName` and `CertificateArn` (an ACM certificate in us-east-1) serve the site at your address. Sign-in
  and uploads accept both it and the CloudFront address, the outputs use it, and the `DistributionDomain` output is where
  its DNS record points. See docs/custom-domain.md.
- `ApiRequestsPerSecond` (default 50): a rate ceiling on the API for everyone together. Past it, API Gateway answers 429 at
  no charge, so a flood can't run up the function, table or bill.
- docs/traffic.md: where each request goes, what a flood costs, and the paid protections an owner can add.
- regolith-ui v0.34.0 (viewer and API): thumbnails drawn from data are kept in the browser between visits, so a reload no
  longer redraws every card. Restricted datasets' thumbnails are never kept.
- regolith-ui v0.35.0 (viewer and API): dataset cards show each collection's `regolith:summary`, and an item's "Covers" row
  reads a short span to the day ("Dec 8 – 15, 2026").

### Changed

- The new Regolith logo: three tilted bands, blue over ink over teal. It is the viewer's favicon (with a `favicon.ico`
  fallback), the mark above the sign-in form, and the README's header. A site's own favicon from Organization > Site still
  replaces it. The files are in docs/brand/.
- Viewer on regolith-ui v0.36.0: the site bar's tab says Catalog; the user menu starts with Account; item pages drop the
  parent catalog's name; the item details editor's Cancel and Save show properly when opened from an item page.
- Organization > Install receipt is now Organization > Deployment.

- README's Status describes the stack as it is today.
- Signed-out API reads (the home page's featured datasets, public web maps, "sign in first") are shared by CloudFront for a
  minute, so a busy home page costs one function call per edge per minute instead of one per view.
- Browsers keep the viewer's hashed scripts and styles for a year and recheck its pages on every visit (CloudFront answers
  those itself), instead of rechecking everything every five minutes. A deploy now shows at once.
- Data files and thumbnails tell browsers to keep them an hour unless uploaded with their own Cache-Control, instead of
  leaving the lifetime to each browser's guess.

### Security

- A dataset published with Add Data now belongs to the person who published it (a public portal item), so its owner can
  edit its details, change its thumbnail and delete it, as the item page promised; before, nobody owned it and only
  administrators could. Adding to or replacing a dataset (`POST /api/jobs` with `append` or `replace`) now needs the same
  right as editing it (its owner or an administrator); before, any publisher could overwrite anyone's dataset.
  Datasets published before this have no owner until an administrator uses Change owner.
- The API checks that a sign-in token's key is published for the token's algorithm (an RSA key only for RS*, an EC key only
  for ES*, and never a key marked for another algorithm or for encryption), and re-reads the provider's keys for an unknown key
  id at most once every five minutes, so made-up key ids can't make every request call the provider.
- Add Data no longer writes the uploader's email into the catalog's publisher contact: the catalog is public files. Name and
  picture stay.
- The ingest task checks the address a download actually connected to, not only the one the name resolved to first, so a name
  that changes its answer between the two (DNS rebinding) can't reach the task's network or its credentials endpoint.
- A malformed `%` escape in an API path answers 400 instead of 500.

### Added

- regolith-ui v0.28.0: Organization > Members has Invite from CSV. Administrators download a template, choose a CSV file,
  review every row (bad emails, unknown roles, duplicates, people already in) before anything is sent, and download the rows
  that weren't invited to fix and try again.

- Account > Edit profile (regolith-ui v0.27.0): `PATCH /api/portal/me` changes the caller's own name and picture (an https
  address, or none for initials). Nothing else about them, such as their role, can change this way.

- Item details editing (regolith-ui v0.26.0): a dataset's owner or an administrator changes its title, summary,
  description, terms of use, acknowledgements, tags and licence. `PATCH /api/portal/items/:id/details` checks the portal's
  rules, rewrites the dataset's `collection.json` (and its link title in the parent catalog), and clears CloudFront's
  copies. The API Lambda may read and write only the catalog's `.json` documents and create invalidations. Descriptions
  are Markdown, shown without ever turning HTML into markup.

- **Invite many members at once.** `POST /api/portal/users/bulk` takes up to 100 invitations and answers each on its own
  (invited, already a member, bad email or role). With Cognito, every invitation gets its sign-in, four at a time; one whose
  email can't be sent is taken back out and reported, and once Cognito's daily email limit is reached the rest are reported as
  not sent instead of being tried.
- regolith-ui v0.24.0: administrators brand the site on Organization > Site (name in the bar and browser tab, logo, tab
  icon, accent colour), and Organization > Home page shows a live preview. Stored with the Home page on `/featured`, whose
  `PUT` now accepts up to 192 KB so a small logo and tab icon fit inline.

- Organization has an Install receipt tab for administrators: the same receipt as `receipt.html`, beside Members and Home
  page (regolith-ui v0.23.0).
- A fresh install opens with its own words: Home and Datasets say "Start exploring." and "Search public maps and data,
  view them in seconds, and download them for your own use." until an administrator designs the home page, and a
  catalog created without a `SiteTitle` is named "Regolith".

- **Delete account.** Settings has a Delete account button (`DELETE /api/me`): it refuses while the member is the last
  administrator or still owns items or groups, and otherwise removes them, their group memberships and, with Cognito sign-in,
  their user in the pool. The API role gained `cognito-idp:AdminDeleteUser` on the stack's own pool.
- Members' last sign-in is recorded from each token's `auth_time`, so Settings and Members show it instead of "Never".

- **Install receipt.** Every resource the stack creates is described in one inventory (`infra/lambda/api/inventory.mjs`):
  what it is, why it is there, what it costs idle and in use, and what happens to it when the stack is deleted. It drives
  [docs/resources.md](docs/resources.md) (generated, `pnpm docs:resources`), a `regolith:component` tag on every taggable resource
  (with `regolith:stack` and `regolith:version`; activate it as a cost allocation tag to see what each part costs), and the
  receipt: administrators open `/receipt.html` (output `ReceiptUrl`) to see every resource of the live stack with its name and
  status, `pnpm stack:receipt` prints it, and each Deploy run writes it (without names or ARNs) to its summary. A test fails when
  the template holds anything the inventory doesn't describe. (The stack and version tags go on resources only: as stack tags,
  the stack name reference made CloudFormation refuse the change set.)

- Python is linted and formatted with ruff (`ruff.toml`, `pnpm lint:python`, part of `pnpm lint` and CI). `pnpm check` names the
  `pip install` line when `cfn-lint` or `ruff` is missing, instead of the shell's "not found". The CDK CLI no longer phones home
  for notices or telemetry during synth.

- Deploys from GitHub Actions ([docs/ci.md](docs/ci.md)): every green `main` goes to a staging stack (`RegolithStaging`, with the
  sample catalog), is smoke-tested (pages, assets, security headers, sign-in redirect, API, catalog, and a browser load with no
  script errors or CSP blocks), then goes to the live stack and is smoke-tested again. The deploy role
  (`infra/bootstrap/github-deploy.yaml`) uses GitHub's OIDC token and trusts only this repository's `main`; no AWS keys are stored.
  `-c stackName=<name>` deploys a separate copy of the stack.
- Releases tag themselves: a merged `version` bump is tagged `vX.Y.Z` with a GitHub release and its worker image, and `pnpm check`
  refuses a version without a CHANGELOG section.

- Members, roles, groups and featured content: regolith-ui's portal API at `/api/portal/*`, running the library's own rules
  (`createPortalEngine`, `claimMembership`) on state kept in one on-demand DynamoDB item. The sign-in provider only proves identity;
  `AdminEmail` becomes the first administrator, others are invited (Cognito sends their sign-in). Add Data needs a role that may add content.
  Restricting a dataset is refused until its files can move behind signed cookies ([docs/sharing.md](docs/sharing.md)).
- Restricted datasets groundwork: a cookie signing key made in the stack (private half in SSM), and `/restricted/*` served only with a CloudFront
  signed cookie for that dataset.

- Add Data ([docs/add-data.md](docs/add-data.md)): a four-step wizard at `/add.html`. Sources: file upload (zips
  too), file URL, REST feature services, WFS, Carto, external link. A Fargate task runs Portolan CLI 0.10 to inspect, describe (licence, providers, uploader as
  publisher, `created`/`updated`) and publish, including new time steps of existing datasets. Sign-in is plain OIDC: Cognito in the stack
  by default (`SignIn`), or any provider (`OidcIssuer`, `OidcClientId`). `AdminEmail` (the first admin) is the one required
  parameter. The worker image is prebuilt by GitHub Actions to `ghcr.io/earthal-labs/regolith-ingest`, so deploying needs no Docker.
- Milestone 1: a CDK stack with a private S3 catalog bucket, CloudFront with Origin Access Control, CORS and range reads for `/catalog/*`, and the
  regolith-ui viewer (map and portal) with a getting-started screen for empty stacks.
- `CatalogOnDelete` parameter: the catalog bucket is kept on stack delete by default, or emptied and removed with `Delete`.
- One-click release packaging (`pnpm release:package`) for a quick-create template that needs no CDK bootstrap.
- `WriterPrincipal` parameter: an optional writer role scoped to `catalog/` and cache invalidation, for pipelines outside the stack.
- Separate cache lifetimes: catalog JSON and Portolan's `items.parquet` indexes 60 seconds, data files 1 day, both honouring `Cache-Control`.
- `samples/daily-temperature/`: a small dated Portolan catalog (three daily COGs) with a generator script, tests and
  [docs/sample-catalog.md](docs/sample-catalog.md).
- Shared conventions with regolith-ui: Prettier, ESLint, `.editorconfig`, and one `pnpm check` entry point that CI runs.

### Fixed

- Saved item details no longer look reverted after a reload. Catalog JSON (and the items.parquet mirrors) now carry
  `Cache-Control: no-cache`, through a response headers policy of their own, so browsers recheck them with CloudFront
  instead of reusing a copy for hours; data files keep their longer caching. The viewer is on regolith-ui v0.32.0, which also
  revalidates the catalog itself.
- Phones no longer turn email addresses and numbers on the portal pages into links (`format-detection`).

- Editing or sharing a dataset whose id holds a slash (a collection in a sub-folder, such as the weather layers) answered
  "doesn't exist": the item routes now take the whole id, whether the slash arrives encoded or not.
- The home page's title, tagline and featured datasets showed only to signed-in people: signed out, the API refused
  `GET /api/portal/featured`, so visitors saw the catalog's own title. It now answers everyone (public items only), and the
  smoke test checks it.
- Sign out works with Cognito again (regolith-ui v0.19.0): the pool's logout page needs `logout_uri`, which the viewer now
  sends.
- Signing in from the portal or the map showed the sign-in provider's error page: only `/add.html` was a registered return address. Cognito now
  lists every page with the site bar (`/`, `/index.html`, `/portal.html`, `/add.html`), and the smoke test checks each one.

### Changed

- Viewer on regolith-ui v0.33.0: every form ends with Cancel and Save (spinner, then Saved or Couldn't save); item details
  and Organization > Site are in sections, one open at a time; item pages say "View"; featured content is groups only;
  less help text; phones no longer zoom into a field on focus.
- The install receipt is simpler: stack facts and a Download button, then one closed section per part of the stack.
- Viewer on regolith-ui v0.32.0: Organization > Site is one short form with one Save; the user menu shows the person's
  name with the same avatar as everywhere else, and Sign out lives on the Account page; Account has Sign out and Delete account
  under Edit profile; Members puts the role filter first; on phones, Sort by moves into Filters and item pages' bands run the
  full width; My content uses the Datasets cards; Home leads with the catalog's maps when nothing is featured.
- Viewer on regolith-ui v0.31.0: phones get a one-row site bar and a Home band sized to its words; Home drops its number
  tiles; item pages gain a Terms tab; one Invite members button with a one/many switch; Organization > Site holds the
  Home page, with a preview that matches the real page; a cleaner Account page.
- Viewer on regolith-ui v0.30.0: owners and admins get an Edit button on dataset and saved web map pages (title,
  summary, Markdown description, terms of use, acknowledgements, tags, licence).
- Viewer on regolith-ui v0.29.0 (includes v0.25.0 round 6 polish): Datasets keeps only Add data and its cards fill large
  windows; a rebuilt Account page; every item page (datasets and web maps) has the same Overview sections (summary,
  description, terms of use, acknowledgements), the same Details rows and tags; one loading placeholder style.
- The Cognito sign-in page is the newer managed sign-in page in the site's colours, with its mark above the form (pool on
  the Essentials plan, which is free up to AWS's monthly active user allowance). New resource: the sign-in page style.
- Viewer on regolith-ui v0.23.0: Datasets drops its headline numbers and leads with New map and Add data; item pages keep
  a set height for their description with View more; a dataset opened on the map gets the web map's bar and its time
  slider; Organization uses section tabs; Account is redesigned; signing out from the menu asks first.
- Viewer on regolith-ui v0.22.0: the site bar has one tab (Datasets) and the site's name leads Home; the map viewer's
  bar has no tabs; Datasets shows six datasets a page with a New map button beside Add data; Organization is laid out
  like Groups; Settings is now Account; the Add Data and receipt pages lose their back arrows.
- regolith-ui v0.20.0 (from v0.16.0): Datasets shows Home's title, text and numbers, item pages open on the dark band with
  fact tiles, map tools grouped with Download and Save at the bottom of the bar and the map's title centred, My content
  laid out like Groups, a new Settings page whose Sign out and Delete account ask first; and from v0.19.0: one hero for Home and Datasets, Save in the map viewer's tool bar, matching My content,
  Groups and Settings pages, one empty-state style in map widgets, animated thumbnails where a catalog has them, and from
  v0.18.1: no layout jumps while the catalog loads, Home with more character, member and content
  cards on phones, empty states in map widgets, 24 px tap targets; on phones the data viewer's table no longer spills over the
  panel below, long cells stay on one line, and the header's Save and Export buttons shrink to icons on narrow screens.
- Clearer names: log groups are `/regolith/<stack>/<part>` (the old generated groups and their 30 days of logs are replaced on the
  next deploy), the ingest task family is `<stack>-ingest`, the HTTP API is `<stack>-api`, and the VPC is named after the stack.
  IAM roles and Lambda functions that CDK left without a description have one.
- The template no longer has CDK's `AWS::CDK::Metadata` resource, which reports the CDK version to AWS.
- The deploy role (`infra/bootstrap/github-deploy.yaml`) may also list the stacks' resources, for the receipt in the run summary.
  Update the `RegolithGitHubDeploy` stack to apply it; until then that step only warns.
- One site bar on every page (regolith-ui 0.16.0): Home, Datasets and Map tabs, with My content, Groups, Organization and Settings in
  the user menu. The portal opens on its Home page and the catalog moves to `#datasets`. The Add Data page uses the same bar (with a
  way back to the datasets) instead of its own, and the Add data tab is gone: members who may add content get an Add data button on
  Datasets. Like the map and portal, the Add Data page falls back to the root catalog's title when the stack sets no SiteTitle.

- The viewer and portal pages have a favicon, so browsers no longer request a missing `/favicon.ico` (a 403 in the console).

- The catalog bucket is versioned: replaced and deleted objects are kept for 30 days, then expire. Incomplete uploads are cleaned up after 7 days.
- The viewer sends a Content-Security-Policy (its own scripts only, WebAssembly and blob workers for COG decoding, data over HTTPS), and files served
  from `catalog/` get a sandboxing policy so an uploaded HTML or SVG file can't run script on the viewer's origin.
- CDK's viewer upload function is denied writes outside `viewer/` and invalidations on other distributions.
- The viewer uses regolith-ui 0.11.0: a redesigned catalog with a shared top bar on the portal and map, layer symbology (publisher and dates on cards, restricted items hidden), animated raster and wind layers, a layers panel with a stable order (`regolith:animate`, `regolith:zoom`), viewer settings from the root catalog (`regolith:viewer`), mobile layout, time slider and thumbnail fixes.
- `pnpm test` finds a working Python 3 on Windows instead of calling `python3`, which is often the Microsoft Store alias there.
- `pnpm stack:*` scripts work with SSO and other AWS CLI profiles: they pass the profile's temporary credentials to CDK. New `pnpm stack:bootstrap`.
- `pnpm release:package` runs CDK without `npx`, so it works on Windows, and its upload steps use a pinned `cdk-assets` instead of `@latest`.
- `scripts/cdk.mjs` refuses profile names a shell would interpret. CI pins `cfn-lint` and cancels superseded runs. The viewer build no longer
  typechecks twice in `pnpm check`.
