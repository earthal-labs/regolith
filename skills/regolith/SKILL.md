---
name: regolith
description: Deploy, update and publish data to Regolith, a serverless GIS portal on a Portolan catalog in AWS. Use when someone wants to install a Regolith stack, add or publish datasets to one, connect a pipeline, set a custom domain, or work in the earthal-labs/regolith repository.
---

# Working with Regolith

Regolith is one CloudFormation stack (built with AWS CDK) that serves a Portolan catalog and a portal site from S3 and
CloudFront, with a small API for sign-in, members, sharing and Add Data. Full docs:
https://earthal-labs.github.io/regolith/ (one file for agents: https://earthal-labs.github.io/regolith/llms-full.txt).

## Deploy a stack

Needs Node 22, pnpm 10, AWS CLI v2 signed in, and Git. From a clone of https://github.com/earthal-labs/regolith:

```bash
pnpm install
pnpm stack:bootstrap                                    # once per account and region
pnpm stack:deploy --parameters AdminEmail=you@example.com
```

`AdminEmail` is the only required parameter. Others (`SiteTitle`, `CatalogOnDelete`, `SignIn`, `WriterPrincipal`,
`DomainName`, `CertificateArn`, ...) are in the deploy page's table. Pass `--profile <name>` or set `AWS_PROFILE` for a
named or SSO profile. The outputs name everything: `ViewerUrl`, `AddDataUrl`, `CatalogUrl`, `PublishCommand`,
`DistributionId`, `WriterRoleArn`.

## Add data

- In the browser: sign in at `AddDataUrl` as an admin and follow the four steps (upload, URL or service).
- From a folder, with Portolan CLI: `portolan init`, `portolan add <file>`, then the stack's `PublishCommand`
  (`portolan push s3://<bucket>/catalog`). Install the Portolan project's own skills for catalog work:
  `npx skills add portolan-sdi/portolan-skills`.
- From a pipeline: deploy with `WriterPrincipal` set to a role ARN, assume `WriterRoleArn`, push, then invalidate
  `/catalog/*.json` and `/catalog/*items.parquet` on `DistributionId`.
- How a dataset looks (time series, symbology, joins, wind) is set by optional `regolith:` fields in the catalog, defined
  in regolith-ui's catalog conventions: https://earthal-labs.github.io/regolith-ui/catalog-conventions/.

## Rules that matter

- The catalog bucket is the customer's data. It is kept when the stack is deleted unless `CatalogOnDelete=Delete`.
  Never delete or empty it without the owner's explicit say-so.
- Update a stack in place with a newer release, keeping previous parameter values. Don't replace resources that hold
  data or remove parameters.
- Private data is protected by the server (CloudFront signed cookies and the API), never by what the site hides.
- In the repository, `pnpm check` is the one test command (typecheck, lint, tests, build, CDK synth, cfn-lint). The
  site is built from the regolith-ui package; change components there, not here.
