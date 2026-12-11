import { fileURLToPath } from "node:url";
import { App, CliCredentialsStackSynthesizer } from "aws-cdk-lib";
import { RegolithStack } from "../lib/regolith-stack.ts";

const app = new App();

// Two ways to synthesize the same stack:
//  - default (`cdk deploy`): assets go to your account's CDK bootstrap bucket. For development and testing.
//  - release (`-c release=v0.1.0`): assets are referenced from the public Earthal Labs release bucket in the
//    stack's own region, so the template works from a CloudFormation "Launch stack" (quick-create) link with
//    no bootstrap. See scripts/package-release.mjs and docs/deploy.md.
const release = app.node.tryGetContext("release") as string | undefined;
// The ingest task's image, prebuilt by .github/workflows/ingest-image.yml so no one needs Docker: :main for development,
// the release tag for a release. `-c ingestImage=build` builds ingest/ locally instead (needs Docker).
const ingestImage = (app.node.tryGetContext("ingestImage") as string | undefined) ?? `ghcr.io/earthal-labs/regolith-ingest:${release ?? "main"}`;
const releaseBucket = (app.node.tryGetContext("releaseBucket") as string | undefined) ?? "earthal-regolith-releases";
// The CloudFormation stack name. `-c stackName=RegolithStaging` deploys a second, independent copy (the staging stack CI deploys
// first). The construct id stays "Regolith", so commands and the template file name don't change.
const stackName = (app.node.tryGetContext("stackName") as string | undefined) ?? "Regolith";
if (!/^[A-Za-z][A-Za-z0-9-]{0,63}$/.test(stackName)) throw new Error(`"${stackName}" isn't a valid stack name.`);

new RegolithStack(app, "Regolith", {
  stackName,
  viewerDir: fileURLToPath(new URL("../../viewer/dist", import.meta.url)),
  version: release ?? "dev",
  // A deploy of main (CI's `-c build=main-<commit>`) says which commit it runs; a release is its own tag.
  build: release ? undefined : (app.node.tryGetContext("build") as string | undefined),
  ingestImage,
  description: `Regolith ${release ?? "dev"}: a Portolan catalog on S3 and CloudFront with a map viewer (Earthal Labs)`,
  synthesizer: release
    ? new CliCredentialsStackSynthesizer({
        fileAssetsBucketName: `${releaseBucket}-\${AWS::Region}`,
        bucketPrefix: `${release}/`,
      })
    : undefined,
});
