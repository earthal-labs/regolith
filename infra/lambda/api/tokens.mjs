// Access tokens (Account > Access tokens): secrets a member makes for scripts and tools that can't sign in. Sent as
// `Authorization: Bearer rgl_pat_...`, a token acts as the member who made it, until it runs out, is revoked, or the
// member leaves or is removed (their tokens are deleted then). A token only ever matches the member it was made for:
// it never counts as a verified email, so it can't accept an invitation or join by email domain. Only a SHA-256 of
// each secret is kept, in the portal table next to the portal item: `token#<hash>` to check a request,
// `tokens#<userId>` to list one person's.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AuthError } from "./oidc.mjs";

export const TOKEN_PREFIX = "rgl_pat_";
export const MAX_TOKENS = 20;
export const MAX_TOKEN_DAYS = 365;

const hashOf = (secret) => createHash("sha256").update(secret).digest("hex");

export class TokenError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {{ call: (target: string, body: object) => Promise<{ ok: boolean, status: number, json: () => Promise<any> }>, table: string,
 *   now?: () => Date }} options
 */
export function createTokens({ call, table, now = () => new Date() }) {
  async function get(pk) {
    const res = await call("GetItem", { TableName: table, Key: { pk: { S: pk } }, ConsistentRead: true });
    const out = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Access tokens: ${out.__type ?? res.status}`);
    return out.Item?.doc?.S ? JSON.parse(out.Item.doc.S) : null;
  }
  async function put(pk, doc) {
    const res = await call("PutItem", { TableName: table, Item: { pk: { S: pk }, doc: { S: JSON.stringify(doc) } } });
    if (!res.ok) throw new Error(`Access tokens: ${(await res.json().catch(() => ({}))).__type ?? res.status}`);
  }
  async function remove(pk) {
    const res = await call("DeleteItem", { TableName: table, Key: { pk: { S: pk } } });
    if (!res.ok) throw new Error(`Access tokens: ${(await res.json().catch(() => ({}))).__type ?? res.status}`);
  }
  const listKey = (userId) => `tokens#${userId}`;
  const live = (list) => (list ?? []).filter((t) => Date.parse(t.expires) > now().getTime());
  const shown = ({ id, name, created, expires }) => ({ id, name, created, expires });

  return {
    /** The claims a token stands for, or AuthError. */
    async verify(secret) {
      const rec = await get(`token#${hashOf(secret)}`);
      if (!rec || Date.parse(rec.expires) <= now().getTime())
        throw new AuthError("That access token isn't valid any more. Make a new one on your Account page.");
      // Never a verified email: the portal then matches the member by id alone, and nobody once that member is gone.
      return { sub: rec.sub, email: rec.email, email_verified: false, name: rec.memberName, via: "token", tokenId: rec.id };
    },
    /** The member's tokens that haven't run out, without secrets. */
    async list(userId) {
      return live(await get(listKey(userId))).map(shown);
    },
    /** A new token for this member (claims as they signed in), lasting `days`. Answers it with its secret, once. */
    async create(member, claims, input) {
      const name = typeof input?.name === "string" ? input.name.trim().slice(0, 60) : "";
      const days = input?.days;
      if (!name) throw new TokenError(400, "Give the token a name.");
      if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) throw new TokenError(400, `A token lasts 1 to ${MAX_TOKEN_DAYS} days.`);
      const list = live(await get(listKey(member.id)));
      if (list.length >= MAX_TOKENS) throw new TokenError(409, `You have ${MAX_TOKENS} tokens. Revoke one first.`);
      const secret = TOKEN_PREFIX + randomBytes(32).toString("base64url");
      const hash = hashOf(secret);
      const at = now();
      const token = { id: randomUUID().slice(0, 8), name, created: at.toISOString(), expires: new Date(at.getTime() + days * 86_400_000).toISOString() };
      await put(`token#${hash}`, {
        ...token,
        userId: member.id,
        sub: String(claims.sub ?? ""),
        email: claims.email,
        memberName: member.name,
      });
      await put(listKey(member.id), [...list, { ...token, hash }]);
      return { ...token, token: secret };
    },
    /** Revokes one of the member's tokens; answers its name, or null when they have none by that id. */
    async revoke(userId, id) {
      const list = (await get(listKey(userId))) ?? [];
      const gone = list.find((t) => t.id === id);
      if (!gone) return null;
      await remove(`token#${gone.hash}`);
      await put(listKey(userId), live(list.filter((t) => t.id !== id)));
      return gone.name;
    },
    /** Deletes every token of a member who left or was removed, so none stays behind in the table. Answers how many. */
    async revokeAll(userId) {
      const list = (await get(listKey(userId))) ?? [];
      for (const t of list) await remove(`token#${t.hash}`);
      if (list.length) await remove(listKey(userId));
      return list.length;
    },
  };
}
