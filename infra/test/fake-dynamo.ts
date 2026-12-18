import * as storeModule from "../lambda/api/portal-store.mjs";

export type Call = (target: string, body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
const encodeState = storeModule.encodeState as unknown as (s: unknown) => string;

/** A DynamoDB that keeps one item and honours the two condition expressions the store uses. */
export function fakeDynamo() {
  let item: Record<string, { N?: string; B?: string; S?: string }> | null = null;
  const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });
  let interfere: (() => void) | null = null;
  // The activity archive's table: items by month, then sort key.
  const archive: { month: string; sk: string; entry: string; expires?: string }[] = [];
  // Other items in the portal table (access tokens), by pk.
  const others = new Map<string, Record<string, unknown>>();
  const otherKey = (body: Record<string, unknown>) => {
    const pk = ((body.Key ?? body.Item) as { pk?: { S?: string } } | undefined)?.pk?.S;
    return pk && pk !== "portal" ? pk : null;
  };
  const call: Call = async (target, body) => {
    const other = otherKey(body);
    if (other) {
      if (target === "GetItem") return reply(200, others.has(other) ? { Item: others.get(other) } : {});
      if (target === "PutItem") return (others.set(other, body.Item as Record<string, unknown>), reply(200, {}));
      if (target === "DeleteItem") return (others.delete(other), reply(200, {}));
    }
    if (target === "BatchWriteItem") {
      for (const items of Object.values(body.RequestItems as Record<string, { PutRequest: { Item: Record<string, { S?: string; N?: string }> } }[]>))
        for (const { PutRequest } of items)
          archive.push({ month: PutRequest.Item.month!.S!, sk: PutRequest.Item.sk!.S!, entry: PutRequest.Item.entry!.S!, expires: PutRequest.Item.expires?.N });
      return reply(200, { UnprocessedItems: {} });
    }
    if (target === "Query") {
      const v = body.ExpressionAttributeValues as Record<string, { S: string }>;
      const found = archive
        .filter((a) => a.month === v[":m"]!.S && a.sk >= v[":from"]!.S)
        .sort((a, b) => (a.sk < b.sk ? 1 : -1))
        .map((a) => ({ entry: { S: a.entry } }));
      return reply(200, { Items: found });
    }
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
    archive,
    others,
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
