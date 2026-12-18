# Members, groups and sharing

Regolith keeps its own members, roles, groups and item sharing, and implements regolith-ui's portal API
([docs/portal-api.md](https://github.com/earthal-labs/regolith-ui/blob/main/docs/portal-api.md)). The sign-in provider
(Cognito by default, or any OpenID Connect provider) only proves who someone is, so swapping providers loses nobody's
groups. Protected data never reaches someone without access: not its files, not its name in a catalog.

Data is public unless you choose otherwise, in two steps. Sharing a dataset with fewer people changes who finds it
([Who finds a dataset](#who-finds-a-dataset)). Protecting its files as well is opt-in, per dataset
([Protected files](#protected-files)).

## Where the data lives

| What                                      | Where                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Members, roles, groups, sharing, featured | One item in an on-demand DynamoDB table, gzipped JSON, written with a version check                                |
| Public datasets                           | `catalog/` in the catalog bucket, served by CloudFront to anyone (unchanged)                                       |
| Protected datasets                        | `restricted/<path>/` in the catalog bucket, served only with signed cookies                                        |
| Cookie signing key                        | Generated in the stack; the private key in an SSM SecureString parameter, the public key in a CloudFront key group |

One DynamoDB item holds the whole portal: one read answers any request, and an idle portal costs nothing. Gzipped, it
fits tens of thousands of members; past that, writes refuse with a clear message (`infra/lambda/api/portal-store.mjs`).

## The rules run in one place

The visibility and permission rules are regolith-ui's own (`createPortalEngine` in `/core`, the same code as its
in-memory portal and its reference tests). The API Lambda loads the portal state, runs the call as the signed-in member,
and saves the result. Regolith adds only what needs AWS: who the caller is (OIDC token), first sign-in
(`claimMembership`: an invitation matched by verified email, or the stack's `AdminEmail`), and moving data when sharing
changes.

A member can delete their own account from the Account page (`DELETE /api/me`). The engine refuses while they are the last
administrator or still own items or groups; otherwise it removes them and their group memberships, and with Cognito sign-in
the API also deletes their user in the pool (`cognito-idp:AdminDeleteUser`, on this stack's pool only). Each sign-in
records the member's last sign-in time from the token's `auth_time`.

When an administrator removes a member, the same happens to their Cognito user (an invitation nobody took up is
deleted by its email). With another provider, the provider's accounts are left alone. What a removed person leaves
behind is in [privacy.md](privacy.md#removing-someone).

With Cognito, an invitation's temporary password lasts 7 days. Someone who didn't sign in by then is told it has expired:
remove them and invite them again, which sends a new one. The first administrator's is sent again from the command line
([deploy.md](deploy.md#6-add-data)).

## Who finds a dataset

A dataset's sharing decides who finds it in the catalog: everyone (public), the organization's members, or some
groups. Every `catalog.json` under `catalog/` is answered by the API (`infra/lambda/api/listing.mjs`), not straight from
the bucket, and leaves out the child links to datasets the visitor may not see. Search, Home and the catalog pages all
read those documents, so a dataset shared with a group shows up only for that group's members (and its owner and
administrators). The bucket keeps Portolan's catalog as it was published.

- **Its files stay public.** This is listing, not protection: the collection, its items and its files are still served
  to anyone with a link, and the share dialog says so. For data that must stay private, protect its files too (below).
- **Signed out, everyone shares one copy** for up to a minute at each CloudFront edge; a token is part of the cache key,
  so a member's list is never served to anyone else. A change of sharing reaches signed-out visitors within a minute.
- **It fails closed.** If a child can't be read, the answer is a 503, never a list that might include a hidden dataset.
- Only datasets added with Add Data have a sharing record. One pushed with the Portolan CLI is public and can't be shared
  more narrowly yet.

## Protected files

For data that must stay private, the share dialog offers **Protect its files too** on any level but public. Public
stays the default; protection is opt-in, per dataset.

- **The files move.** A worker job moves the dataset from `catalog/<path>/` to `restricted/<path>/`, which CloudFront
  serves only with a signed cookie for that folder. The public catalog stops linking it, the root `versions.json` drops
  its entry, and its links that pointed out of its folder become site paths (`/catalog/catalog.json`). The work
  bucket's `protected/<id>.json` records what changed, so making the dataset public again (or unticking the box) moves
  everything back. The bucket keeps earlier object versions, as it does for every change.
- **Each person gets their own catalog.** A member's catalog documents link the protected datasets they may see, where
  they used to be, and come with CloudFront signed cookies: one set per dataset, `Path=/restricted/<path>/`, valid for
  15 minutes (`Secure`, `HttpOnly`, `SameSite=Strict`). The viewer renews them every 10 minutes (`GET /api/access`)
  and clears them on sign-out (`DELETE /api/access`). A file of a dataset someone may not see gets 403 at the edge.
- **Losing access takes effect within 15 minutes**, when the cookies run out. Plain links to the files from outside
  this site (desktop tools, notebooks) stop working while they're protected.
- **Links for desktop tools**: anyone who may see the dataset can make signed links to its files on its item page
  (`POST /api/portal/items/<id>/links`, 1 or 7 days). One CloudFront signed-URL policy covers the dataset's folder; a
  link can't be taken back before it runs out, so making one goes in the activity log.
- **Edits keep working**: details, styles, thumbnail, history and delete find the dataset in `restricted/`.
- **Adding a new version is refused** while its files are protected (a publish would put a public copy back): unprotect,
  publish, protect again. A Portolan CLI push of the same collection would also publish it publicly; don't push
  protected datasets with the CLI.
- **The leak test** (`ingest/tests`) protects a dataset and asserts no key left outside `restricted/` names its id or
  title; the API tests check that visitors and non-members get neither the link nor cookies.

## Web maps: shared all or nothing

Everyone who can open a web map must be able to see all of its layers. Sharing a map wider than one of its layers (the
organization while a layer is owner-only, public while a layer is shared with the organization, a group the layer
isn't shared with) is refused with the narrower layers listed (409, `layers`). The share dialog lists them and offers
"Share the layers too", which widens each layer in the same change (if any can't be changed by that person, nothing
changes); Cancel leaves the map as it was. If a layer is narrowed later, readers who can't see it still get the map
without it.

## Cost when idle

DynamoDB on demand, SSM standard parameters and CloudFront key groups cost nothing at rest. The API Lambda runs only
when someone signs in or changes something.
