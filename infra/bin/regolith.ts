import { fileURLToPath } from "node:url";
import { App, CliCredentialsStackSynthesizer } from "aws-cdk-lib";
import { RegolithStack } from "../lib/regolith-stack.ts";

const app = new App();

// Two ways to synthesize the same stack:
//  - default (`cdk deploy`): assets go to your account's CDK bootstrap bucket. For development and the maintainer's testing.
//  - release (`-c release=v0.1.0`): assets are referenced from the public Earthal Labs release bucket in the
//    stack's own region, so the template works from a CloudFormation "Launch stack" (quick-create) link with
//    no bootstrap. See scripts/package-release.mjs and docs/deploy.md.
const release = app.node.tryGetContext("release") as string | undefined;
// The ingest task's image: built from ingest/ on deploy by default (needs Docker); a release names a published image.
const ingestImage =
  (app.node.tryGetContext("ingestImage") as string | undefined) ?? (release ? `public.ecr.aws/earthal-labs/regolith-ingest:${release}` : "build");
const releaseBucket = (app.node.tryGetContext("releaseBucket") as string | undefined) ?? "earthal-regolith-releases";

new RegolithStack(app, "Regolith", {
  viewerDir: fileURLToPath(new URL("../../viewer/dist", import.meta.url)),
  version: release ?? "dev",
  ingestImage,
  description: `Regolith ${release ?? "dev"}: a Portolan catalog on S3 and CloudFront with a map viewer (Earthal Labs)`,
  synthesizer: release
    ? new CliCredentialsStackSynthesizer({
        fileAssetsBucketName: `${releaseBucket}-\${AWS::Region}`,
        bucketPrefix: `${release}/`,
      })
    : undefined,
});
