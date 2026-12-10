import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import * as storeModule from "../lambda/api/portal-store.mjs";

type Call = (target: string, body: Record<string, unknown>) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;
interface Store {
  load(): Promise<{ state: unknown; version: number }>;
  update(
    change: (s: unknown) => Promise<{ state: unknown; result?: unknown; changed: boolean }> | { state: unknown; result?: unknown; changed: boolean },
  ): Promise<unknown>;
}
const createPortalStore = storeModule.createPortalStore as unknown as (o: { call: Call; table: string; empty: () => unknown }) => Store;
const encodeState = storeModule.encodeState as unknown as (s: unknown) => string;
const MAX = storeModule.MAX_STORED_BYTES as unknown as number;

/** A DynamoDB that keeps one item and honours the two condition expressions the store uses. */
function fakeDynamo() {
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

describe("portal store", () => {
  const empty = () => ({ version: 1, users: [] as string[] });

  it("starts empty, saves, and reads back what it saved", async () => {
    const db = fakeDynamo();
    const store = createPortalStore({ call: db.call, table: "t", empty });
    expect(await store.load()).toEqual({ state: empty(), version: 0 });
    await store.update((s) => ({ state: { ...(s as object), users: ["a"] }, changed: true }));
    expect(await store.load()).toEqual({ state: { version: 1, users: ["a"] }, version: 1 });
    expect(db.version).toBe(1);
  });

  it("writes nothing when nothing changed", async () => {
    const db = fakeDynamo();
    const store = createPortalStore({ call: db.call, table: "t", empty });
    expect(await store.update((s) => ({ state: s, result: "read only", changed: false }))).toBe("read only");
    expect(db.version).toBe(0);
  });

  it("never overwrites a write that landed in between: it re-reads and applies the change again", async () => {
    const db = fakeDynamo();
    const store = createPortalStore({ call: db.call, table: "t", empty });
    await store.update(() => ({ state: { version: 1, users: ["a"] }, changed: true }));
    db.raceNextWrite({ version: 1, users: ["a", "b"] });
    await store.update((s) => ({ state: { ...(s as { users: string[] }), users: [...(s as { users: string[] }).users, "c"] }, changed: true }));
    expect((await store.load()).state).toEqual({ version: 1, users: ["a", "b", "c"] });
  });

  it("refuses a portal too big for one item with a message a person can act on", () => {
    // Random text doesn't compress, so this is past the limit once gzipped.
    const big = { users: Array.from({ length: MAX / 16 }, () => randomBytes(24).toString("base64")) };
    expect(() => encodeState(big)).toThrow(/grown past what one stack can store/);
    expect(() => encodeState({ users: ["small"] })).not.toThrow();
  });
});
