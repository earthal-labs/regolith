// Who finds a dataset (docs/sharing.md, "Who finds a dataset"). Every catalog.json under the catalog's folder is served
// by the API, not straight from the bucket, so each visitor gets the catalog as they may see it: a dataset shared with
// the organization or a group is left out for everyone else. The bucket keeps Portolan's own catalog untouched.
//
// This decides what is *listed*. The dataset's files stay where they are and open to anyone with a link to them, and
// the share dialog says so (ItemSharing.filesPublic). Protecting the files themselves is the restricted-data work.
import { posix } from "node:path";

/** Ids of the datasets the portal has a non-public sharing record for: the only ones a catalog may have to leave out. */
export function hiddenCandidates(state) {
  return Object.entries(state?.items ?? {})
    .filter(([, it]) => it && it.access !== "public")
    .map(([id]) => id);
}

/** Whether a request path is a catalog document this route answers: <prefix>/.../catalog.json, nothing outside it. */
export function catalogKeyOf(path, prefix) {
  const key = String(path ?? "").replace(/^\/+/, "");
  if (!key.startsWith(`${prefix}/`) || !key.endsWith("catalog.json")) return null;
  const normal = posix.normalize(key);
  return normal === key && !key.split("/").includes("..") ? key : null;
}

/**
 * The catalog document at `key`, without child links to collections `canSee` refuses. Child catalogs stay: each one is
 * filtered the same way when it is read. Children are opened only when this visitor has something to be kept from.
 *
 * @param {{ key: string, getJson: (key: string) => Promise<any>, canSee: (id: string) => boolean, candidates: string[] }} options
 */
export async function listedCatalog({ key, getJson, canSee, candidates }) {
  const doc = await getJson(key);
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.links)) return doc;
  const hidden = candidates.filter((id) => !canSee(id));
  if (!hidden.length) return doc;
  const hide = new Set(hidden);
  const dir = posix.dirname(key);
  const keep = await Promise.all(
    doc.links.map(async (link) => {
      if (link?.rel !== "child" || typeof link.href !== "string" || /^[a-z][a-z0-9+.-]*:|^\//i.test(link.href)) return true;
      // A collection's id isn't always its folder's name, so each child is opened to read it.
      const child = posix.normalize(posix.join(dir, link.href));
      if (!child.startsWith(`${dir.split("/")[0]}/`)) return true;
      // A read that fails fails the whole answer: better no catalog for a moment than one that lists a hidden dataset.
      const target = await getJson(child);
      return !(target?.type === "Collection" && hide.has(String(target.id ?? "")));
    }),
  );
  return { ...doc, links: doc.links.filter((_, i) => keep[i]) };
}
