# Security

How a Regolith stack protects its data and its administrators, what it leaves to you, and its known gaps. To report
a vulnerability, see [SECURITY.md](../SECURITY.md).

## Who can do what

| Who                                      | Can                                                                                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Anyone with the site's address           | Read the public catalog and its files, the map, the portal's public pages, public web maps, and the names and pictures of item owners  |
| A signed-in member                       | What their role allows (Viewer, Contributor, Publisher, Administrator; see Organization > Roles), and what is shared with their groups |
| An administrator                         | Members, roles, groups, every item, the organization's settings, the install receipt, and Delete site                                  |
| The writer principal (`WriterPrincipal`) | Write under `catalog/` and invalidate the cache, from a pipeline outside the browser ([publishing.md](publishing.md))                  |
| Your AWS account's own administrators    | Everything: the stack lives in your account                                                                                            |

Membership and roles are Regolith's own data, in the stack's DynamoDB table, not the sign-in provider's. The provider
only proves who someone is. A first sign-in becomes a member only when its **verified** email matches an invitation or
the stack's `AdminEmail`; an unverified email matches nothing. A disabled member's valid token is refused.

## Sign-in

- **Cognito (default)**: no self sign-up (administrators invite people), passwords of at least 12 characters, the
  authorization code flow with PKCE and no client secret in the browser, tokens valid for an hour and refresh tokens for
  a day. Set `SignInMfa=Required` to make everyone add an authenticator app (one-time codes) at their next sign-in; the
  hosted sign-in page walks them through it. Text and email codes are off because they need the stack to send messages
  of its own.
- **Your own provider (`SignIn=OIDC`)**: Regolith checks each token's signature against the provider's published keys,
  its issuer, expiry and audience, and accepts only RSA and ECDSA signatures from a key of the matching type. Two-step
  sign-in, password rules and lockout are the provider's settings.
- **In the browser**: tokens live in the tab's session storage, never in localStorage or a cookie, and are gone when the
  tab closes.

## The site

- **Content-Security-Policy** on the viewer's pages: scripts only from the site itself (plus WebAssembly for decoding
  imagery), no plugins, no framing by other sites, forms post only to the site. Data and map tiles may come from any
  HTTPS address, because a catalog can link to data hosted elsewhere and the basemap is a tile service.
- **Files opened straight from `catalog/`** run no script at all (a sandboxed policy), so an HTML or SVG file someone
  publishes can't act as the site.
- **Other headers**: Strict-Transport-Security (a year, subdomains included), `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: SAMEORIGIN`, `Referrer-Policy: strict-origin-when-cross-origin`, and a Permissions-Policy that turns
  off camera, microphone, payment and USB (location and full screen stay for the map's buttons).
- **Catalog text is untrusted**: the viewer shows titles, descriptions and links as text, and a link whose scheme isn't on a short list (web, mail and cloud
  storage addresses) is shown as text, so a `javascript:` link can't run.
- **HTTPS only**: CloudFront redirects HTTP; both buckets refuse requests that aren't over TLS.

## Data

- **Catalog bucket**: private (all public access blocked), encrypted at rest (S3-managed keys), versioned (a replaced
  or deleted file can be restored for 30 days), read only by CloudFront through Origin Access Control. Kept when the
  stack is deleted unless `CatalogOnDelete=Delete`. With `OwnCatalogBucket` it is your bucket, given the same settings
  at install and never deleted by the stack.
- **Work bucket** (Add Data uploads and job status): private and encrypted; uploads expire after 3 days and job records
  after 30. The browser uploads with presigned URLs for named files, at most 50 files of 5 GB each per request.
- **Portal table** (members, groups, sharing, activity): DynamoDB, encrypted at rest by AWS, written with a version
  check so two administrators can't overwrite each other. It also holds access tokens as SHA-256 hashes only.
- **Activity archive**: every activity entry, in its own DynamoDB table, kept until `ActivityRetentionDays` passes
  (by default until the stack is deleted). Organization > Activity downloads it as CSV.
- **Access tokens** (Account > Access tokens): for scripts and tools that can't sign in, sent as
  `Authorization: Bearer rgl_pat_...`. A token acts as the member who made it for 1 to 365 days, until revoked, or until
  the member leaves or is removed, when their tokens are deleted. It can't make or revoke tokens, delete the account,
  accept an invitation or join by email domain. Like any API key it skips two-step sign-in, so give it the shortest
  life that works. Made and revoked tokens are in the activity log.
- **Protected datasets** (opt-in in the share dialog) move to `restricted/`, served only with a CloudFront signed cookie
  per dataset ([sharing.md](sharing.md#protected-files)). A dataset that is only listed narrowly
  ([sharing.md](sharing.md#who-finds-a-dataset)) keeps its files public to anyone with a link. Web maps are shared all
  or nothing with their layers.

## Add Data and outside URLs

The Add Data worker fetches the URLs people give it (files, feature services, WFS). It refuses any address that
resolves to a private, loopback or link-local network, and checks the address it actually connected to, so a name that
changes its answer between the check and the download (DNS rebinding) can't reach the task's AWS credentials at
`169.254.170.2`. Command lines it logs have secrets in URLs (tokens, keys) blanked out.

## AWS permissions

Each part has its own role with only what it needs, on this stack's resources only:

- **API function**: the portal table (get and put), the work bucket, catalog JSON and thumbnails (for edits made in the
  portal), cache invalidation on this distribution, starting the ingest task, inviting and deleting users in this
  stack's user pool, and reading this stack's own description (for the receipt).
- **Ingest task**: the catalog bucket and the work bucket, and cache invalidation on this distribution.
- **Viewer deployment function** (CDK's): denied the catalog and every other distribution.
- **Delete site**: administrators can delete the stack from Organization > Deployment, after typing its name. The
  function that starts it may only delete this stack; the role CloudFormation uses for that delete can remove the kinds
  of resources the stack makes and is left behind afterwards ([deploy.md](deploy.md#from-the-site-delete-site)).

Every resource is listed with its purpose in [resources.md](resources.md), and administrators see the live list at
`/receipt.html`.

Account-wide names (CloudFront policies, Origin Access Control) include the stack's name and region, so stacks in one
account don't collide.

## Abuse and cost

The API takes at most `ApiRequestsPerSecond` requests (default 50) from everyone together and answers the rest with a
free 429. CloudFront answers repeat reads from its cache. What a flood would cost, and the paid protections you can add
(AWS WAF, a CloudFront pricing plan through `WebAclArn`), are in [traffic.md](traffic.md).

## Logs

Lambda and worker logs go to CloudWatch log groups named `/regolith/<stack>/<part>`, kept for a month and deleted with
the stack. Delete site writes who started it. CloudFront and API Gateway access logs (which hold visitors' IP addresses)
are **off**; turn them on in your account if your policies require them.

## What you are responsible for

- Your AWS account: its root user, IAM users, billing alarms and CloudTrail.
- Who you invite and what role you give them. Review Organization > Members and Activity from time to time.
- The data you publish, its licence, and who you share it with. A dataset is public until you share it more narrowly,
  and its files stay reachable by link until you also protect them ([sharing.md](sharing.md)).
- Updating: the [changelog](../CHANGELOG.md) says what each change fixes. Get the latest version and run
  `pnpm stack:deploy` again; your settings and data are kept ([deploy.md](deploy.md)).
- With your own sign-in provider: its security settings, two-step sign-in included.

## Known gaps

- Protected files: access ends when the 15-minute cookies run out, not at once; a signed file link works until it
  runs out (7 days at the most); a Portolan CLI push of a protected
  collection would publish it publicly.
- Cognito emails come from AWS's shared sender (50 a day) unless `SignInEmailFrom` names your own SES address.
- The activity archive is deleted with the stack: download it from Organization > Activity first. Entries are
  archived just after each change is saved, so a function that fails at that moment can miss one (it's logged).
