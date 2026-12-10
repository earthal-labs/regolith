import { describe, expect, it } from "vitest";
import { catalogTitle, checkCatalog, loadConfig, pushCommand } from "./config";

const BASE = "https://d111.cloudfront.net/";
const json =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });
const status = (code: number) => async () => new Response(null, { status: code });

describe("loadConfig", () => {
  it("reads config.json and resolves the catalog URL against the page", async () => {
    const config = await loadConfig(BASE, json({ title: " Olympia data ", catalogUrl: "catalog/catalog.json", catalogBucket: "b" }));
    expect(config).toMatchObject({ title: "Olympia data", catalogUrl: "https://d111.cloudfront.net/catalog/catalog.json", catalogBucket: "b" });
  });

  it("falls back to defaults when config.json is missing", async () => {
    const config = await loadConfig(BASE, status(403));
    expect(config.catalogUrl).toBe("https://d111.cloudfront.net/catalog/catalog.json");
    expect(config.title).toBeUndefined();
  });

  it("falls back to defaults when the fetch throws or the JSON is bad", async () => {
    expect((await loadConfig(BASE, async () => Promise.reject(new Error("offline")))).catalogUrl).toMatch(/catalog\.json$/);
    expect((await loadConfig(BASE, async () => new Response("{nope"))).catalogUrl).toMatch(/catalog\.json$/);
  });

  it("keeps an absolute catalog URL and drops a blank title", async () => {
    const config = await loadConfig(BASE, json({ title: "  ", catalogUrl: "https://example.org/c/catalog.json" }));
    expect(config.catalogUrl).toBe("https://example.org/c/catalog.json");
    expect(config.title).toBeUndefined();
  });
});

describe("checkCatalog", () => {
  it("is ready when catalog.json answers", async () => {
    expect(await checkCatalog("x", status(200))).toBe("ready");
  });
  it("treats 403 and 404 as an empty stack", async () => {
    expect(await checkCatalog("x", status(403))).toBe("empty");
    expect(await checkCatalog("x", status(404))).toBe("empty");
  });
  it("reports other failures as unreachable", async () => {
    expect(await checkCatalog("x", status(502))).toBe("unreachable");
    expect(await checkCatalog("x", async () => Promise.reject(new Error("dns")))).toBe("unreachable");
  });
});

describe("pushCommand", () => {
  it("builds the Portolan push command from the bucket and prefix", () => {
    expect(pushCommand({ catalogUrl: "", catalogBucket: "my-bucket", catalogPrefix: "/catalog/" })).toBe("portolan push s3://my-bucket/catalog");
    expect(pushCommand({ catalogUrl: "", catalogBucket: "my-bucket" })).toBe("portolan push s3://my-bucket/catalog");
  });
  it("is undefined without a bucket", () => {
    expect(pushCommand({ catalogUrl: "" })).toBeUndefined();
  });
});

describe("catalogTitle", () => {
  const url = BASE + "catalog/catalog.json";
  it("returns the root catalog's trimmed title", async () => {
    expect(await catalogTitle(url, json({ type: "Catalog", title: " Weather demo " }))).toBe("Weather demo");
  });
  it("is undefined when the title is missing or blank, or the catalog can't be read", async () => {
    expect(await catalogTitle(url, json({ type: "Catalog" }))).toBeUndefined();
    expect(await catalogTitle(url, json({ title: "  " }))).toBeUndefined();
    expect(await catalogTitle(url, status(404))).toBeUndefined();
    expect(
      await catalogTitle(url, async () => {
        throw new TypeError("network");
      }),
    ).toBeUndefined();
  });
});
