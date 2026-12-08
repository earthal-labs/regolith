import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CATALOG_PREFIX } from "../lib/regolith-stack.ts";

// samples/daily-temperature is what docs/sample-catalog.md tells people to push. It must stay a valid, dated
// Portolan catalog that regolith-ui draws as a time series: two or more items with distinct datetimes, each with
// a COG in EPSG:3857 (the shape regolith-ui 0.2.0's time slider reads).
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../samples/daily-temperature");

type Link = { rel: string; href: string };
type Stac = {
  type: string;
  id: string;
  links: Link[];
  assets?: Record<string, { href: string; type?: string; roles?: string[] }>;
  properties?: Record<string, unknown>;
  extent?: { temporal: { interval: (string | null)[][] } };
};
const read = (path: string) => JSON.parse(readFileSync(path, "utf8")) as Stac;

/** Every STAC document reachable from catalog.json through child and item links. */
function walk(path: string, seen = new Map<string, Stac>()): Map<string, Stac> {
  if (seen.has(path)) return seen;
  const doc = read(path);
  seen.set(path, doc);
  for (const link of doc.links) {
    if (link.rel === "child" || link.rel === "item") walk(join(dirname(path), link.href), seen);
  }
  return seen;
}

describe("samples/daily-temperature", () => {
  const docs = walk(join(root, "catalog.json"));
  const items = [...docs.entries()].filter(([, d]) => d.type === "Feature");
  const collections = [...docs.values()].filter((d) => d.type === "Collection");

  it("has catalog.json at its root, so `portolan push s3://<bucket>/catalog` puts it where the viewer looks", () => {
    expect(read(join(root, "catalog.json")).type).toBe("Catalog");
    expect(CATALOG_PREFIX).toBe("catalog");
  });

  it("is one collection of three dated items", () => {
    expect(collections.map((c) => c.id)).toEqual(["daily-temperature"]);
    const times = items.map(([, i]) => i.properties!.datetime as string);
    expect(times).toHaveLength(3);
    expect(new Set(times).size).toBe(3);
    for (const t of times) expect(Number.isNaN(Date.parse(t))).toBe(false);
    expect(collections[0]!.extent!.temporal.interval[0]).toEqual([times.sort()[0], times.sort()[2]]);
  });

  it("gives every item a Cloud Optimized GeoTIFF in EPSG:3857 as its data", () => {
    for (const [, item] of items) {
      const data = item.assets!.data!;
      expect(data.roles).toContain("data");
      expect(data.type).toContain("profile=cloud-optimized");
      expect(item.properties!["proj:code"]).toBe("EPSG:3857");
    }
  });

  it("has no broken links or missing files", () => {
    for (const [path, doc] of docs) {
      for (const asset of Object.values(doc.assets ?? {})) expect(existsSync(join(dirname(path), asset.href)), `${path}: ${asset.href}`).toBe(true);
      for (const link of doc.links) {
        if (/^https?:/.test(link.href)) continue;
        expect(existsSync(join(dirname(path), link.href)), `${path}: ${link.rel} ${link.href}`).toBe(true);
      }
    }
  });
});
