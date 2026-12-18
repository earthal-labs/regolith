// The activity archive: every activity entry the portal saves, kept for good in its own DynamoDB table (one item per
// entry, partitioned by month), so the Activity page and its export reach past the latest 300 the portal item keeps.
// Written after each portal save; best effort, so a failed write is logged and never undoes the change itself.

/** The most entries one answer carries (about 5 MB of JSON at the most, under Lambda's 6 MB reply limit). */
export const MAX_ARCHIVED = 20_000;

/** Entries `after` gained over `before`: the log only grows at its end, and drops its oldest past the cap. */
export function newEntries(before, after) {
  const old = before?.activity ?? [];
  const next = after?.activity ?? [];
  if (!old.length) return next.slice();
  const last = JSON.stringify(old[old.length - 1]);
  for (let i = next.length - 1; i >= 0; i--) if (JSON.stringify(next[i]) === last) return next.slice(i + 1);
  // The old end fell out of the cap in one save (300 new entries): all of it is new.
  return next.slice();
}

/** "2026-12" for an ISO time. */
const monthOf = (iso) => String(iso).slice(0, 7);

/** The months from `since` to `until`, newest first. */
export function monthsBetween(since, until) {
  const out = [];
  const end = new Date(until);
  let y = end.getUTCFullYear();
  let m = end.getUTCMonth();
  const first = monthOf(new Date(since).toISOString());
  for (let i = 0; i < 1200; i++) {
    const key = `${y}-${String(m + 1).padStart(2, "0")}`;
    out.push(key);
    if (key <= first) break;
    m -= 1;
    if (m < 0) {
      m = 11;
      y -= 1;
    }
  }
  return out;
}

/** One key per entry, so the archive and the portal's own copy can be merged without doubles. */
const entryKey = (a) => [a.at, a.action, a.actor?.id ?? "", a.target?.id ?? "", a.detail ?? ""].join("\u0000");

/** Both lists as one, newest first, each entry once. */
export function mergeActivity(kept, archived) {
  const seen = new Map();
  for (const a of [...archived, ...kept]) seen.set(entryKey(a), a);
  return [...seen.values()].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/**
 * @param {{ call: (target: string, body: object) => Promise<{ ok: boolean, status: number, json: () => Promise<any> }>, table: string,
 *   now?: () => Date, retentionDays?: number, random?: () => string }} options
 *   retentionDays: entries carry `expires` (DynamoDB's TTL) that many days after they happened; 0 keeps them.
 */
export function createAuditLog({ call, table, now = () => new Date(), retentionDays = 0, random = () => Math.random().toString(36).slice(2, 10) }) {
  return {
    /** Keeps these entries. Retries what DynamoDB leaves unprocessed a few times, then throws. */
    async write(entries) {
      for (let i = 0; i < entries.length; i += 25) {
        let items = entries.slice(i, i + 25).map((a) => ({
          PutRequest: {
            Item: {
              month: { S: monthOf(a.at) },
              sk: { S: `${a.at}#${random()}` },
              entry: { S: JSON.stringify(a) },
              ...(retentionDays > 0 ? { expires: { N: String(Math.floor(Date.parse(a.at) / 1000) + retentionDays * 86_400) } } : {}),
            },
          },
        }));
        for (let attempt = 0; items.length; attempt++) {
          if (attempt === 4) throw new Error(`Activity archive: ${items.length} entries not written`);
          const res = await call("BatchWriteItem", { RequestItems: { [table]: items } });
          const out = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(`Activity archive: ${out.__type ?? res.status}`);
          items = out.UnprocessedItems?.[table] ?? [];
        }
      }
    },
    /** Entries from `since` (an ISO time), newest first, at most `limit`. One query per month, so keep it to years. */
    async since(since, limit = MAX_ARCHIVED) {
      const from = new Date(since).toISOString();
      const out = [];
      for (const month of monthsBetween(from, now())) {
        let start;
        do {
          const res = await call("Query", {
            TableName: table,
            KeyConditionExpression: "#m = :m AND sk >= :from",
            ExpressionAttributeNames: { "#m": "month" },
            ExpressionAttributeValues: { ":m": { S: month }, ":from": { S: from } },
            ScanIndexForward: false,
            Limit: Math.min(1000, limit - out.length),
            ...(start ? { ExclusiveStartKey: start } : {}),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(`Activity archive: ${body.__type ?? res.status}`);
          for (const item of body.Items ?? []) {
            try {
              out.push(JSON.parse(item.entry.S));
            } catch {
              // a damaged item is skipped
            }
          }
          if (out.length >= limit) return out;
          start = body.LastEvaluatedKey;
        } while (start);
      }
      return out;
    },
  };
}
