import { describe, expect, it } from "vitest";
import { imageByDigest } from "../../scripts/lib/image.mjs";

const DIGEST = `sha256:${"a".repeat(64)}`;

function registry(manifests: Record<string, string>) {
  const asked: { url: string; headers?: Record<string, string> }[] = [];
  const fetchFn = (async (url: string, init?: { headers?: Record<string, string> }) => {
    asked.push({ url, headers: init?.headers });
    if (url.startsWith("https://ghcr.io/token")) return new Response(JSON.stringify({ token: "t" }));
    const tag = decodeURIComponent(url.split("/manifests/")[1] ?? "");
    const digest = manifests[tag];
    return digest ? new Response(null, { headers: { "docker-content-digest": digest } }) : new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchFn, asked };
}

describe("the worker image by digest", () => {
  it("names the image a tag points at by its digest", async () => {
    const { fetchFn, asked } = registry({ "v1.2.3": DIGEST });
    expect(await imageByDigest("v1.2.3", { fetchFn })).toBe(`ghcr.io/earthal-labs/regolith-ingest@${DIGEST}`);
    expect(asked[1]!.headers?.authorization).toBe("Bearer t");
    expect(asked[1]!.headers?.accept).toContain("application/vnd.oci.image.index.v1+json");
  });

  it("says when a tag isn't published, and refuses an answer with no digest", async () => {
    expect(await imageByDigest("v9.9.9", { fetchFn: registry({}).fetchFn })).toBeNull();
    await expect(imageByDigest("main", { fetchFn: registry({ main: "latest" }).fetchFn })).rejects.toThrow("no digest");
  });
});
