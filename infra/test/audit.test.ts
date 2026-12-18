import { describe, expect, it } from "vitest";
import * as auditModule from "../lambda/api/audit.mjs";

type Entry = { at: string; action: string; target?: { id: string } };
const { newEntries, monthsBetween, mergeActivity } = auditModule as unknown as {
  newEntries: (a: { activity?: Entry[] }, b: { activity?: Entry[] }) => Entry[];
  monthsBetween: (since: string, until: Date) => string[];
  mergeActivity: (kept: Entry[], archived: Entry[]) => Entry[];
};
const e = (n: number): Entry => ({ at: `2026-12-${String(n).padStart(2, "0")}T00:00:00.000Z`, action: "item.edit", target: { id: `i${n}` } });

describe("activity archive", () => {
  it("finds the entries a save added, also when the log dropped its oldest", () => {
    expect(newEntries({}, { activity: [e(1)] })).toEqual([e(1)]);
    expect(newEntries({ activity: [e(1), e(2)] }, { activity: [e(1), e(2), e(3)] })).toEqual([e(3)]);
    expect(newEntries({ activity: [e(1), e(2)] }, { activity: [e(2), e(3), e(4)] })).toEqual([e(3), e(4)]);
    expect(newEntries({ activity: [e(1)] }, { activity: [e(1)] })).toEqual([]);
  });

  it("lists the months to read, newest first, across a year end", () => {
    expect(monthsBetween("2025-11-20T00:00:00Z", new Date("2026-01-05T00:00:00Z"))).toEqual(["2026-01", "2025-12", "2025-11"]);
  });

  it("gives each entry its removal time when a retention is set", async () => {
    const sent: { RequestItems: Record<string, { PutRequest: { Item: { expires?: { N: string } } } }[]> }[] = [];
    const { createAuditLog } = auditModule as unknown as {
      createAuditLog: (o: unknown) => { write: (e: Entry[]) => Promise<void> };
    };
    const call = async (_t: string, body: (typeof sent)[number]) => (sent.push(body), { ok: true, status: 200, json: async () => ({}) });
    await createAuditLog({ call, table: "audit", retentionDays: 2 }).write([e(1)]);
    expect(sent[0]!.RequestItems.audit![0]!.PutRequest.Item.expires!.N).toBe(String(Date.parse(e(1).at) / 1000 + 2 * 86_400));
  });

  it("merges the archive with the portal's copy without doubles, newest first", () => {
    expect(mergeActivity([e(3), e(2)], [e(3), e(2), e(1)])).toEqual([e(3), e(2), e(1)]);
  });
});
