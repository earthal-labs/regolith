// Item details (PATCH /api/portal/items/:id/details): an owner or administrator changes a dataset's title, summary,
// description, terms of use, acknowledgements, tags and licence from its item page. The portal engine decides who may
// (canEditItemDetails); this file finds the dataset's collection.json in the catalog bucket, writes the details into it
// with the library's applyItemDetails, keeps its link title in the parent catalog in step, and clears CloudFront's copy.
// The catalog bucket is versioned, so every earlier version of the file can be restored.
import { posix } from "node:path";
import { applyItemDetails } from "@earthal-labs/regolith-ui/core";

/** At most this many catalog documents are read looking for a dataset, so a deep or looping catalog can't run on. */
const MAX_DOCS = 400;

export class CatalogEditError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {{ getCatalogJson(key: string): Promise<any>, putCatalogJson(key: string, doc: unknown): Promise<void>, invalidate(paths: string[]): Promise<void> }} aws
 * @param {{ prefix: string, now?: () => Date }} options
 */
export function createCatalogEditor(aws, { prefix, now = () => new Date() }) {
  const root = `${prefix}/catalog.json`;

  /** Walks the catalog's child links to the collection with this id: its key, and the parent that links it. */
  async function find(id) {
    const queue = [{ key: root, parent: null }];
    const seen = new Set();
    while (queue.length && seen.size < MAX_DOCS) {
      const { key, parent } = queue.shift();
      if (seen.has(key)) continue;
      seen.add(key);
      const doc = await aws.getCatalogJson(key);
      if (!doc || typeof doc !== "object") continue;
      if (doc.type === "Collection" && doc.id === id) return { key, doc, parent };
      for (const link of Array.isArray(doc.links) ? doc.links : []) {
        if (link?.rel !== "child" || typeof link.href !== "string" || /^[a-z][a-z0-9+.-]*:|^\//i.test(link.href)) continue;
        const child = posix.normalize(posix.join(posix.dirname(key), link.href));
        // Only documents inside the catalog's own folder.
        if (child.startsWith(`${prefix}/`) && child.endsWith(".json")) queue.push({ key: child, parent: { key, doc, href: link.href } });
      }
    }
    return null;
  }

  return {
    /** Writes the cleaned details into the dataset's collection. Throws CatalogEditError 404 when there is no such dataset. */
    async update(id, details) {
      const found = await find(id);
      if (!found) throw new CatalogEditError(404, "That dataset isn't in the catalog.");
      const next = applyItemDetails(found.doc, details, now().toISOString());
      await aws.putCatalogJson(found.key, next);
      const paths = [`/${found.key}`];
      // The parent's link to it carries the title that lists show before they open the collection.
      if (found.parent && typeof details.title === "string" && details.title !== found.doc.title) {
        const parent = found.parent.doc;
        let changed = false;
        for (const link of parent.links ?? []) {
          if (link?.rel === "child" && link.href === found.parent.href && "title" in link) {
            link.title = next.title;
            changed = true;
          }
        }
        if (changed) {
          await aws.putCatalogJson(found.parent.key, parent);
          paths.push(`/${found.parent.key}`);
        }
      }
      await aws.invalidate(paths);
      return next;
    },
  };
}
