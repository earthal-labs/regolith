# Regolith (one-click deploy)

Regolith puts a Portolan catalog and the regolith-ui viewer in a customer's own AWS account from one
CloudFormation stack. It is the open-source product behind Earthal Labs' self-hosted, managed and hosted plans:
all three use the same template at the same version.

## Scope and boundaries

| Project                          | Repo                        | Owns                                                                                                                | Never contains                                            |
| -------------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Website                          | `earthal-labs/earthal-labs` | Marketing pages, pricing, the Launch button's link                                                                  | Product code                                              |
| Component library                | `earthal-labs/regolith-ui`  | Generic Portolan React components, hooks, templates, the auth adapter interface                                     | AWS code, anything only Regolith or the weather app needs |
| **One-click deploy (this repo)** | `earthal-labs/regolith`     | Infrastructure, ingest pipeline, server-side auth (signed cookies), the viewer app, admin screens, release pipeline | Copies or patches of library components                   |
| Weather app                      | separate repo, later        | Weather product, licensing and purchase                                                                             | Generic map components                                    |

- **Never copy or patch regolith-ui code here.** The viewer installs it as a versioned package (a git tag until
  it is on npm). If the library needs a change, open an issue in `earthal-labs/regolith-ui` labelled
  `from:regolith`, and tell the coordinator so it reaches the library's thread. Pin the release that fixes it.
- A temporary workaround needs a `TODO(regolith-ui#N)` comment and goes when the release lands.
- The test for where something goes: would anyone with a Portolan catalog want it? Library. Only makes sense
  with our AWS stack? Here.
- The website's Launch button is a change in the website repo, not here.

## Rules

- **The catalog bucket is the customer's data.** It is kept on stack delete unless `CatalogOnDelete=Delete`, and
  always kept on replacement. Nothing else may outlive the stack: give every Lambda an explicit log group with
  `RemovalPolicy.DESTROY`. Tests enforce both.
- **The template must work from a quick-create link in any account and region**: no hard-coded account, region
  or bootstrap. Release builds use `CliCredentialsStackSynthesizer` pointing at `earthal-regolith-releases-${AWS::Region}`.
- **Account-global names** (CloudFront policies, OAC) include the stack name and region, so one account can
  hold many stacks (hosted plans).
- No Lambda@Edge (us-east-1-only deploys). Private catalogs (milestone 3) use CloudFront signed cookies.
- There is no AWS access from Claude's environment. Verify with `pnpm check` (synth, cfn-lint, unit tests) and
  say plainly what was not tested in AWS.
- **Merging to `main` deploys.** GitHub Actions deploys every green `main` to the staging stack (`RegolithStaging`), smoke-tests
  it, then deploys the live stack (`Regolith`) and smoke-tests that ([docs/ci.md](docs/ci.md)). A thread may merge its own PR
  once CI is green; watch the Deploy run afterwards and fix or revert a red one. A check the smoke test can't make (signing
  in, adding data, phones) is still yours to describe in the PR.
- By hand, the maintainer deploys from Windows with an SSO profile, through the `pnpm stack:*` scripts and `docs/deploy.md`;
  keep both working on Windows (no `npx`, `python3` or POSIX-only paths in scripts).
- **Customers update in place** (CloudFormation update with a newer release's template, previous parameter values kept).
  Never replace a resource that holds data, never remove or narrow a parameter, and give every new parameter a default;
  `infra/test/update-safety.test.ts` enforces it against `infra/test/update-baseline.json`. Accept a safe change with
  `UPDATE_BASELINE=1 pnpm --filter infra exec vitest run test/update-safety.test.ts` and say in the PR why it is safe.
  Only MAJOR and MINOR releases are announced to customers; patches are too noisy.
- Prove a guard catches its bug: break the code on purpose (from a backup copy) and watch the test fail.
- **The viewer's own words go in `viewer/src/i18n/en.ts` and every pack in `viewer/src/i18n/packs`** (the library
  translates its own components; `useText()` inside `ViewerText` is the viewer's translate function). Lay out by start
  and end (`margin-inline-start`), never left and right, so Arabic mirrors. `viewer/src/i18n/i18n.test.ts` fails on
  English written into a component, a missing translation or a physical side.

## Commands

```bash
pnpm install
pnpm check              # typecheck, lint, format:check, test (vitest + python), build (viewer + cdk synth), cfn-lint; CI runs this
pnpm format             # Prettier
pnpm stack:deploy       # deploys to the AWS account in your environment (maintainer only)
pnpm release:package v0.1.0
```

## Conventions shared with regolith-ui

Agreed with the library's thread on 2026-12-08; change them in both repos or neither.

- Node 22 (`.nvmrc`), pnpm pinned in `packageManager`, `.editorconfig`, LF line endings (`.gitattributes`).
- Prettier (`printWidth` 160) and an ESLint 9 flat config (`@eslint/js` + typescript-eslint + react-hooks).
- Scripts `typecheck`, `lint`, `format`, `format:check`, `test`, `build`, and `check` running them in that order (plus repo extras). CI job `check` runs
  `pnpm check`.
- README sections: centred logo, one line and links, a short pitch with one screenshot, Why, Status, Use (Deploy here), What's in it, Develop, Releasing, Licence. Keep it lean: detail goes in `docs/`. CHANGELOG.md in Keep a Changelog format.
- Tags are `vX.Y.Z` on main's merge commit. The Release workflow creates them when a merged PR bumps `version` (with its
  CHANGELOG section); never tag by hand.

## Working on this repo

- Branch, PR, never push to `main` directly. Only `main` lives long: delete a branch once its PR has merged.
  (Claude's sessions reuse one branch name, so it reappears with each new PR. GitHub's "Automatically delete head
  branches" setting removes it after each merge.)
- Commit identity: `git -c user.name="Earthal Labs" -c user.email="196223095+earthal-labs@users.noreply.github.com" commit ...`
