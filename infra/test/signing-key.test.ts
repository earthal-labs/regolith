import { createPrivateKey, createPublicKey, createSign, createVerify } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const { handle } = require("../lib/signing_key.cjs") as {
  handle: (event: Record<string, unknown>, params: Record<string, (x: never) => Promise<unknown>>) => Promise<void>;
};

function fakeParams() {
  const store = new Map<string, string>();
  return {
    store,
    params: {
      get: async (name: string) => {
        if (!store.has(name)) throw Object.assign(new Error("missing"), { name: "ParameterNotFound" });
        return store.get(name)!;
      },
      put: async (input: { Name: string; Value: string; Type: string }) => {
        expect(input.Type).toBe("SecureString");
        store.set(input.Name, input.Value);
      },
      remove: async (name: string) => {
        if (!store.delete(name)) throw Object.assign(new Error("missing"), { name: "ParameterNotFound" });
      },
    },
  };
}

const event = (RequestType: string) => ({
  RequestType,
  ResponseURL: "https://cfn.example/response",
  StackId: "stack",
  RequestId: "r",
  LogicalResourceId: "Key",
  ResourceProperties: { ParameterName: "/regolith/test/cookie-signing-key" },
});

describe("cookie signing key", () => {
  const replies: { Status: string; Data: { PublicKey?: string }; PhysicalResourceId: string }[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    replies.push(JSON.parse(init.body));
    return new Response("");
  });
  afterEach(() => void (replies.length = 0));

  it("makes a key pair, keeps the private half in SSM and returns a public key that verifies its signatures", async () => {
    const { store, params } = fakeParams();
    await handle(event("Create"), params as never);
    expect(replies[0]!.Status).toBe("SUCCESS");
    const priv = store.get("/regolith/test/cookie-signing-key")!;
    const signature = createSign("RSA-SHA1").update("policy").sign(createPrivateKey(priv));
    expect(createVerify("RSA-SHA1").update("policy").verify(createPublicKey(replies[0]!.Data.PublicKey!), signature)).toBe(true);
    expect(replies[0]!.Data.PublicKey).not.toContain("PRIVATE");
  });

  it("keeps the same key on update, so cookies already issued stay valid", async () => {
    const { store, params } = fakeParams();
    await handle(event("Create"), params as never);
    const first = store.get("/regolith/test/cookie-signing-key");
    await handle(event("Update"), params as never);
    expect(store.get("/regolith/test/cookie-signing-key")).toBe(first);
    expect(replies[1]!.Data.PublicKey).toBe(replies[0]!.Data.PublicKey);
  });

  it("removes the private key on delete, and answers CloudFormation even when something fails", async () => {
    const { store, params } = fakeParams();
    await handle(event("Create"), params as never);
    await handle(event("Delete"), params as never);
    expect(store.size).toBe(0);
    await handle(event("Delete"), params as never); // already gone: still fine
    expect(replies.map((r) => r.Status)).toEqual(["SUCCESS", "SUCCESS", "SUCCESS"]);
    await handle(event("Create"), { ...params, put: async () => Promise.reject(new Error("AccessDenied")) } as never);
    expect(replies.at(-1)!.Status).toBe("FAILED");
  });
});
