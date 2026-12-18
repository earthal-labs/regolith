# Security policy

## Reporting a vulnerability

Please report security problems privately, not in a public issue: use **Report a vulnerability** on this repository's
[Security tab](https://github.com/earthal-labs/regolith/security/advisories/new). Include what you found, how to
reproduce it, and the Regolith version (Organization > Deployment shows it).

We'll acknowledge your report, keep you posted while we work on it, fix a confirmed problem in a release and publish an
advisory once the fix is out. We credit reporters who want to be named.

## Supported versions

Regolith is in early access. Fixes go into the latest version only; update your stack to it (get the latest version
and deploy again, [docs/deploy.md](docs/deploy.md)). The `main` branch is deployed continuously.

## Scope

In scope: this repository's CloudFormation template, API, ingest worker and viewer. A problem in the regolith-ui
components belongs in [regolith-ui](https://github.com/earthal-labs/regolith-ui/security); report it there, or here if you
aren't sure. Problems in AWS services themselves go to AWS.

How a stack is secured, and what is left to the organization that runs it, is in [docs/security.md](docs/security.md).
What personal data it keeps is in [docs/privacy.md](docs/privacy.md).
