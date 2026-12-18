import { describe, expect, it } from "vitest";
import { isOwnCatalogDocument } from "./backends";

const BASE = "https://d111.cloudfront.net/";

describe("isOwnCatalogDocument", () => {
  it("sends the token only for this site's catalog documents", () => {
    expect(isOwnCatalogDocument("catalog/catalog.json", BASE)).toBe(true);
    expect(isOwnCatalogDocument("https://d111.cloudfront.net/catalog/weather/catalog.json", BASE)).toBe(true);
    expect(isOwnCatalogDocument("https://d111.cloudfront.net/catalog/weather/collection.json", BASE)).toBe(false);
    expect(isOwnCatalogDocument("https://d111.cloudfront.net/catalog/weather/data.parquet", BASE)).toBe(false);
    expect(isOwnCatalogDocument("https://example.org/catalog/catalog.json", BASE)).toBe(false);
  });
});
