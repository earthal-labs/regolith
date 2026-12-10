// The install receipt: what this stack made in the account, read live from CloudFormation and explained with the
// inventory (./inventory.mjs). Served at GET /api/receipt to portal administrators, and printed by
// scripts/receipt.mjs from a computer with AWS credentials.
import { ALSO, COMPONENTS, describeResource } from "./inventory.mjs";

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unescapeXml = (s) =>
  s.replace(
    /&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g,
    (_, e) => ENTITIES[e] ?? String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)),
  );

/** The text of the first <tag> in xml, or undefined. */
export function xmlText(xml, tag) {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml);
  return m ? unescapeXml(m[1].trim()) : undefined;
}

/** The <member> blocks inside the first <list> element. Only for lists whose members hold no lists of their own. */
export function xmlMembers(xml, list) {
  const inner = new RegExp(`<${list}>([\\s\\S]*?)</${list}>`).exec(xml)?.[1] ?? "";
  return [...inner.matchAll(/<member>([\s\S]*?)<\/member>/g)].map((m) => m[1]);
}

/** One page of ListStackResources (CloudFormation's query API answers XML). */
export function parseResourcePage(xml) {
  return {
    resources: xmlMembers(xml, "StackResourceSummaries").map((m) => ({
      logicalId: xmlText(m, "LogicalResourceId") ?? "",
      physicalId: xmlText(m, "PhysicalResourceId") ?? "",
      type: xmlText(m, "ResourceType") ?? "",
      status: xmlText(m, "ResourceStatus") ?? "",
      updated: xmlText(m, "LastUpdatedTimestamp") ?? "",
    })),
    nextToken: xmlText(xml, "NextToken"),
  };
}

/** DescribeStacks for one stack: the facts a receipt shows at the top. */
export function parseStack(xml) {
  // One stack per call, and its member holds lists of its own: take everything inside <Stacks> rather than split on
  // <member>, which would stop at the first parameter.
  const stack = /<Stacks>([\s\S]*)<\/Stacks>/.exec(xml)?.[1] ?? "";
  const pairs = (list, k, v) => xmlMembers(stack, list).map((m) => ({ key: xmlText(m, k) ?? "", value: xmlText(m, v) ?? "" }));
  return {
    name: xmlText(stack, "StackName") ?? "",
    status: xmlText(stack, "StackStatus") ?? "",
    description: xmlText(stack, "Description") ?? "",
    created: xmlText(stack, "CreationTime") ?? "",
    updated: xmlText(stack, "LastUpdatedTime") ?? "",
    parameters: pairs("Parameters", "ParameterKey", "ParameterValue"),
    outputs: pairs("Outputs", "OutputKey", "OutputValue"),
    tags: pairs("Tags", "Key", "Value"),
  };
}

/**
 * Builds the receipt from a CloudFormation caller: `call(params)` sends one query API request (Action, StackName,
 * NextToken...) and answers the XML text.
 */
export async function buildReceipt(call, stackName, now = new Date()) {
  const stack = parseStack(await call({ Action: "DescribeStacks", StackName: stackName }));
  const resources = [];
  let nextToken;
  for (let page = 0; page < 20; page++) {
    const out = parseResourcePage(await call({ Action: "ListStackResources", StackName: stackName, ...(nextToken ? { NextToken: nextToken } : {}) }));
    resources.push(...out.resources);
    nextToken = out.nextToken;
    if (!nextToken) break;
  }
  return {
    generated: now.toISOString(),
    stack,
    components: COMPONENTS,
    resources: resources.map((r) => {
      const note = describeResource(r.logicalId, r.type);
      return {
        ...r,
        component: note?.component ?? "other",
        title: note?.title ?? r.logicalId,
        purpose: note?.purpose ?? "Not in Regolith's inventory: report it, it should be.",
        cost: note?.cost ?? "",
        onDelete: note?.onDelete ?? "Deleted.",
      };
    }),
    also: ALSO,
  };
}

/** The receipt as Markdown, for the console or a CI job summary. `hideIds` leaves out names and ARNs (public logs). */
export function receiptMarkdown(receipt, { hideIds = false } = {}) {
  const cell = (s) =>
    String(s ?? "")
      .replace(/\|/g, "\\|")
      .replace(/\n/g, " ");
  const lines = [
    `# Install receipt: ${receipt.stack.name}`,
    "",
    `${receipt.stack.description}`,
    "",
    `- Status: ${receipt.stack.status}`,
    `- Created: ${receipt.stack.created}${receipt.stack.updated ? `, last updated ${receipt.stack.updated}` : ""}`,
    `- Resources: ${receipt.resources.length}`,
    `- Generated: ${receipt.generated}`,
    "",
  ];
  const groups = [...receipt.components, { id: "other", title: "Not in the inventory", summary: "" }];
  for (const c of groups) {
    const rows = receipt.resources.filter((r) => r.component === c.id);
    if (!rows.length) continue;
    lines.push(`## ${c.title} (${rows.length})`, "", c.summary, "");
    lines.push(hideIds ? "| Resource | Type | Status | Purpose |" : "| Resource | Type | Name or id | Status | Purpose |");
    lines.push(hideIds ? "| --- | --- | --- | --- |" : "| --- | --- | --- | --- | --- |");
    for (const r of rows)
      lines.push(
        hideIds
          ? `| ${cell(r.title)} | \`${r.type}\` | ${cell(r.status)} | ${cell(r.purpose)} |`
          : `| ${cell(r.title)} | \`${r.type}\` | \`${cell(r.physicalId)}\` | ${cell(r.status)} | ${cell(r.purpose)} |`,
      );
    lines.push("");
  }
  return lines.join("\n");
}
