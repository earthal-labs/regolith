// Sign-in with any OpenID Connect provider: authorization code flow with PKCE, in the browser, no client secret.
// Cognito (the stack's default), Keycloak, Clerk, Auth0, Entra ID and Okta all speak it. The provider is found from
// its issuer URL (/.well-known/openid-configuration), so swapping providers is a stack parameter, not a code change.
//
// TODO(regolith-ui#52): this adapter is generic (any Portolan app could use it); move it to the library as an
// `/oidc` entry next to `/clerk`, then import it from there.
import type { AuthAdapter, AuthUser } from "@earthal-labs/regolith-ui";
import { useCallback, useEffect, useMemo, useState } from "react";

export interface OidcSettings {
  issuer: string;
  clientId: string;
  /** Space-separated. Default "openid profile email". */
  scopes?: string;
  /** Claim that marks an admin, dotted for nested claims ("realm_access.roles"). */
  adminClaim?: string;
  adminValue?: string;
  /** Where the provider sends people back to. Default: this page without its query or hash. */
  redirectUri?: string;
}

interface Discovery {
  authorization_endpoint: string;
  token_endpoint: string;
  end_session_endpoint?: string;
}

interface Session {
  accessToken: string;
  idToken?: string;
  refreshToken?: string;
  expiresAt: number;
  claims: Record<string, unknown>;
}

const STORE = "regolith.oidc";
const PENDING = "regolith.oidc.pending";

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

function randomString(bytes = 32): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

async function challengeOf(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/** The claims of a JWT, unchecked. Only for showing who is signed in: the API checks the signature. */
export function decodeClaims(jwt: string | undefined): Record<string, unknown> {
  try {
    const part = jwt!.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(escape(atob(part)))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Does the claim hold the value? Same rule as the API (infra/lambda/api/oidc.mjs). */
export function claimHas(claims: Record<string, unknown>, path: string | undefined, value: string | undefined): boolean {
  if (!path) return true;
  const v =
    path in claims
      ? claims[path]
      : path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), claims);
  if (Array.isArray(v)) return v.map(String).includes(value ?? "");
  if (typeof v === "string") return v === value || v.split(/[\s,]+/).includes(value ?? "");
  return false;
}

const discoveries = new Map<string, Promise<Discovery>>();
function discover(issuer: string): Promise<Discovery> {
  const key = issuer.replace(/\/+$/, "");
  let d = discoveries.get(key);
  if (!d) {
    d = fetch(`${key}/.well-known/openid-configuration`).then((r) => {
      if (!r.ok) throw new Error(`The sign-in provider did not answer (${r.status})`);
      return r.json() as Promise<Discovery>;
    });
    discoveries.set(key, d);
  }
  return d;
}

function readSession(): Session | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(STORE) ?? "null") as Session | null;
    return s && s.expiresAt > Date.now() ? s : null;
  } catch {
    return null;
  }
}

function saveSession(tokens: { access_token: string; id_token?: string; refresh_token?: string; expires_in?: number }): Session {
  const claims = { ...decodeClaims(tokens.access_token), ...decodeClaims(tokens.id_token) };
  const session = {
    accessToken: tokens.access_token,
    idToken: tokens.id_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000 - 60_000,
    claims,
  };
  // Session storage: the tab's own, gone when it closes. Tokens never go in localStorage or a cookie here.
  sessionStorage.setItem(STORE, JSON.stringify(session));
  return session;
}

function defaultRedirect(): string {
  const u = new URL(location.href);
  u.search = "";
  u.hash = "";
  return u.href;
}

async function tokenRequest(settings: OidcSettings, body: Record<string, string>) {
  const { token_endpoint } = await discover(settings.issuer);
  const res = await fetch(token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: settings.clientId, ...body }),
  });
  if (!res.ok) throw new Error(`Sign-in failed (${res.status})`);
  return (await res.json()) as { access_token: string; id_token?: string; refresh_token?: string; expires_in?: number };
}

export async function signIn(settings: OidcSettings): Promise<void> {
  const { authorization_endpoint } = await discover(settings.issuer);
  const verifier = randomString(48);
  const state = randomString(16);
  sessionStorage.setItem(PENDING, JSON.stringify({ verifier, state, back: location.hash }));
  const url = new URL(authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: settings.clientId,
    redirect_uri: settings.redirectUri ?? defaultRedirect(),
    scope: settings.scopes || "openid profile email",
    state,
    code_challenge: await challengeOf(verifier),
    code_challenge_method: "S256",
  }).toString();
  location.assign(url.href);
}

/** Finishes a sign-in when the provider has sent the person back with ?code=. Returns the session, if any. */
export async function completeSignIn(settings: OidcSettings): Promise<Session | null> {
  const params = new URLSearchParams(location.search);
  const code = params.get("code");
  const error = params.get("error");
  if (!code && !error) return readSession();
  const pending = JSON.parse(sessionStorage.getItem(PENDING) ?? "null") as { verifier: string; state: string; back: string } | null;
  sessionStorage.removeItem(PENDING);
  history.replaceState(null, "", defaultRedirect() + (pending?.back ?? ""));
  if (error) throw new Error(params.get("error_description") ?? error);
  if (!pending || params.get("state") !== pending.state) throw new Error("The sign-in reply didn't match this tab's request. Try again.");
  return saveSession(
    await tokenRequest(settings, {
      grant_type: "authorization_code",
      code: code!,
      code_verifier: pending.verifier,
      redirect_uri: settings.redirectUri ?? defaultRedirect(),
    }),
  );
}

export async function signOut(settings: OidcSettings, idToken?: string): Promise<void> {
  sessionStorage.removeItem(STORE);
  const d = await discover(settings.issuer).catch(() => null);
  const back = settings.redirectUri ?? defaultRedirect();
  if (d?.end_session_endpoint) {
    const u = new URL(d.end_session_endpoint);
    u.search = new URLSearchParams({ client_id: settings.clientId, post_logout_redirect_uri: back, ...(idToken ? { id_token_hint: idToken } : {}) }).toString();
    location.assign(u.href);
  } else if (settings.issuer.includes("cognito-idp.")) {
    // Cognito has no end_session_endpoint in its discovery document; its logout lives beside /oauth2/authorize.
    const authorize = (await discover(settings.issuer)).authorization_endpoint;
    const u = new URL("/logout", authorize);
    u.search = new URLSearchParams({ client_id: settings.clientId, logout_uri: back }).toString();
    location.assign(u.href);
  } else {
    location.reload();
  }
}

function userOf(claims: Record<string, unknown>, settings: OidcSettings): AuthUser {
  const str = (k: string) => (typeof claims[k] === "string" ? (claims[k] as string) : undefined);
  const name =
    str("name") ?? ([str("given_name"), str("family_name")].filter(Boolean).join(" ") || str("preferred_username") || str("email") || str("cognito:username"));
  return {
    id: str("sub") ?? "",
    name: name || undefined,
    email: str("email"),
    imageUrl: str("picture"),
    roles: claimHas(claims, settings.adminClaim, settings.adminValue) ? ["admin"] : [],
  };
}

/** An AuthAdapter (regolith-ui's sign-in interface) backed by any OIDC provider. */
export function useOidcAdapter(settings: OidcSettings | null): AuthAdapter & { error: string | null } {
  const [session, setSession] = useState<Session | null>(null);
  const [status, setStatus] = useState<AuthAdapter["status"]>("loading");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!settings) {
      setStatus("signed-out");
      return;
    }
    let live = true;
    completeSignIn(settings)
      .then((s) => {
        if (!live) return;
        setSession(s);
        setStatus(s ? "signed-in" : "signed-out");
      })
      .catch((e: Error) => {
        if (!live) return;
        setError(e.message);
        setStatus("signed-out");
      });
    return () => {
      live = false;
    };
  }, [settings]);

  const getToken = useCallback(async () => {
    if (!settings) return null;
    const s = readSession();
    if (s) return s.accessToken;
    // Expired: use the refresh token if the provider gave one, else the person signs in again.
    if (session?.refreshToken) {
      try {
        const next = saveSession({
          refresh_token: session.refreshToken,
          ...(await tokenRequest(settings, { grant_type: "refresh_token", refresh_token: session.refreshToken })),
        });
        setSession(next);
        return next.accessToken;
      } catch {
        // fall through
      }
    }
    setSession(null);
    setStatus("signed-out");
    return null;
  }, [settings, session]);

  return useMemo(
    () => ({
      status,
      error,
      user: session && settings ? userOf(session.claims, settings) : null,
      signIn: () => void (settings && signIn(settings).catch((e: Error) => setError(e.message))),
      signOut: () => void (settings && signOut(settings, session?.idToken)),
      getToken,
    }),
    [status, error, session, settings, getToken],
  );
}
