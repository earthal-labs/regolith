import { describe, expect, it } from "vitest";
import * as receiptModule from "../lambda/api/receipt.mjs";

type Receipt = { resources: { logicalId: string }[]; stack: { name: string } };
const buildReceipt = receiptModule.buildReceipt as unknown as (
  call: (p: Record<string, string>) => Promise<string>,
  stack: string,
  now?: Date,
) => Promise<Receipt>;
const receiptMarkdown = receiptModule.receiptMarkdown as unknown as (r: Receipt, o?: { hideIds?: boolean }) => string;

const page = (ids: string[], next?: string) =>
  `<ListStackResourcesResponse><ListStackResourcesResult><StackResourceSummaries>${ids
    .map(
      (id) =>
        `<member><LogicalResourceId>${id}</LogicalResourceId><PhysicalResourceId>arn:aws:iam::111122223333:role/${id}</PhysicalResourceId><ResourceType>AWS::IAM::Role</ResourceType><ResourceStatus>CREATE_COMPLETE</ResourceStatus></member>`,
    )
    .join("")}</StackResourceSummaries>${next ? `<NextToken>${next}</NextToken>` : ""}</ListStackResourcesResult></ListStackResourcesResponse>`;

describe("install receipt", () => {
  it("follows CloudFormation's pages and names every resource", async () => {
    const calls: Record<string, string>[] = [];
    const receipt = await buildReceipt(async (p) => {
      calls.push(p);
      if (p.Action === "DescribeStacks")
        return "<DescribeStacksResponse><Stacks><member><StackName>R &lt;1&gt;</StackName></member></Stacks></DescribeStacksResponse>";
      return p.NextToken ? page(["WriterRole7A2A3899"]) : page(["AddDataApiServiceRoleE40EA97B"], "t2");
    }, "R");
    expect(receipt.stack.name).toBe("R <1>");
    expect(receipt.resources.map((r) => r.logicalId)).toEqual(["AddDataApiServiceRoleE40EA97B", "WriterRole7A2A3899"]);
    expect(calls.map((c) => c.NextToken)).toEqual([undefined, undefined, "t2"]);
    const md = receiptMarkdown(receipt);
    expect(md).toContain("| API role | `AWS::IAM::Role` | `arn:aws:iam::111122223333:role/AddDataApiServiceRoleE40EA97B` |");
    // For public CI logs: no account ids, names or ARNs.
    const hidden = receiptMarkdown(receipt, { hideIds: true });
    expect(hidden).not.toContain("111122223333");
    expect(hidden).toContain("| Writer role | `AWS::IAM::Role` | CREATE_COMPLETE |");
  });
});
