// Prints the install receipt for a deployed stack: everything it made, with each resource's name, status and purpose.
//   pnpm stack:receipt [--profile <name>] [--stack <name>] [--json] [--hide-ids]
// Read-only (cloudformation:DescribeStacks and ListStackResources). --hide-ids leaves out names and ARNs, for public
// logs; CI writes that version to the Deploy run's summary. Administrators see the same list at <viewer>/receipt.html.
import { buildReceipt, receiptMarkdown } from "../infra/lambda/api/receipt.mjs";
import { signHeaders } from "../infra/lambda/api/sigv4.mjs";
import { profileEnv } from "./lib/cdk.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 1).length > 0 : false;
};
const option = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const asJson = flag("--json");
const hideIds = flag("--hide-ids");
const stackName = option("--stack") ?? "Regolith";
const env = { ...process.env };
profileEnv(args, env);
const region = env.AWS_REGION || env.AWS_DEFAULT_REGION;
if (!region || !env.AWS_ACCESS_KEY_ID) {
  console.error("Needs AWS credentials and a region: pass --profile <name>, or set AWS_PROFILE or the AWS_* variables.");
  process.exit(1);
}
const credentials = { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN };

async function call(params) {
  const host = `cloudformation.${region}.amazonaws.com`;
  const body = new URLSearchParams({ ...params, Version: "2010-05-15" }).toString();
  const headers = signHeaders({
    method: "POST",
    host,
    path: "/",
    region,
    service: "cloudformation",
    credentials,
    body,
    headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
  });
  const res = await fetch(`https://${host}/`, { method: "POST", headers, body });
  const text = await res.text();
  if (!res.ok) throw new Error(`CloudFormation ${params.Action}: ${res.status} ${text.slice(0, 300)}`);
  return text;
}

try {
  const receipt = await buildReceipt(call, stackName);
  console.log(asJson ? JSON.stringify(receipt, null, 2) : receiptMarkdown(receipt, { hideIds }));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
