# Deploys and releases from GitHub Actions

Every change that merges to `main` ships itself:

1. **CI** (`ci.yml`) runs `pnpm check` on the merge commit.
2. **Deploy** (`deploy.yml`) starts only when CI passed on that commit. It deploys the **staging** stack (`RegolithStaging`),
   puts the sample catalog in it if it is empty, and runs the smoke test. If that passes, it deploys the **live** stack
   (`Regolith`) and runs the smoke test again. A failure stops the run there, so a change that breaks staging never reaches
   the live stack.
3. **Release** (`release.yml`) tags the commit `vX.Y.Z` and publishes a GitHub release when the merge bumped `version` in
   `package.json` (notes from that version's CHANGELOG section), and publishes the worker image for that tag.

No AWS keys are stored in GitHub. The workflow signs in with GitHub's OpenID Connect token to one role, which trusts only
workflows running on this repository's `main` branch.

## The smoke test

`node scripts/smoke.mjs` checks what only a real stack can get wrong:

- the map, portal and Add Data pages and every script and stylesheet they load answer 200 through CloudFront, with the
  security headers (CSP, HSTS);
- `config.json` is there, the sign-in provider's discovery document loads, and the provider accepts this stack's Add Data
  page as its redirect URL (a wrong callback or client id only shows up live);
- the API answers `/api/session` with JSON rather than a CloudFront error page;
- the catalog loads (required on staging, which always has the sample);
- a real browser opens each page with no uncaught script errors, no Content Security Policy blocks, and the map draws.

Run it against any stack from your own computer: `pnpm smoke --viewer https://dxxxx.cloudfront.net/`.

It doesn't sign in (that needs a real account and password), add data, or test phones.

## One-time setup

### 1. The deploy role (AWS, once per account)

Needs an administrator profile and the CDK bootstrap that `pnpm stack:deploy` already uses (`pnpm stack:bootstrap`).

```bash
aws cloudformation deploy --template-file infra/bootstrap/github-deploy.yaml --stack-name RegolithGitHubDeploy --capabilities CAPABILITY_NAMED_IAM --region us-east-1 --profile <profile>
aws cloudformation describe-stacks --stack-name RegolithGitHubDeploy --region us-east-1 --profile <profile> --query "Stacks[0].Outputs" --output table
```

Run the same `deploy` command again after the template changes (it is an update, not a new stack). The latest change lets the
role list the stacks' resources for the install receipt each Deploy run writes to its summary; until it is applied, that step
only warns.

If the account has no GitHub identity provider yet (IAM, Identity providers, `token.actions.githubusercontent.com`), add
`--parameter-overrides CreateOidcProvider=true`. For a fork or another account, override `GitHubOwner`, `GitHubOwnerId`,
`GitHubRepo` and `GitHubRepoId` (the ids are in `gh api repos/<owner>/<repo>`).

What the role may do: assume the CDK bootstrap roles in that account and region, read the two Regolith stacks' outputs, and
assume the staging stack's writer role. **Be aware** that CDK's bootstrap deploy role hands CloudFormation an
administrator execution role by default, so whoever can run this repository's `main` branch workflows can change anything
in that account through CloudFormation. The trust policy (main branch of this repository only) is what keeps that safe:
anyone who can merge to `main` can deploy. Use a dedicated account for anything more sensitive, or bootstrap CDK with a
narrower `--cloudformation-execution-policies`.

### 2. Repository variables and a secret

Settings, Secrets and variables, Actions. On the **Secrets** tab, add `ADMIN_EMAIL`: the staging stack's first admin (Cognito
emails it a temporary password). It is a secret so it stays out of the public logs. On the **Variables** tab:

| Variable              | Value                                                                          |
| --------------------- | ------------------------------------------------------------------------------ |
| `AWS_DEPLOY_ROLE_ARN` | The `DeployRoleArn` output above. Without it the Deploy workflow does nothing. |
| `ADMIN_EMAIL`         | The staging stack's first admin (Cognito emails it a temporary password).      |
| `AWS_REGION`          | Optional; `us-east-1` by default.                                              |
| `DEPLOY_PRODUCTION`   | Optional; `false` stops every run at staging (see below).                      |

## Controls

- **Stop deploys to the live stack:** set `DEPLOY_PRODUCTION` to `false`. Staging keeps deploying; run Deploy by hand
  (Actions, Deploy, Run workflow) to ship the live stack when you choose.
- **Stop all deploys:** Actions, Deploy, the "..." menu, **Disable workflow**. Enable it again to resume.
- **Ship or re-ship by hand:** Actions, Deploy, **Run workflow** (untick "Deploy the live stack" to stop at staging).
- **Undo:** revert the PR on GitHub and merge the revert; the revert deploys like any change. Catalog data is never
  touched by a deploy.
- Deploys run one at a time, oldest first; a newer merge waits for the running deploy.

## Costs

The staging stack is a second copy of the stack, idle cost near zero: S3, CloudFront, Lambda, an on-demand DynamoDB table
and a Cognito pool all charge by use, and Add Data's VPC has no NAT gateway. Each deploy runs about 10 to 20 minutes of
GitHub Actions (free for public repositories).

## Releases

A release is a PR that bumps `version` in `package.json` and adds a `## [X.Y.Z] - YYYY-MM-DD` section to CHANGELOG.md
(`pnpm check` fails a version without one). After it merges and CI passes, the Release workflow tags the commit, creates
the GitHub release and publishes `ghcr.io/earthal-labs/regolith-ingest:vX.Y.Z`. `0.0.0` means "nothing released yet" and is
never tagged. Packaging the quick-create template (`pnpm release:package`) and uploading it still wait for a release bucket.

## If a deploy fails

Open the failed run (Actions, Deploy). The smoke test lists every failed check. CloudFormation rolls a failed update back
by itself, so the stack keeps working on the previous version. A stack whose very first create failed is left in
`ROLLBACK_COMPLETE` and must be deleted before the next deploy (`aws cloudformation delete-stack --stack-name
RegolithStaging`; staging's catalog goes with it, and the sample is put back on the next deploy).

If the rollback fails too (`UPDATE_ROLLBACK_FAILED`), every later deploy fails until the rollback is finished by hand,
skipping the resource that failed (the run's log names it):
`aws cloudformation continue-update-rollback --stack-name RegolithStaging --resources-to-skip <LogicalId>`. Then re-run
the Deploy workflow.
