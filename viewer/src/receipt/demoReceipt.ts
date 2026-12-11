// A made-up receipt for `pnpm dev` (?demo): one of each resource in Regolith's inventory, with plausible ids.
import { ALSO, COMPONENTS, RESOURCES } from "../../../infra/lambda/api/inventory.mjs";
import type { Receipt } from "./ReceiptApp";

export function demoReceipt(): Receipt {
  const now = new Date().toISOString();
  return {
    generated: now,
    stack: {
      name: "Regolith",
      status: "UPDATE_COMPLETE",
      description: "Regolith dev",
      created: "2026-12-01T17:00:00Z",
      updated: now,
      parameters: [{ key: "CatalogOnDelete", value: "Retain" }],
      outputs: [],
    },
    consoleUrl: "https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1",
    deployment: { id: "5f0c2a70-d6b1-11f0-9c2e-0a1b2c3d4e5f", version: "v0.9.0" },
    components: [...COMPONENTS],
    resources: RESOURCES.filter((r) => !r.when?.startsWith("CatalogOnDelete")).map((r, i) => ({
      logicalId: `${r.prefix}${i}`,
      physicalId: r.type.startsWith("AWS::IAM") ? `Regolith-${r.prefix}-1A2B3C4D5E6F` : `regolith-${r.prefix.toLowerCase()}-${(1e6 + i * 7919).toString(36)}`,
      type: r.type,
      status: "CREATE_COMPLETE",
      updated: now,
      component: r.component,
      title: r.title,
      purpose: r.purpose,
      cost: r.cost,
      onDelete: r.onDelete ?? "Deleted.",
    })),
    also: ALSO,
  };
}
