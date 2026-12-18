// Where the portal keeps its members, groups, sharing and featured content: one item in an on-demand DynamoDB table,
// holding the whole portal state as gzipped JSON. One read answers any request, a write is checked against the
// version it read (two admins saving at once can't overwrite each other), and an idle portal costs nothing.
//
// One DynamoDB item holds at most 400 KB. Gzipped, that is tens of thousands of members with their groups and
// sharing. Past the guard below, writes refuse with a clear message instead of failing inside DynamoDB.
import { gunzipSync, gzipSync } from "node:zlib";

export const MAX_STORED_BYTES = 360_000;
const KEY = { pk: { S: "portal" } };

export class StoreError extends Error {
  constructor(message, status = 500) {
    super(message);
    this.status = status;
  }
}

export function encodeState(state) {
  const bytes = gzipSync(Buffer.from(JSON.stringify(state)));
  if (bytes.length > MAX_STORED_BYTES) {
    throw new StoreError("The portal has grown past what one stack can store (members, groups and sharing). Remove unused members or groups.", 507);
  }
  return bytes.toString("base64");
}

export function decodeState(b64) {
  return JSON.parse(gunzipSync(Buffer.from(b64, "base64")).toString("utf8"));
}

/**
 * @param {{ call: (target: string, body: object) => Promise<{ ok: boolean, status: number, json: () => Promise<any> }>, table: string,
 *   empty: () => object, onSaved?: (before: object, after: object) => unknown }} options
 *   call sends one DynamoDB JSON API request (X-Amz-Target DynamoDB_20120810.<target>). onSaved runs after each save.
 */
export function createPortalStore({ call, table, empty, onSaved }) {
  async function load() {
    const res = await call("GetItem", { TableName: table, Key: KEY, ConsistentRead: true });
    const out = await res.json();
    if (!res.ok) throw new StoreError(`Reading the portal failed (${out.__type ?? res.status}).`);
    if (!out.Item) return { state: empty(), version: 0 };
    return { state: decodeState(out.Item.state.B), version: Number(out.Item.version.N) };
  }

  async function save(state, version) {
    const body = {
      TableName: table,
      Item: { ...KEY, version: { N: String(version + 1) }, state: { B: encodeState(state) } },
      ...(version === 0
        ? { ConditionExpression: "attribute_not_exists(pk)" }
        : { ConditionExpression: "version = :v", ExpressionAttributeValues: { ":v": { N: String(version) } } }),
    };
    const res = await call("PutItem", body);
    if (res.ok) return true;
    const out = await res.json().catch(() => ({}));
    if (String(out.__type).endsWith("ConditionalCheckFailedException")) return false;
    throw new StoreError(`Saving the portal failed (${out.__type ?? res.status}).`);
  }

  return {
    load,
    /**
     * Runs change(state) on the latest state and saves what it returns, retrying when someone else saved in between.
     * change returns { state, result, changed }; nothing is written unless changed is true.
     */
    async update(change, attempts = 4) {
      for (let i = 0; i < attempts; i++) {
        const { state, version } = await load();
        const { state: next, result, changed } = await change(state);
        if (!changed) return result;
        if (await save(next, version)) {
          // After the save (the activity archive): its failure is logged, never the change's.
          if (onSaved) await Promise.resolve(onSaved(state, next)).catch((e) => console.error("after save", e));
          return result;
        }
      }
      throw new StoreError("Someone else is changing the portal right now. Try again.", 409);
    },
  };
}
