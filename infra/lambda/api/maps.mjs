// Saved web maps at /api/maps (regolith-ui's docs/webmap-api.md). A map document lives in the work bucket at
// maps/<id>.json; who may see and change it is the portal's sharing, the same as a dataset's: every map is recorded
// with engine.addItem when it is created, so the Share dialog, groups, featured content and My content all work on it.
//
// Nothing private leaks: a map is listed or returned only when the portal says the caller may see it, an unrecorded
// document is never served, and a map never names a layer the caller can't see.
import { randomUUID } from "node:crypto";
import { checkWebMap } from "@earthal-labs/regolith-ui/core";

export const MAP_ID_RE = /^map-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_LIST = 500;

export class MapsError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const NOT_FOUND = "That map doesn't exist or isn't shared with you.";
const keyOf = (id) => `maps/${id}.json`;

/**
 * @param {{ portal: { run: Function, view: Function }, aws: { getJson: Function, putJson: Function, deleteJson: Function },
 *   newId?: () => string, now?: () => Date }} options
 */
export function createMaps({ portal, aws, newId = () => `map-${randomUUID()}`, now = () => new Date() }) {
  /** What the caller receives: the owner's public name, whether they may edit, and only the layers they may see. */
  function present(engine, doc) {
    const state = engine.toState();
    const owner = state.users.find((u) => u.id === doc.owner);
    return {
      id: doc.id,
      map: { ...doc.map, layers: doc.map.layers.filter((l) => engine.canSeeItem(l.collection)) },
      owner: owner ? { id: owner.id, ...(owner.name ? { name: owner.name } : {}), ...(owner.imageUrl ? { imageUrl: owner.imageUrl } : {}) } : { id: doc.owner },
      created: doc.created,
      updated: doc.updated,
      revision: doc.revision,
      canEdit: engine.canEditItem(doc.id),
    };
  }
  /** A map the caller may see: recorded with the portal (an unrecorded item would count as public) and shared with them. */
  const visible = (engine, id) => MAP_ID_RE.test(id) && Object.hasOwn(engine.toState().items, id) && engine.canSeeItem(id);
  /** The map to save, with layers the saver can't see left out. */
  function clean(engine, body) {
    const checked = checkWebMap(body?.map);
    if (checked.error) throw new MapsError(400, checked.error);
    return { ...checked.map, layers: checked.map.layers.filter((l) => engine.canSeeItem(l.collection)) };
  }
  async function member(claims) {
    if (!claims) throw new MapsError(401, "Sign in to save maps.");
    const out = await portal.view(claims, (e) => e);
    if (!out.member) throw new MapsError(401, "You're signed in, but not a member of this organization. Ask an administrator to invite you.");
    return out.value;
  }

  return {
    async list(claims) {
      const { value: engine } = await portal.view(claims, (e) => e);
      const ids = Object.keys(engine.toState().items)
        .filter((id) => visible(engine, id))
        .slice(0, MAX_LIST);
      const docs = await Promise.all(ids.map((id) => aws.getJson(keyOf(id))));
      return docs
        .filter((d) => d && d.id && d.map)
        .map((d) => present(engine, d))
        .sort((a, b) => String(b.updated).localeCompare(String(a.updated)));
    },

    async get(claims, id) {
      const { value: engine } = await portal.view(claims, (e) => e);
      if (!visible(engine, id)) throw new MapsError(404, NOT_FOUND);
      const doc = await aws.getJson(keyOf(id));
      if (!doc) throw new MapsError(404, NOT_FOUND);
      return present(engine, doc);
    },

    async create(claims, body) {
      const engine = await member(claims);
      const map = clean(engine, body);
      const id = newId();
      // Sharing first: a document without a sharing record would count as public, so it never exists without one.
      const { member: who, value: sharing } = await portal.run(claims, (e) => e.addItem(id));
      if (!who) throw new MapsError(401, "Sign in to save maps.");
      const at = now().toISOString();
      const doc = { id, map, owner: sharing.owner, created: at, updated: at, revision: 1 };
      await aws.putJson(keyOf(id), doc);
      return present((await portal.view(claims, (e) => e)).value, doc);
    },

    async update(claims, id, body) {
      const engine = await member(claims);
      if (!visible(engine, id)) throw new MapsError(404, NOT_FOUND);
      if (!engine.canEditItem(id)) throw new MapsError(403, "Only the map's owner or an administrator can save over it. Save a copy instead.");
      const map = clean(engine, body);
      const old = await aws.getJson(keyOf(id));
      if (!old) throw new MapsError(404, NOT_FOUND);
      if (body.revision !== undefined && body.revision !== old.revision) {
        throw new MapsError(409, "Someone saved this map after you opened it. Save a copy, or reopen it to see their changes.");
      }
      // Layers the saver can't see stay in the map: someone with wider access put them there.
      const hidden = old.map.layers.filter((l) => !engine.canSeeItem(l.collection));
      const doc = { ...old, map: { ...map, layers: [...hidden, ...map.layers] }, updated: now().toISOString(), revision: (old.revision ?? 0) + 1 };
      await aws.putJson(keyOf(id), doc);
      return present(engine, doc);
    },

    async remove(claims, id) {
      const engine = await member(claims);
      if (!visible(engine, id)) throw new MapsError(404, NOT_FOUND);
      if (!engine.canEditItem(id)) throw new MapsError(403, "Only the map's owner or an administrator can delete it.");
      // The document goes first: sharing removed before it would leave a document that counts as public.
      await aws.deleteJson(keyOf(id));
      await portal.run(claims, (e) => e.removeItem(id));
    },
  };
}

const RANK = { private: 0, org: 1, public: 2 };

/**
 * A web map is shared all or nothing: everyone who may open it must see every layer. The layers of `doc` that `sharing`
 * (the map's new access and groups) would show to people who can't see them, with how widely each is shared now.
 * A layer with no portal record is public.
 */
export function narrowerLayers(engine, doc, sharing) {
  const items = engine.toState().items;
  const out = [];
  const seen = new Set();
  for (const layer of doc?.map?.layers ?? []) {
    const id = layer?.collection;
    if (typeof id !== "string" || seen.has(id) || !Object.hasOwn(items, id)) continue;
    seen.add(id);
    const it = items[id];
    const access = it.access ?? "private";
    const groups = Array.isArray(it.groups) ? it.groups : [];
    const enough =
      RANK[access] >= RANK[sharing.access] ||
      (sharing.access === "private" && (RANK[access] >= RANK.org || (sharing.groups ?? []).every((g) => groups.includes(g))));
    if (!enough) out.push({ id, ...(typeof layer.title === "string" && layer.title ? { title: layer.title } : {}), access });
  }
  return out;
}

/** Shares each of those layers at least as widely as the map (the engine refuses one the caller may not change). */
export async function widenLayers(engine, layers, sharing) {
  for (const { id } of layers) {
    const it = engine.toState().items[id];
    const access = RANK[it.access] >= RANK[sharing.access] ? it.access : sharing.access;
    const groups = [...new Set([...(it.groups ?? []), ...(access === "private" ? (sharing.groups ?? []) : [])])];
    await engine.setSharing(id, { access, groups });
  }
}
