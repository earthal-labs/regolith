// The stack's sign-in and the API behind the Map and Datasets pages: the portal (members, groups, sharing) at
// api/portal and saved web maps at api/maps. Without sign-in (SignIn=None) there is no portal, and the map list is the
// catalog's own maps only.
import { createHttpPortal, createHttpWebMaps, type AuthAdapter, type PortalAdapter, type PortalFeature, type WebMapAdapter } from "@earthal-labs/regolith-ui";
import { useOidcAdapter, type OidcSettings } from "@earthal-labs/regolith-ui/oidc";
import { useEffect, useMemo } from "react";
import type { ViewerConfig } from "./config";

export interface Backends {
  /** The stack's OIDC sign-in, with the last sign-in error. Undefined when the stack has no sign-in. */
  auth?: AuthAdapter & { error?: string | null };
  portal?: PortalAdapter;
  webMaps: WebMapAdapter;
  /** Catalog requests: this site's catalog documents go with the token (each person's list); the rest as they are. */
  catalogFetch: (url: string, init?: RequestInit) => Promise<Response>;
}

export function useBackends(config: ViewerConfig): Backends {
  const settings = useMemo<OidcSettings | null>(() => (config.auth?.issuer && config.auth.clientId ? { ...config.auth } : null), [config.auth]);
  const auth = useOidcAdapter(settings);
  const getToken = auth.getToken;
  // The catalog sets the cookies for protected datasets' files when it loads; they last 15 minutes, so ask again every
  // 10 while signed in (docs/sharing.md).
  useEffect(() => {
    if (!settings || auth.status !== "signed-in" || !getToken) return;
    const url = new URL(`${(config.api ?? "api").replace(/\/+$/, "")}/access`, document.baseURI).href;
    const refresh = async () => {
      const token = await getToken().catch(() => null);
      if (token) await fetch(url, { headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
    };
    const timer = setInterval(() => void refresh(), 10 * 60 * 1000);
    return () => clearInterval(timer);
  }, [settings, auth.status, getToken, config.api]);
  return useMemo(() => {
    const api = (path: string) => new URL(`${(config.api ?? "api").replace(/\/+$/, "")}/${path}`, document.baseURI).href;
    // The API reads the bearer token; signed out, maps are read as anyone (public maps only).
    const apiFetch = async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const token = settings && getToken ? await getToken().catch(() => null) : null;
      if (token) headers.set("authorization", `Bearer ${token}`);
      return fetch(url, { ...init, headers });
    };
    // Signing out also clears the cookies that open protected datasets' files, before the sign-in page takes over.
    const signOut = () => {
      void fetch(api("access"), { method: "DELETE", keepalive: true }).catch(() => undefined);
      auth.signOut();
    };
    return {
      auth: settings ? { ...auth, signOut } : undefined,
      portal: settings ? stackPortal(api, apiFetch) : undefined,
      webMaps: createHttpWebMaps({ baseUrl: api("maps"), fetch: apiFetch }),
      // This site's catalog documents are listed per person (docs/sharing.md), so they go with the token; nothing else
      // in the catalog (data files, other hosts) needs or gets it.
      catalogFetch: (url: string, init?: RequestInit) => (isOwnCatalogDocument(url) ? apiFetch(url, init) : fetch(url, init)),
    };
    // auth changes object on every status change; the adapters only need the token getter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings, getToken, config.api, auth.status]);
}

/** The optional portal routes this stack's API serves (regolith-ui docs/portal-api.md). */
const FEATURES: PortalFeature[] = [
  "settings",
  "roles",
  "activity",
  "delete",
  "history",
  "styles",
  "health",
  "usage",
  "owner",
  "thumbnail",
  "basemaps",
  "links",
  "tokens",
];

/**
 * The portal API, with Delete and Restore waiting for their job: the API starts a task that changes the dataset's
 * files, and the page should only move on once the catalog has changed.
 */
function stackPortal(api: (path: string) => string, apiFetch: (url: string, init?: RequestInit) => Promise<Response>): PortalAdapter {
  const base = createHttpPortal({ baseUrl: api("portal"), fetch: apiFetch, features: FEATURES });
  const finish = async (answer: unknown) => {
    const job = (answer as { job?: unknown } | undefined)?.job;
    if (typeof job !== "string") return;
    // A few minutes at most; the job goes on even if the page stops waiting.
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, i < 10 ? 1500 : 3000));
      const res = await apiFetch(api(`jobs/${encodeURIComponent(job)}`)).catch(() => null);
      if (!res?.ok) return;
      const status = (await res.json().catch(() => ({}))) as { state?: string; error?: string };
      if (status.state === "succeeded") return;
      if (status.state === "failed") throw new Error(status.error || "That didn't work. Try again in a minute.");
    }
  };
  return {
    ...base,
    deleteItem: async (id) => finish(await base.deleteItem!(id)),
    restoreItemVersion: async (id, version) => finish(await base.restoreItemVersion!(id, version)),
  };
}

/** A catalog.json on this site (the API answers it per person); never another host, which must not see the token. */
export function isOwnCatalogDocument(url: string, base = document.baseURI): boolean {
  try {
    const u = new URL(url, base);
    return u.origin === new URL(base).origin && /catalog\.json$/.test(u.pathname);
  } catch {
    return false;
  }
}
