// The Add Data worker image, named by digest. A tag can be moved to other bytes; a digest can't, so templates and
// deploys say exactly which image the worker runs (docs/security.md).

export const INGEST_REPOSITORY = "earthal-labs/regolith-ingest";
const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** `ghcr.io/<repository>@sha256:...` for a tag, or null when the registry doesn't have it. Throws when it can't be asked. */
export async function imageByDigest(tag, { repository = INGEST_REPOSITORY, fetchFn = fetch } = {}) {
  const tokenRes = await fetchFn(`https://ghcr.io/token?scope=repository:${repository}:pull`);
  if (!tokenRes.ok) throw new Error(`ghcr.io token: ${tokenRes.status}`);
  const { token } = await tokenRes.json();
  const res = await fetchFn(`https://ghcr.io/v2/${repository}/manifests/${encodeURIComponent(tag)}`, {
    method: "HEAD",
    headers: { authorization: `Bearer ${token}`, accept: ACCEPT },
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`ghcr.io manifest ${tag}: ${res.status}`);
  const digest = res.headers.get("docker-content-digest") ?? "";
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error(`ghcr.io manifest ${tag}: no digest`);
  return `ghcr.io/${repository}@${digest}`;
}
