# Heavy traffic, floods and misuse

A Regolith site is static files behind CloudFront plus a small API. This page says what each request costs, what the stack
does to keep repeat and hostile traffic cheap, and what you can add.

## Where a request goes

| Request                                               | Served by                                    | Reaches your account's services                                          |
| ----------------------------------------------------- | -------------------------------------------- | ------------------------------------------------------------------------ |
| Pages, scripts, styles (`/`, `/assets/*`)             | CloudFront cache                             | S3 only on a cache miss (about once an hour per edge, or after a deploy) |
| Catalog JSON (`/catalog/*.json`, `items.parquet`)     | CloudFront cache, 60 s                       | S3 once a minute per edge at most                                        |
| Data files and thumbnails (`/catalog/*`)              | CloudFront cache, 1 day                      | S3 once a day per edge, per file                                         |
| Restricted data (`/restricted/*`)                     | CloudFront, after checking the signed cookie | As above; requests without a valid cookie stop at the edge (403)         |
| Signed-out API reads (featured datasets, public maps) | CloudFront cache, 60 s                       | The API function once a minute per edge                                  |
| Signed-in API calls, every POST/PUT/DELETE            | API Gateway, then the API function           | Every time, up to `ApiRequestsPerSecond`                                 |

CloudFront also ignores query strings for everything but the API, so `?anything` can't be used to skip the cache.

## What the stack does

- **Browsers reuse what they have.** Hashed scripts and styles are kept a year (`immutable`); pages and `config.json` are
  rechecked on each visit and answered "not modified" by CloudFront. Data files and thumbnails carry `max-age=3600` unless
  they were uploaded with their own `Cache-Control`. Catalog JSON is rechecked each time, so edits show at once.
- **Thumbnails are drawn once per browser, not per visit.** A dataset without a thumbnail asset gets one drawn from its data
  by regolith-ui. Since v0.34.0 the result is kept in the browser (local storage) and redrawn only when the collection changes
  or after six hours. A dataset published with its own thumbnail image (an asset with the
  `thumbnail` role) costs visitors nothing to draw at all.
- **Signed-out API reads are shared.** The API answers a GET without a token with `s-maxage=60`, so CloudFront answers
  everyone else for that minute. Anything sent with a token stays `no-store` (the cache key holds the `Authorization` header).
- **The API has a ceiling.** `ApiRequestsPerSecond` (default 50, steady rate and burst) is the most the API takes from
  everyone together. Past it, API Gateway answers 429 itself, which costs nothing, and the function, table and bill stay
  flat. Raise it in the stack's parameters if a large organization signs in at once.
- **CloudFront's free plan and a firewall**, by default in us-east-1 (`CloudFrontPlan=Free`). The stack puts the distribution
  on CloudFront's free flat-rate plan, so the bill has no overage charges, and attaches a web ACL that blocks addresses on
  AWS's known-bad list, any IP over `RequestsPerIpPer5Min` (default 20,000 per 5 minutes), and any IP over 2,000 API
  requests per 5 minutes. Blocked requests don't count toward the plan's allowance. The free plan's allowance is small for a
  busy map site (each map view makes many tile requests); going over adds no charge, but if it lasts for months AWS may slow
  delivery until you upgrade. To upgrade, choose Pro or Business for the distribution in the CloudFront console: nothing in
  the stack changes. Choose `CloudFrontPlan=None` for pay-as-you-go, or when an install fails because the account can't use
  flat-rate plans (new AWS accounts still on AWS's own free plan can't). Setting it back to None cancels the plan (a paid one
  at the end of its billing period).
- **Shield Standard** (AWS's network and transport layer DDoS protection) is on for every CloudFront distribution at no
  charge.

## What a flood costs

With the defaults, the worst case is bounded by two things:

- **Requests that hit the cache** cost CloudFront's per-request and per-GB prices. A flood of downloads of a large file is the
  one cost the stack can't cap by itself: data transfer out is billed per GB.
- **Requests that reach the API** are capped at `ApiRequestsPerSecond`, about 130 million a month at 50 per second if
  someone kept it busy day and night. Requests over the cap are refused free.

The free plan (above) caps the first as well. Stacks outside us-east-1, or with `CloudFrontPlan=None`, can use the options
below.

## Options you can add

1. **A CloudFront flat-rate plan in the console** (stacks outside us-east-1, or `CloudFrontPlan=None`). Plans have a fixed monthly price with no overage charges, and include AWS
   WAF, DDoS protection and per-IP rate limiting. Blocked requests don't count toward the allowance. The free plan's request
   allowance is small for a map site, because each map view makes many tile and range requests; the next plan up has ten
   times as many. Check AWS's current pricing page for prices and allowances. AWS Free Tier accounts can't use them. To
   switch:
   1. In the CloudFront console, open the distribution (the `DistributionId` output) and choose a pricing plan. The console
      creates a web ACL and attaches it; it can't be detached while the plan is on.
   2. Copy the web ACL's ARN (AWS WAF console, global (CloudFront) web ACLs, or the distribution's _Security_ tab).
   3. Update the stack with `WebAclArn` set to it. The template then names the web ACL, so later Regolith updates keep it
      attached instead of trying to remove it.

   To leave the plan, switch the distribution back to pay-as-you-go in the console, then clear `WebAclArn` on the next
   update. Plans can also be managed with the CLI and CloudFormation (`AWS::PricingPlanManager::Subscription`); a paid plan
   made that way waits until it is approved separately.

2. **AWS WAF, billed as you go** (costs money, so the stack doesn't make it). A web ACL with a rate-based rule (for example, 2,000 requests per 5 minutes per IP) and AWS's
   managed IP reputation list. Billed per web ACL, per rule and per million requests. Web ACLs for CloudFront live in
   us-east-1, so a stack in another region can't make one; create it there and set `WebAclArn` to attach it.
3. **A budget alert.** AWS Budgets can email you when the month's forecast passes an amount. Activate the `regolith:stack`
   cost allocation tag in Billing to budget one stack rather than the whole account.

## Questions people ask

- **Would a client-side query cache help?** Not for this. Libraries of that kind keep answers in memory for one page's life;
  a reload starts again. regolith-ui already shares each catalog, collection and item request within a page, and what
  survives a reload is the HTTP cache above.
- **Would gRPC help?** No. Browsers can't speak it directly, and it uses POST, which CDNs don't cache. Plain GETs of static
  files are the most cacheable thing on the web, which is why Portolan catalogs are made of them.
- **Can members-only data stop strangers downloading it?** Yes: share a dataset with groups or the organization instead of
  everyone, and CloudFront refuses its files without a signed cookie ([sharing.md](sharing.md)).
