// Checks an OpenID Connect access or ID token against the provider's published keys.
// Works with any OIDC provider: Cognito (the stack's default), Keycloak, Clerk, Auth0, Entra ID, Okta, ...
// The provider is configured by its issuer URL and the client id of the Regolith app registered with it.
import { createPublicKey, verify as verifySignature } from "node:crypto";

const ALGORITHMS = { RS256: "RSA-SHA256", RS384: "RSA-SHA384", RS512: "RSA-SHA512", ES256: "SHA256", ES384: "SHA384", ES512: "SHA512" };
const CACHE_MS = 60 * 60 * 1000;
// A token naming a key we don't have makes us fetch the keys again (the provider may have rotated them), but at most
// this often: otherwise anyone could make every request cost two calls to the provider with made-up key ids.
const REFRESH_MIN_MS = 5 * 60 * 1000;
// The key type each algorithm needs. A key is never used for an algorithm of another family.
const KEY_TYPES = { RS: "RSA", ES: "EC" };

export class AuthError extends Error {
  constructor(message, status = 401) {
    super(message);
    this.status = status;
  }
}

const b64url = (s) => Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** Reads a claim by dotted path, e.g. "realm_access.roles" (Keycloak) or "cognito:groups" (Cognito). */
export function claimAt(claims, path) {
  if (!path) return undefined;
  if (path in claims) return claims[path];
  return path.split(".").reduce((v, k) => (v && typeof v === "object" ? v[k] : undefined), claims);
}

/** Does the claim hold the value? Lists, single values and space-separated strings ("scope") all count. */
export function claimHas(claims, path, value) {
  const v = claimAt(claims, path);
  if (Array.isArray(v)) return v.map(String).includes(value);
  if (typeof v === "string") return v === value || v.split(/[\s,]+/).includes(value);
  return v === true && (value === "true" || value === "");
}

export function createVerifier({ issuer, clientId, fetchFn = fetch, now = () => Date.now() }) {
  const iss = issuer.replace(/\/+$/, "");
  let keys = { at: 0, byKid: new Map() };
  let discovery = null;

  async function loadKeys(force = false) {
    const age = now() - keys.at;
    if (keys.byKid.size && (force ? age < REFRESH_MIN_MS : age < CACHE_MS)) return keys.byKid;
    const disco = await (await fetchFn(`${iss}/.well-known/openid-configuration`)).json();
    if (disco.issuer && disco.issuer.replace(/\/+$/, "") !== iss) throw new Error(`The provider says its issuer is ${disco.issuer}, not ${iss}`);
    discovery = disco;
    const jwks = await (await fetchFn(disco.jwks_uri)).json();
    keys = { at: now(), byKid: new Map((jwks.keys ?? []).map((k) => [k.kid, k])) };
    return keys.byKid;
  }

  /**
   * The provider's UserInfo for an access token, which is where providers put the email when the access token itself
   * doesn't carry it (Cognito never does). Only call it after verify() accepted the token; the answer must be about
   * the same subject, or it is ignored.
   */
  verify.userinfo = async function userinfo(token, sub) {
    if (!discovery) await loadKeys(true);
    if (!discovery?.userinfo_endpoint) return {};
    const res = await fetchFn(discovery.userinfo_endpoint, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
    if (!res.ok) return {};
    const info = await res.json().catch(() => ({}));
    if (String(info.sub ?? "") !== String(sub)) return {};
    const out = {};
    for (const k of ["email", "email_verified", "name", "given_name", "family_name", "preferred_username", "picture"])
      if (info[k] !== undefined) out[k] = info[k];
    return out;
  };
  return verify;

  /** Returns the token's claims, or throws AuthError. */
  async function verify(token) {
    const parts = typeof token === "string" ? token.split(".") : [];
    if (parts.length !== 3) throw new AuthError("Sign in to continue");
    let header, claims;
    try {
      header = JSON.parse(b64url(parts[0]).toString("utf8"));
      claims = JSON.parse(b64url(parts[1]).toString("utf8"));
    } catch {
      throw new AuthError("The sign-in token is not readable");
    }
    const algorithm = ALGORITHMS[header.alg];
    if (!algorithm) throw new AuthError("The sign-in token uses an algorithm Regolith does not accept");
    let jwk = (await loadKeys()).get(header.kid);
    if (!jwk) jwk = (await loadKeys(true)).get(header.kid); // the provider rotated its keys
    if (!jwk) throw new AuthError("The sign-in token was not signed by the configured provider");
    if (jwk.kty !== KEY_TYPES[header.alg.slice(0, 2)] || (jwk.alg && jwk.alg !== header.alg) || (jwk.use && jwk.use !== "sig"))
      throw new AuthError("The sign-in token's key doesn't match its algorithm");
    const key = createPublicKey({ key: jwk, format: "jwk" });
    const ok = verifySignature(
      algorithm,
      Buffer.from(`${parts[0]}.${parts[1]}`),
      header.alg.startsWith("ES") ? { key, dsaEncoding: "ieee-p1363" } : key,
      b64url(parts[2]),
    );
    if (!ok) throw new AuthError("The sign-in token's signature is not valid");

    const seconds = now() / 1000;
    if (String(claims.iss ?? "").replace(/\/+$/, "") !== iss) throw new AuthError("The sign-in token is from another provider");
    if (typeof claims.exp !== "number" || claims.exp < seconds - 60) throw new AuthError("Your sign-in has expired. Sign in again.");
    if (typeof claims.nbf === "number" && claims.nbf > seconds + 60) throw new AuthError("The sign-in token is not valid yet");
    // The token must be for this app. Providers say so differently: `aud` (ID tokens, Keycloak, Auth0, Entra),
    // `client_id` (Cognito access tokens) or `azp` (Keycloak, Clerk).
    const aud = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
    if (!(aud.includes(clientId) || claims.client_id === clientId || claims.azp === clientId)) throw new AuthError("The sign-in token is for another app");
    return claims;
  }
}
