# Members, groups and sharing

Regolith keeps its own members, roles, groups and item sharing, and implements regolith-ui's portal API
([docs/portal-api.md](https://github.com/earthal-labs/regolith-ui/blob/main/docs/portal-api.md)). The sign-in provider
(Cognito by default, or any OpenID Connect provider) only proves who someone is, so swapping providers loses nobody's
groups. Restricted data never reaches someone without access: not its files, not its name in a catalog.

Status: in progress. Built: the portal API on the library's rules, its store, the cookie signing key, signed cookies per
dataset and the `/restricted/*` CloudFront behaviours that require one. Still to come: publishing and moving restricted
datasets, `/api/catalog`, the leak test, and portal screens in the viewer. Until then the API refuses to restrict a dataset.

## Where the data lives

| What                                      | Where                                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Members, roles, groups, sharing, featured | One item in an on-demand DynamoDB table, gzipped JSON, written with a version check                                |
| Public datasets                           | `catalog/` in the catalog bucket, served by CloudFront to anyone (unchanged)                                       |
| Restricted datasets                       | `restricted/<item>/` in the catalog bucket, a Portolan catalog of their own, served only with signed cookies       |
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

## Who finds a dataset

A dataset's sharing decides who finds it in the catalog: everyone (public), the organization's members, or some
groups. Every `catalog.json` under `catalog/` is answered by the API (`infra/lambda/api/listing.mjs`), not straight from
the bucket, and leaves out the child links to datasets the visitor may not see. Search, Home and the catalog pages all
read those documents, so a dataset shared with a group shows up only for that group's members (and its owner and
administrators). The bucket keeps Portolan's catalog as it was published.

- **Its files stay public.** This is listing, not protection: the collection, its items and its files are still served
  to anyone with a link, and the share dialog says so. Data that must stay private waits for restricted datasets (below).
- **Signed out, everyone shares one copy** for up to a minute at each CloudFront edge; a token is part of the cache key,
  so a member's list is never served to anyone else. A change of sharing reaches signed-out visitors within a minute.
- **It fails closed.** If a child can't be read, the answer is a 503, never a list that might include a hidden dataset.
- Only datasets added with Add Data have a sharing record. One pushed with the Portolan CLI is public and can't be shared
  more narrowly yet.

## How restricted data will stay hidden (not built yet)

- **The public catalog never mentions it.** `catalog/catalog.json`, `versions.json` and Portolan's side files list
  public datasets only. A restricted dataset is published to `restricted/<item>/` instead.
- **Each person gets their own catalog.** Signed in, the viewer asks `GET /api/catalog`, which answers the public
  catalog plus child links to the restricted datasets that person can see, nothing else.
- **Files need a cookie for that dataset.** The same call sets CloudFront signed cookies, one set per visible
  restricted dataset with `Path=/restricted/<item>/`, valid for 15 minutes and refreshed while the viewer is open. A file
  of another restricted dataset gets 403 from CloudFront. Cookies are `Secure`, `HttpOnly`, `SameSite=Strict`.
- **Changing sharing moves the data.** Public to restricted moves the collection from `catalog/` to `restricted/<item>/`
  (and takes it out of the public root); the reverse moves it back. A Fargate job does the move, like a publish, and
  invalidates the cache.
- **A leak test** publishes a public and a restricted dataset and asserts that nothing reachable without a cookie
  (catalog JSON, versions, items.parquet, the viewer's config) contains the restricted id or title.

## Cost when idle

DynamoDB on demand, SSM standard parameters and CloudFront key groups cost nothing at rest. The API Lambda runs only
when someone signs in or changes something.
