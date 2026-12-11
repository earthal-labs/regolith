import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMPONENTS, RESOURCES, describeResource } from "../lambda/api/inventory.mjs";
import { RegolithStack } from "../lib/regolith-stack.ts";
import { resourcesDoc } from "../../scripts/resources-doc.mjs";

type Resource = { Type: string; Properties?: Record<string, unknown> };
const scratch = mkdtempSync(join(tmpdir(), "regolith-inventory-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("the stack's inventory", () => {
  let resources: Record<string, Resource>;
  let stackTags: Record<string, string>;
  beforeAll(() => {
    const viewerDir = join(scratch, "viewer");
    mkdirSync(viewerDir);
    writeFileSync(join(viewerDir, "index.html"), "<!doctype html><title>test</title>");
    const app = new App({ outdir: join(scratch, "cdk.out") });
    const stack = new RegolithStack(app, "Regolith", { viewerDir, version: "v9.9.9", ingestImage: "ghcr.io/earthal-labs/regolith-ingest:v9.9.9" });
    const artifact = app.synth().getStackByName(stack.stackName);
    resources = (artifact.template as { Resources: Record<string, Resource> }).Resources;
    stackTags = artifact.tags;
  });

  it("describes every resource the template creates", () => {
    const missing = Object.entries(resources)
      .filter(([id, r]) => !describeResource(id, r.Type))
      .map(([id, r]) => `${id} (${r.Type})`);
    expect(missing, "add these to infra/lambda/api/inventory.mjs").toEqual([]);
  });

  it("has no entry that matches nothing, and only known components", () => {
    const ids = new Set(COMPONENTS.map((c) => c.id));
    for (const r of RESOURCES) {
      expect(ids, r.title).toContain(r.component);
      const used = Object.entries(resources).some(([id, res]) => res.Type === r.type && describeResource(id, res.Type) === r);
      expect(used, `${r.prefix} (${r.type}) matches no resource`).toBe(true);
    }
  });

  it("makes no usage-reporting resource", () => {
    expect(Object.values(resources).map((r) => r.Type)).not.toContain("AWS::CDK::Metadata");
  });

  it("tags every taggable resource with its stack, component, version and deployment id", () => {
    const untagged: string[] = [];
    for (const [id, r] of Object.entries(resources)) {
      const tags = (r.Properties?.Tags ?? r.Properties?.UserPoolTags) as { Key: string; Value: unknown }[] | Record<string, unknown> | undefined;
      if (!tags) continue;
      const get = (k: string) => (Array.isArray(tags) ? tags.find((t) => t.Key === k)?.Value : tags[k]);
      // The deployment id: the unique part of the stack's ARN, the same on every resource.
      const deployment = JSON.stringify(get("regolith:deployment"));
      if (
        get("regolith:component") !== describeResource(id, r.Type)!.component ||
        get("regolith:version") !== "v9.9.9" ||
        !get("regolith:stack") ||
        deployment !== JSON.stringify({ "Fn::Select": [2, { "Fn::Split": ["/", { Ref: "AWS::StackId" }] }] })
      )
        untagged.push(id);
    }
    expect(untagged).toEqual([]);
    // The ones that matter for cost are among them.
    for (const prefix of ["CatalogBucket", "Distribution", "AddDataPortalTable", "AddDataApi", "AddDataIngestTask", "AddDataNetwork", "AddDataUsers"]) {
      const [, r] = Object.entries(resources).find(([id, res]) => id.startsWith(prefix) && describeResource(id, res.Type)?.prefix === prefix)!;
      expect(JSON.stringify(r.Properties), prefix).toContain("regolith:component");
    }
  });

  it("passes CloudFormation no stack-level tag it would refuse", () => {
    // Stack tags are plain strings sent with the change set: a reference (the stack's own name) fails the whole deploy.
    for (const [key, value] of Object.entries(stackTags)) expect(value, key).toMatch(/^[\p{L}\p{Z}\p{N}_.:/=+\-@]*$/u);
    expect(Object.keys(stackTags)).not.toContain("regolith:stack");
  });

  it("gives every IAM role and Lambda function a description", () => {
    for (const [id, r] of Object.entries(resources)) {
      if (r.Type !== "AWS::IAM::Role" && r.Type !== "AWS::Lambda::Function") continue;
      expect(typeof r.Properties?.Description === "string" && r.Properties.Description.length > 10, id).toBe(true);
      // IAM descriptions accept Latin-1 only.
      expect(r.Properties!.Description as string, id).toMatch(/^[\t\n\r -~¡-ÿ]*$/);
    }
  });

  it("names log groups /regolith/<stack>/<part>", () => {
    for (const [id, r] of Object.entries(resources)) {
      if (r.Type !== "AWS::Logs::LogGroup") continue;
      expect(JSON.stringify(r.Properties!.LogGroupName), id).toMatch(/"\/regolith",\{"Ref":"AWS::StackName"\},"[a-z-]+"/);
    }
  });

  it("keeps docs/resources.md in step with the inventory", () => {
    expect(readFileSync(new URL("../../docs/resources.md", import.meta.url), "utf8"), "run pnpm docs:resources").toBe(resourcesDoc());
  });
});
