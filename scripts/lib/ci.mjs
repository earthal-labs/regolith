// Helpers for the CI deploy scripts, kept apart so tests can check them without AWS.

/**
 * CDK `--parameters` for the staging stack. Its catalog is a throwaway copy of the sample, so it goes with the stack, and the
 * deploy role may publish to it (to put the sample in). Values a deploy leaves out keep what the stack already has.
 */
export function stagingParameters(env) {
  const out = ["CatalogOnDelete=Delete", "SiteTitle=Regolith staging"];
  if (env.ADMIN_EMAIL) out.push(`AdminEmail=${env.ADMIN_EMAIL}`);
  if (env.DEPLOY_ROLE_ARN) out.push(`WriterPrincipal=${env.DEPLOY_ROLE_ARN}`);
  return out;
}

/** The outputs of the one stack in a `cdk deploy --outputs-file` file (it is keyed by stack). */
export function stackOutputs(json) {
  const stacks = Object.values(JSON.parse(json));
  if (stacks.length !== 1) throw new Error(`Expected the outputs of one stack, found ${stacks.length}.`);
  return stacks[0];
}
