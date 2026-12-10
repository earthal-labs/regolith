import * as storeModule from "../lambda/api/portal-store.mjs";

export type Call = (target: string, body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
const encodeState = storeModule.encodeState as unknown as (s: unknown) => string;

/** A DynamoDB that keeps one item and honours the two condition expressions the store uses. */
export function fakeDynamo() {
  let item: Record<string, { N?: string; B?: string; S?: string }> | null = null;
  const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
  let interfere: (() => void) | null = null;
  const call: Call = async (target, body) => {
    if (target === "GetItem") return reply(200, item ? { Item: item } : {});
    if (target === "PutItem") {
      interfere?.();
      interfere = null;
      const cond = body.ConditionExpression as string;
      const ok = cond === "attribute_not_exists(pk)" ? !item : item?.version?.N === (body.ExpressionAttributeValues as Record<string, { N: string }>)[":v"]!.N;
      if (!ok) return reply(400, { __type: "com.amazonaws.dynamodb.v20120810#ConditionalCheckFailedException" });
      item = body.Item as typeof item;
      return reply(200, {});
    }
    return reply(400, { __type: "UnknownOperation" });
  };
  return {
    call,
    get version() {
      return item ? Number(item.version!.N) : 0;
    },
    /** Next PutItem sees someone else's write land first. */
    raceNextWrite(state: unknown) {
      interfere = () => {
        item = { pk: { S: "portal" }, version: { N: String(Number(item?.version?.N ?? 0) + 1) }, state: { B: encodeState(state) } };
      };
    },
  };
}
