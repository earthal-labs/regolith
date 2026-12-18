// Customers update a running stack to a new Regolith release (docs/updating.md). An update keeps their parameter values and
// must never replace a resource that holds their data: CloudFormation replaces a resource by creating a new one and
// DELETING the old one, so a replaced user pool loses every account and a replaced portal table loses every member, group
// and share. These tests compare the template with test/update-baseline.json, the last state that was checked:
//
// - a stateful resource keeps its logical id and type (a rename is a replacement);
// - a property that makes CloudFormation replace the resource never changes (hard failure, no way to accept it here);
// - any other change to a stateful resource's properties, and any parameter change, must be accepted on purpose:
//   UPDATE_BASELINE=1 pnpm --filter infra exec vitest run test/update-safety.test.ts
//   and the PR says why it is safe for a running stack (check the property's "Update requires" in the CloudFormation
//   resource reference first);
// - a parameter is never removed, never changes type, never loses its default, never narrows its allowed values, and a
//   new one always has a default (an update that keeps the previous values has nothing to put in it otherwise).
//
// Once releases exist, the baseline is the last release's template.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RegolithStack } from "../lib/regolith-stack.ts";

/** The resources whose replacement loses data, and what each holds. */
export const STATEFUL: Record<string, { type: string; holds: string }> = {
  CatalogBucket5819BC2E: { type: "AWS::S3::Bucket", holds: "the catalog (the customer's data)" },
  AddDataUsersF7DED58D: { type: "AWS::Cognito::UserPool", holds: "every sign-in account" },
  AddDataPortalTable218BEF69: { type: "AWS::DynamoDB::Table", holds: "members, groups, sharing and featured content" },
  AddDataAuditTableB2FF80A9: { type: "AWS::DynamoDB::Table", holds: "the activity archive" },
  CookieSigningKeyE6DB5A36: { type: "Custom::CookieSigningKey", holds: "the key restricted-data cookies are signed with" },
};

/** Properties that make CloudFormation replace the resource when they change (CloudFormation resource reference). */
export const REPLACES: Record<string, string[]> = {
  "AWS::S3::Bucket": ["BucketName", "BucketNamePrefix", "BucketNamespace", "ObjectLockEnabled"],
  "AWS::Cognito::UserPool": ["AliasAttributes", "UsernameAttributes", "UsernameConfiguration"],
  "AWS::DynamoDB::Table": ["TableName", "KeySchema", "LocalSecondaryIndexes", "ImportSourceSpecification"],
  // The custom resource's physical id is the parameter name: a new name is a new key, and the old one is deleted.
  "Custom::CookieSigningKey": ["ParameterName"],
};

/** Tags carry the release version, so they change every release; they never replace anything. */
const IGNORED = new Set(["Tags", "UserPoolTags", "ServiceToken"]);

type Parameter = {
  Type: string;
  Default?: unknown;
  AllowedValues?: string[];
  AllowedPattern?: string;
  MinLength?: number;
  MaxLength?: number;
  MinValue?: number;
  MaxValue?: number;
};
type Resource = { Type: string; Properties?: Record<string, unknown> };
type Baseline = { parameters: Record<string, Parameter>; resources: Record<string, Resource> };

const baselinePath = join(import.meta.dirname, "update-baseline.json");
const scratch = mkdtempSync(join(tmpdir(), "regolith-update-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function synth() {
  const viewerDir = join(scratch, "viewer");
  mkdirSync(viewerDir, { recursive: true });
  writeFileSync(join(viewerDir, "index.html"), "<!doctype html><title>test</title>");
  const stack = new RegolithStack(new App({ outdir: join(scratch, "cdk.out") }), "Regolith", { viewerDir, version: "dev", ingestImage: "build" });
  return Template.fromStack(stack).toJSON() as { Parameters: Record<string, Parameter>; Resources: Record<string, Resource> };
}

const strip = (r: Resource): Resource => ({
  Type: r.Type,
  Properties: Object.fromEntries(Object.entries(r.Properties ?? {}).filter(([k]) => !IGNORED.has(k))),
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

/** Changes no baseline update may accept. */
export function hardFailures(baseline: Baseline, now: { Parameters: Record<string, Parameter>; Resources: Record<string, Resource> }): string[] {
  const out: string[] = [];
  for (const [id, { type, holds }] of Object.entries(STATEFUL)) {
    const r = now.Resources[id];
    if (!r) out.push(`${id} (${type}) is gone or renamed: an update would delete it and ${holds}.`);
    else if (r.Type !== type) out.push(`${id} changed type to ${r.Type}: an update would replace it and lose ${holds}.`);
    const before = baseline.resources[id];
    if (!r || !before) continue;
    for (const key of REPLACES[type] ?? []) {
      if (!same(before.Properties?.[key], r.Properties?.[key])) out.push(`${id}.${key} changed: CloudFormation would replace ${id} and lose ${holds}.`);
    }
  }
  for (const [name, before] of Object.entries(baseline.parameters)) {
    const p = now.Parameters[name];
    if (!p) {
      out.push(`Parameter ${name} was removed: stacks that set it can't update. Keep it and ignore its value instead.`);
      continue;
    }
    if (p.Type !== before.Type) out.push(`Parameter ${name} changed type (${before.Type} -> ${p.Type}).`);
    if ("Default" in before && !("Default" in p)) out.push(`Parameter ${name} lost its default.`);
    if (p.AllowedValues) {
      const dropped = (before.AllowedValues ?? []).filter((v) => !p.AllowedValues!.includes(v));
      if (!before.AllowedValues) out.push(`Parameter ${name} now has allowed values: a stack's current value may not be one.`);
      else if (dropped.length) out.push(`Parameter ${name} no longer allows ${dropped.join(", ")}: stacks using it can't update.`);
    }
    for (const key of ["AllowedPattern", "MinLength", "MaxLength", "MinValue", "MaxValue"] as const) {
      if (!same(before[key], p[key])) out.push(`Parameter ${name} changed ${key}: a stack's current value may no longer pass.`);
    }
  }
  for (const [name, p] of Object.entries(now.Parameters)) {
    if (!baseline.parameters[name] && !("Default" in p) && name !== "BootstrapVersion") {
      out.push(`New parameter ${name} has no default: updating a stack that keeps its previous values would fail.`);
    }
  }
  return out;
}

function current(now: { Parameters: Record<string, Parameter>; Resources: Record<string, Resource> }): Baseline {
  const parameters = Object.fromEntries(Object.entries(now.Parameters).filter(([name]) => name !== "BootstrapVersion"));
  return {
    parameters: sorted(parameters) as Baseline["parameters"],
    resources: Object.fromEntries(Object.keys(STATEFUL).flatMap((id) => (now.Resources[id] ? [[id, strip(now.Resources[id])]] : []))),
  };
}

describe("updating a running stack", () => {
  let now: ReturnType<typeof synth>;
  let baseline: Baseline;
  beforeAll(() => {
    now = synth();
    const hard = existsSync(baselinePath) ? hardFailures(JSON.parse(readFileSync(baselinePath, "utf8")), now) : [];
    if (process.env.UPDATE_BASELINE === "1") {
      if (hard.length) throw new Error(`Not updating the baseline; these changes are never safe:\n- ${hard.join("\n- ")}`);
      writeFileSync(baselinePath, JSON.stringify(current(now), null, 2) + "\n");
    }
    baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  });

  it("names every stateful resource the template has", () => {
    const kinds = new Set(Object.values(STATEFUL).map((s) => s.type));
    const unlisted = Object.entries(now.Resources)
      .filter(([id, r]) => kinds.has(r.Type) && !STATEFUL[id])
      .map(([id]) => id);
    // The work bucket only holds uploads for three days and job records; replacing it loses nothing that matters.
    expect(unlisted).toEqual(["AddDataWorkBucketD0D14725"]);
  });

  it("never replaces a resource that holds data, and never breaks a parameter", () => {
    expect(hardFailures(baseline, now)).toEqual([]);
  });

  it("matches the accepted baseline (accept a safe change with UPDATE_BASELINE=1, see the top of this file)", () => {
    expect(current(now)).toEqual(baseline);
  });
});

describe("the update guard", () => {
  // Proves each guard catches its bug, against a copy of the baseline.
  const load = (): Baseline => JSON.parse(readFileSync(baselinePath, "utf8"));
  const template = (b: Baseline) => structuredClone({ Parameters: b.parameters, Resources: b.resources });

  it("refuses a renamed or retyped stateful resource", () => {
    const b = load();
    const t = template(b);
    t.Resources.AddDataPortalTableRenamed = t.Resources.AddDataPortalTable218BEF69;
    delete t.Resources.AddDataPortalTable218BEF69;
    t.Resources.AddDataUsersF7DED58D.Type = "AWS::Cognito::UserPoolClient";
    const errors = hardFailures(b, t);
    expect(errors.some((e) => e.startsWith("AddDataPortalTable218BEF69") && e.includes("gone"))).toBe(true);
    expect(errors.some((e) => e.startsWith("AddDataUsersF7DED58D changed type"))).toBe(true);
  });

  it("refuses a property change that replaces the resource", () => {
    const b = load();
    const t = template(b);
    t.Resources.AddDataPortalTable218BEF69.Properties!.KeySchema = [{ AttributeName: "id", KeyType: "HASH" }];
    t.Resources.AddDataUsersF7DED58D.Properties!.UsernameAttributes = ["phone_number"];
    t.Resources.CatalogBucket5819BC2E.Properties!.BucketName = "renamed";
    expect(hardFailures(b, t)).toEqual([
      expect.stringContaining("CatalogBucket5819BC2E.BucketName changed"),
      expect.stringContaining("AddDataUsersF7DED58D.UsernameAttributes changed"),
      expect.stringContaining("AddDataPortalTable218BEF69.KeySchema changed"),
    ]);
  });

  it("refuses removed, retyped, narrowed or default-less parameters", () => {
    const b = load();
    const t = template(b);
    delete t.Parameters.SiteTitle;
    t.Parameters.CatalogOnDelete.AllowedValues = ["Retain"];
    t.Parameters.PriceClass.Type = "Number";
    t.Parameters.NewSetting = { Type: "String" };
    const errors = hardFailures(b, t);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Parameter SiteTitle was removed"),
        expect.stringContaining("Parameter CatalogOnDelete no longer allows Delete"),
        expect.stringContaining("Parameter PriceClass changed type"),
        expect.stringContaining("New parameter NewSetting has no default"),
      ]),
    );
  });

  it("accepts a new parameter with a default and a widened list", () => {
    const b = load();
    const t = template(b);
    t.Parameters.NewSetting = { Type: "String", Default: "" };
    t.Parameters.CatalogOnDelete.AllowedValues = ["Retain", "Delete", "Snapshot"];
    expect(hardFailures(b, t)).toEqual([]);
  });
});
