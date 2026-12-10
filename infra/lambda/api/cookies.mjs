// CloudFront signed cookies for restricted datasets (docs/sharing.md). Each dataset a person may see gets its own
// set of three cookies with Path=/restricted/<id>/, whose policy allows only that dataset's files, so a cookie for one
// dataset never opens another. Cookies are short-lived: losing access takes effect within COOKIE_LIFETIME_S, and the
// viewer asks again before they run out.
import { createSign } from "node:crypto";

export const RESTRICTED_PREFIX = "restricted";
export const COOKIE_LIFETIME_S = 15 * 60;

/** CloudFront's URL-safe base64: + becomes -, = becomes _, / becomes ~. */
export function cloudfrontBase64(buf) {
  return Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/=/g, "_").replace(/\//g, "~");
}

/** The path a dataset's files live under, as CloudFront and the browser see it. */
export function restrictedPath(itemId) {
  return `/${RESTRICTED_PREFIX}/${itemId.split("/").map(encodeURIComponent).join("/")}/`;
}

/**
 * Set-Cookie header values that let the browser read the given restricted datasets until now + lifetime.
 * @param {{ itemIds: string[], host: string, keyPairId: string, privateKey: string, now?: Date, lifetime?: number }} options
 */
export function signedCookies({ itemIds, host, keyPairId, privateKey, now = new Date(), lifetime = COOKIE_LIFETIME_S }) {
  const expires = Math.floor(now.getTime() / 1000) + lifetime;
  const attrs = `Secure; HttpOnly; SameSite=Strict; Max-Age=${lifetime}`;
  return itemIds.flatMap((id) => {
    const path = restrictedPath(id);
    const policy = JSON.stringify({ Statement: [{ Resource: `https://${host}${path}*`, Condition: { DateLessThan: { "AWS:EpochTime": expires } } }] });
    const signature = createSign("RSA-SHA1").update(policy).sign(privateKey);
    return [
      `CloudFront-Policy=${cloudfrontBase64(policy)}; Path=${path}; ${attrs}`,
      `CloudFront-Signature=${cloudfrontBase64(signature)}; Path=${path}; ${attrs}`,
      `CloudFront-Key-Pair-Id=${keyPairId}; Path=${path}; ${attrs}`,
    ];
  });
}
