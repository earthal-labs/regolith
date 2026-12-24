# Deploy

These are the steps to put a Regolith stack in an AWS account from your own computer. They work from Windows, macOS
and Linux, with access keys or an SSO profile. If a step doesn't match what you see,
[open an issue](https://github.com/earthal-labs/regolith/issues).

Time: about 15 minutes the first time, most of it waiting for CloudFront.

Rather not run it yourself? Earthal Labs offers [hosted and managed plans](https://www.earthallabs.com/pricing#regolith).

## 1. What you need

| Tool                       | Check                         | Install                                                                         |
| -------------------------- | ----------------------------- | ------------------------------------------------------------------------------- |
| Node.js 22                 | `node -v`                     | <https://nodejs.org>                                                            |
| pnpm 10                    | `pnpm -v`                     | `npm install -g pnpm@10`                                                        |
| AWS CLI v2, signed in      | `aws sts get-caller-identity` | <https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html> |
| Git                        | `git --version`               | <https://git-scm.com>                                                           |
| Python 3 (for `pnpm test`) | `python --version`            | <https://www.python.org/downloads/> or `uv python install`                      |
| Portolan CLI (to add data) | `portolan --version`          | `uv tool install portolan-cli` or `pip install portolan-cli`                    |

The viewer installs regolith-ui (public) from GitHub at a pinned release tag until it is on npm, so `pnpm
install` needs Git and network access to github.com, and no sign-in.

The AWS identity needs rights to create S3, CloudFront, Lambda, IAM roles and CloudWatch log groups. An
administrator profile is simplest for testing. If you use a named profile, set `AWS_PROFILE=<name>` or add
`--profile <name>` to the `pnpm stack:*` commands below. SSO (IAM Identity Center) profiles work: run
`aws sso login --profile <name>` first. The `stack:*` scripts ask the AWS CLI for the profile's temporary
credentials and region and hand them to CDK, because CDK on its own can fail on SSO profiles with "Unable to
resolve AWS account to use".

`pnpm test` finds Python 3 as `python3`, `python`, `py -3` or through uv, in that order, and skips the Windows
Store alias that answers to `python3` without being Python. Set `PYTHON` to choose one, for example
`PYTHON="uv run python"`.

## 2. Choose a region

Any region works; CloudFront is global. `us-east-1` is a good first choice. Set it for
the session:

```bash
export AWS_REGION=us-east-1          # bash, Git Bash, macOS, Linux
$env:AWS_REGION = "us-east-1"        # PowerShell
```

Without it, the region set on your profile is used.

## 3. Install and check

```bash
git clone https://github.com/earthal-labs/regolith.git
cd regolith
pnpm install
pnpm test
```

`pnpm install` builds regolith-ui from its tag, which takes a minute the first time.

## 4. Bootstrap CDK (once per account and region)

```bash
pnpm stack:bootstrap
```

This creates a `CDKToolkit` stack with a small bucket CDK uses to upload the viewer and Lambda code. It's only
needed for `cdk deploy`. The one-click template doesn't use it.

## 5. Deploy

```bash
pnpm stack:diff     # optional: what it will create
pnpm stack:deploy
```

It builds the viewer, synthesizes the template and asks you to approve the IAM changes (answer `y`). The first
deploy takes 5 to 10 minutes, mostly CloudFront.

`AdminEmail` is required the first time (later deploys reuse it); the rest are optional:

```bash
pnpm stack:deploy --parameters AdminEmail=you@example.com --parameters SiteTitle="Example maps" --parameters CatalogOnDelete=Delete
```

The Add Data worker runs a prebuilt image (`ghcr.io/earthal-labs/regolith-ingest:main`, published by GitHub Actions), so you don't
need Docker.

| Parameter                                  | Default          | Meaning                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SiteTitle`                                | blank            | Header title. Blank uses the catalog's title.                                                                                                                                                                                                                                                                       |
| `CatalogOnDelete`                          | `Retain`         | `Retain` keeps the catalog bucket when the stack is deleted. `Delete` empties and removes it. For a throwaway test stack, `Delete` saves a manual clean-up.                                                                                                                                                         |
| `PriceClass`                               | `PriceClass_100` | CloudFront edge locations. 100 covers North America and Europe and is the cheapest.                                                                                                                                                                                                                                 |
| `WriterPrincipal`                          | blank            | An account ID or role ARN allowed to publish to `catalog/` and invalidate the cache, e.g. a scheduled pipeline. See [publishing.md](publishing.md).                                                                                                                                                                 |
| `SignIn`                                   | `Cognito`        | How people sign in. `Cognito` makes a user pool in the stack, `OIDC` uses your own provider, `None` turns sign-in off (no members, sharing or Add Data). See [sharing.md](sharing.md).                                                                                                                              |
| `AdminEmail`                               | **required**     | The first admin. With Cognito it is emailed a temporary password; with your own provider, this verified email is an admin.                                                                                                                                                                                          |
| `SignInMfa`                                | `Off`            | Cognito only. `Required` makes everyone sign in with a code from an authenticator app as well as their password. With your own provider, set this in the provider.                                                                                                                                                  |
| `OidcIssuer`, `OidcClientId`, `OidcScopes` | blank            | OIDC only: your provider's issuer URL and a public client (code + PKCE) with redirect URLs `<ViewerUrl>/`, `/index.html`, `/portal.html`, `/add.html` and `/receipt.html`.                                                                                                                                          |
| `DomainName`, `CertificateArn`             | blank            | Optional: your own address and its us-east-1 ACM certificate. See [custom-domain.md](custom-domain.md).                                                                                                                                                                                                             |
| `ApiRequestsPerSecond`                     | `50`             | The API's rate ceiling for everyone together; past it, a free 429. See [traffic.md](traffic.md).                                                                                                                                                                                                                    |
| `WebAclArn`                                | blank            | Optional: a web ACL attached to the distribution (a CloudFront pricing plan makes one), so updates keep it. See [traffic.md](traffic.md).                                                                                                                                                                           |
| `SignInEmailFrom`                          | blank            | Cognito only: send sign-in and invitation emails from your own address through Amazon SES (e.g. `maps@example.org`), instead of AWS's shared sender (50 a day).                                                                                                                                                     |
| `SignInEmailIdentity`                      | blank            | The SES verified identity (domain or address) for `SignInEmailFrom`. Blank uses the address itself. Verify it in SES in the stack's region, out of the sandbox.                                                                                                                                                     |
| `MonthlyBudget`                            | `0`              | Optional: a monthly cost budget in USD. `AdminEmail` is told at 80% spent and when the forecast passes 100%. `0` makes none. Budgets cost nothing.                                                                                                                                                                  |
| `ActivityRetentionDays`                    | `0`              | Days the activity archive keeps each entry (names included). `0` keeps them until the stack is deleted.                                                                                                                                                                                                             |
| `OwnCatalogBucket`                         | blank            | Install only: an existing **empty** bucket in the stack's region to hold the catalog instead of one the stack makes. The stack turns on versioning, encryption, no public access and CORS, and replaces its bucket policy. It can't be changed later; the stack never deletes it (`CatalogOnDelete` doesn't apply). |

When it finishes it prints the outputs:

| Output               | What it is                                                                                  |
| -------------------- | ------------------------------------------------------------------------------------------- |
| `ViewerUrl`          | The map. Open it: a new stack shows "Your stack is running. It doesn't have a catalog yet." |
| `PortalUrl`          | The dataset portal (gallery and item pages).                                                |
| `DistributionDomain` | Where your own domain's CNAME (or alias) record points.                                     |
| `AddDataUrl`         | The Add Data wizard (unless `SignIn=None`).                                                 |
| `CatalogUrl`         | The root `catalog.json`, for QGIS, STAC Browser or code.                                    |
| `CatalogBucketName`  | The private bucket.                                                                         |
| `PublishCommand`     | The exact `portolan push` command for this stack.                                           |
| `DistributionId`     | For cache invalidations.                                                                    |
| `WriterRoleArn`      | Only with `WriterPrincipal`: the role a publisher assumes.                                  |

You can see them again later with:

```bash
aws cloudformation describe-stacks --stack-name Regolith --query "Stacks[0].Outputs" --output table
```

## 6. Add data

From the browser: open `AddDataUrl`, sign in with the `AdminEmail` account (Cognito asks you to set a password the
first time), and follow the four steps. Details in [add-data.md](add-data.md).

**No sign-in email, or its password has expired?** Cognito emails the `AdminEmail` account a temporary password when the
stack is created (from `no-reply@verificationemail.com` unless you set `SignInEmailFrom`; check spam). It lasts 7 days.
After that the sign-in page says the temporary password has expired, and "Forgot password" sends nothing until the
account has signed in once. Send a fresh one, good for another 7 days:

```bash
aws cloudformation describe-stack-resources --stack-name Regolith --query "StackResources[?ResourceType=='AWS::Cognito::UserPool'].PhysicalResourceId" --output text
aws cognito-idp admin-create-user --user-pool-id <the id above> --username <AdminEmail> --message-action RESEND --desired-delivery-mediums EMAIL
```

A member whose invitation ran out doesn't need this: remove them on Organization, Members and invite them again.

Or from a folder on your computer:

```bash
portolan init --title "Example maps" --license CC-BY-4.0
portolan add roads/roads.parquet       # GeoParquet; see Portolan's docs for other formats
portolan push s3://<CatalogBucketName>/catalog
```

To try the stack without data of your own, push the sample catalog instead: see [sample-catalog.md](sample-catalog.md).

Use the `PublishCommand` output for the last line. Portolan uses your AWS credentials (`--profile` if needed).
Then reload `ViewerUrl`.

**Caching:** CloudFront keeps catalog JSON for 60 seconds and data files (PMTiles, COG, GeoParquet) for a day, unless
the upload sets `Cache-Control`. Details in [publishing.md](publishing.md). To see a change at once:

```bash
aws cloudfront create-invalidation --distribution-id <DistributionId> --paths "/catalog/*"
```

## 7. Check it works

- [ ] `ViewerUrl` shows the "no catalog yet" page before any push, with the right push command.
- [ ] After a push, the map lists the collections and draws them (vector via PMTiles or GeoParquet, rasters via COG).
- [ ] `PortalUrl` shows the gallery; an item page opens; "Open in map" works.
- [ ] Turning a large layer on makes range requests (browser dev tools, Network: status `206`).
- [ ] The browser console shows no "Content Security Policy" errors while you browse the map and the portal and play a time series. If one
      appears, please report the blocked address in an issue.
- [ ] `CatalogUrl` opens in QGIS (Data Source Manager, STAC) or another STAC client.
- [ ] `https://<bucket>.s3.amazonaws.com/catalog/catalog.json` is refused (the bucket is private).
- [ ] With `WriterPrincipal` set to your own account ID: assume `WriterRoleArn`, `portolan push` works, and writing outside `catalog/` is refused.
- [ ] Add Data: sign in at `AddDataUrl`; someone who isn't a member is refused; upload a GeoParquet or a zipped shapefile, check it, publish it, and
      it appears in the portal within a minute with your name as publisher. Then add a raster as a new time step of an existing dataset.
- [ ] Add Data from a URL and from a REST feature service. A URL to a private address (e.g. `https://10.0.0.1/x.tif`) is refused.
- [ ] Updating: change `SiteTitle` with `pnpm stack:deploy --parameters SiteTitle=New`, reload, the title changes and the data is untouched.

## 8. Delete

```bash
pnpm stack:destroy
```

Everything the stack made is removed, including its log groups, except:

- the catalog bucket, if `CatalogOnDelete` was `Retain` (the default). Delete it by hand when you're sure:
  The bucket is versioned, so `aws s3 rb --force` isn't enough: empty it with the **Empty** button in the S3
  console (it removes old versions too), then delete it there.
- the `CDKToolkit` bootstrap stack, which other CDK apps may share.

CloudFront takes a few minutes to disable before it can be deleted, so `destroy` can take 10 minutes or more.

### From the site: Delete site

Administrators can delete the site from **Organization > Deployment > Delete site**, without AWS credentials. They
type the stack's name, and tick **Also delete the catalog and its data** to remove the catalog bucket too (every object
and old version first). The box is ticked and fixed when the stack was installed with `CatalogOnDelete=Delete`.
The bucket goes near the end of the stack delete, not before it: Delete site tags it `regolith:delete-with-site=true`,
the website uploads clear their files out of it, and then the stack's catalog emptier removes it.

CloudFormation deletes the stack as the stack's **site remover role**, which is the one thing left afterwards: a role
can't delete itself. Delete it in the IAM console (its name starts with the stack's name and holds `SiteRemoverRole`).
Its permissions reach only this stack's resources, and only CloudFormation can use it.

**AWS console** on the same page opens the stack in the CloudFormation console: to watch the delete, or to finish it
there if it ever stops part-way (`DELETE_FAILED`).

## One-click install

A **Launch stack** link that installs Regolith from the AWS console, with nothing to set up on your computer, comes
with the first tagged release. Until then, use the steps above: they make the same stack.
