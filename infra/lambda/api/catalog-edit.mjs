// Item details (PATCH /api/portal/items/:id/details): an owner or administrator changes a dataset's title, summary,
// description, terms of use, acknowledgements, tags and licence from its item page. The portal engine decides who may
// (canEditItemDetails); this file finds the dataset's collection.json in the catalog bucket, writes the details into it
// with the library's applyItemDetails, keeps its link title in the parent catalog in step, and clears CloudFront's copy.
// The catalog bucket is versioned, so every earlier version of the file can be restored.
import { posix } from "node:path";
import { applyItemDetails, CATALOG_MAP_ID, webMapFromViewer } from "@earthal-labs/regolith-ui/core";

/** File endings for the picture types a thumbnail may be. */
const THUMBNAIL_EXT = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

/** At most this many catalog documents are read looking for a dataset, so a deep or looping catalog can't run on. */
const MAX_DOCS = 400;

export class CatalogEditError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {{ getCatalogJson(key: string): Promise<any>, putCatalogJson(key: string, doc: unknown): Promise<void>, putCatalogFile?(key: string, bytes: Uint8Array, contentType: string): Promise<void>, invalidate(paths: string[]): Promise<void> }} aws
 * @param {{ prefix: string, now?: () => Date, protectedKeys?: () => Promise<string[]> }} options
 */
export function createCatalogEditor(aws, { prefix, now = () => new Date(), protectedKeys = async () => [] }) {
  const root = `${prefix}/catalog.json`;

  /** Walks the catalog's child links to the collection with this id: its key, and the parent that links it. */
  async function find(id) {
    // Protected datasets aren't linked from the catalog any more: their collections are looked at directly.
    const queue = [{ key: root, parent: null }, ...(await protectedKeys()).map((key) => ({ key, parent: null }))];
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

  /**
   * The root catalog's own maps, as a list to change: "regolith:webmaps", or the map made from an older
   * "regolith:viewer" turned into one entry (id catalog-map), so editing or deleting it writes the list from then on.
   * The viewer settings themselves stay as they are.
   */
  async function catalogMaps() {
    const doc = await aws.getCatalogJson(root);
    if (!doc || typeof doc !== "object") return null;
    if (Array.isArray(doc["regolith:webmaps"])) return { doc, maps: doc["regolith:webmaps"] };
    const legacy = webMapFromViewer({
      id: String(doc.id ?? ""),
      title: typeof doc.title === "string" ? doc.title : "",
      url: "",
      catalogs: [],
      collections: [],
      raw: doc,
    });
    return { doc, maps: legacy ? [{ ...legacy, id: CATALOG_MAP_ID }] : [] };
  }

  /** A map the catalog publishes, by id: the root catalog, its list of maps and the entry's place in it, or null. */
  async function findMap(id) {
    const found = await catalogMaps();
    if (!found) return null;
    const index = found.maps.findIndex((m) => m && typeof m === "object" && m.id === id);
    return index < 0 ? null : { ...found, index };
  }

  /** The title, summary, description and tags of a catalog map, as item details give them. */
  function mapDetails(entry, details) {
    const next = { ...entry };
    if (typeof details.title === "string" && details.title.trim()) next.title = details.title.trim();
    for (const field of ["summary", "description"]) {
      if (!(field in details)) continue;
      const value = details[field];
      if (typeof value === "string" && value.trim()) next[field] = value.trim();
      else delete next[field];
    }
    if (Array.isArray(details.keywords)) next.tags = details.keywords.filter((k) => typeof k === "string" && k.trim()).map((k) => k.trim());
    return next;
  }

  return {
    /**
     * Where a dataset lives: its collection.json key and the key of the catalog that links it, or null. Jobs that
     * change a dataset's files (delete, restore) are given these, so the worker never walks the catalog itself.
     */
    async locate(id) {
      const found = await find(id);
      return found ? { key: found.key, parentKey: found.parent?.key ?? null, doc: found.doc } : null;
    },

    /**
     * Saves a named style into a dataset (POST /api/portal/items/:id/styles): the MapLibre style as
     * styles/<slug>.json beside its collection.json, listed as a Portolan style asset. The default one also becomes
     * regolith:symbology, so maps open with it, and the other style assets stop being "default".
     */
    async saveStyle(id, { title, symbology, default: isDefault = true, style }) {
      const found = await find(id);
      if (!found) throw new CatalogEditError(404, "That dataset isn't in the catalog.");
      const slug = styleSlug(title);
      const dir = posix.dirname(found.key);
      const doc = found.doc;
      const assets = doc.assets && typeof doc.assets === "object" ? doc.assets : {};
      const paths = [`/${found.key}`];
      const asset = {
        title,
        description: `Map style for ${doc.title || id}: the colours and symbols it is drawn with.`,
        type: "application/json",
        roles: isDefault ? ["style", "default"] : ["style"],
      };
      // Always a file: a MapLibre style (vector layers as drawn), with the symbology in its metadata. A raster's look is
      // the symbology alone, so its style file has no layers.
      const key = `${dir}/styles/${slug}.json`;
      const base = style && typeof style === "object" ? style : { version: 8, sources: {}, layers: [] };
      await aws.putCatalogJson(key, { ...base, name: title, metadata: { ...(base.metadata ?? {}), "regolith:symbology": symbology } });
      paths.push(`/${key}`);
      asset.href = `./styles/${slug}.json`;
      if (isDefault) {
        for (const a of Object.values(assets)) {
          if (Array.isArray(a?.roles) && a.roles.includes("style")) a.roles = a.roles.filter((r) => r !== "default");
        }
        doc["regolith:symbology"] = symbology;
      }
      doc.assets = { ...assets, [`style-${slug}`]: asset };
      doc.updated = now().toISOString();
      await aws.putCatalogJson(found.key, doc);
      await aws.invalidate(paths);
      return { asset: `style-${slug}` };
    },

    /**
     * A new picture for a dataset (PUT /api/portal/items/:id/thumbnail): saved as thumbnails/<time>.<ext> beside its
     * collection.json and listed as its only thumbnail asset, so a still or animated picture it had before stops
     * showing. Earlier pictures stay in the bucket (and its versions), unlisted.
     */
    async saveThumbnail(id, { contentType, bytes }) {
      const found = await find(id);
      if (!found) throw new CatalogEditError(404, "That dataset isn't in the catalog.");
      const ext = THUMBNAIL_EXT[contentType];
      if (!ext) throw new CatalogEditError(400, "Use a PNG, JPEG, WebP or GIF image.");
      const at = now();
      const name = `${at
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d+Z$/, "Z")}.${ext}`;
      const key = `${posix.dirname(found.key)}/thumbnails/${name}`;
      await aws.putCatalogFile(key, bytes, contentType);
      const doc = found.doc;
      const assets = doc.assets && typeof doc.assets === "object" ? doc.assets : {};
      const kept = Object.fromEntries(Object.entries(assets).filter(([, a]) => !(Array.isArray(a?.roles) && a.roles.includes("thumbnail"))));
      doc.assets = { ...kept, thumbnail: { href: `./thumbnails/${name}`, type: contentType, title: "Thumbnail", roles: ["thumbnail"] } };
      doc.updated = at.toISOString();
      await aws.putCatalogJson(found.key, doc);
      await aws.invalidate([`/${found.key}`]);
      return { asset: "thumbnail", href: `./thumbnails/${name}` };
    },

    /**
     * Takes a map the catalog publishes out of its list. Its layers stay. Returns the map's title, or null when no
     * catalog map has this id. (A map from "regolith:viewer" stays gone: the list it is written to is now empty of it.)
     */
    async deleteMap(id) {
      const map = await findMap(id);
      if (!map) return null;
      const title = typeof map.maps[map.index]?.title === "string" ? map.maps[map.index].title : id;
      await aws.putCatalogJson(root, { ...map.doc, "regolith:webmaps": map.maps.filter((_, i) => i !== map.index) });
      await aws.invalidate([`/${root}`]);
      return title;
    },

    /**
     * Writes the cleaned details into the dataset's collection, or into the entry of a map the catalog publishes.
     * Throws CatalogEditError 404 when there is neither.
     */
    async update(id, details) {
      const found = await find(id);
      if (!found) {
        const map = await findMap(id);
        if (!map) throw new CatalogEditError(404, "That item isn't in the catalog.");
        const maps = [...map.maps];
        maps[map.index] = { ...mapDetails(maps[map.index], details), updated: now().toISOString() };
        await aws.putCatalogJson(root, { ...map.doc, "regolith:webmaps": maps });
        await aws.invalidate([`/${root}`]);
        return maps[map.index];
      }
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

/** A style's file name from its title: lower case, a-z 0-9 and -, at most 48 characters. */
export function styleSlug(title) {
  return (
    String(title)
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/, "") || "style"
  );
}
