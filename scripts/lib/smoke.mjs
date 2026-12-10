// Pure helpers for scripts/smoke.mjs, tested in infra/test/scripts.test.ts.

/** Same-origin scripts and stylesheets a built page loads, as absolute URLs. */
export function pageAssets(html, pageUrl) {
  const origin = new URL(pageUrl).origin;
  const urls = [];
  for (const m of html.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"[^>]*>/g)) {
    const tag = m[0];
    if (tag.startsWith("<link") && !/rel="(?:stylesheet|modulepreload|icon)"/.test(tag)) continue;
    const url = new URL(m[1], pageUrl);
    if (url.origin === origin) urls.push(url.href);
  }
  return urls;
}

/** An authorization request like the viewer's (code + PKCE), to ask the provider whether it accepts the redirect URL. */
export function authorizeUrl(endpoint, auth, redirectUri) {
  const url = new URL(endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", auth.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", auth.scopes || "openid email");
  url.searchParams.set("state", "smoke-test");
  url.searchParams.set("code_challenge", "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  url.searchParams.set("code_challenge_method", "S256");
  return url.href;
}

/**
 * What a page load did wrong. Uncaught errors, CSP blocks and other console errors count. "Failed to load resource" console
 * lines carry no URL, so those are judged from the responses instead (see `badResponse`).
 */
export function problemsFromBrowser(seen) {
  return seen
    .filter((e) => e.kind !== "console" || !/^Failed to load resource:/.test(e.text))
    .map((e) => (e.kind === "pageerror" ? `uncaught error: ${e.text}` : e.kind === "response" ? `request failed: ${e.text}` : `console error: ${e.text}`));
}

/**
 * Whether a same-origin response is a real failure. Expected ones: the API's 401 to a signed-out visitor, and 403/404 for
 * catalog files an empty stack doesn't have yet.
 */
export function badResponse(status, url, origin) {
  if (status < 400) return false;
  const u = new URL(url);
  if (u.origin !== origin) return false;
  if (status === 401 && u.pathname.startsWith("/api/")) return false;
  if ((status === 403 || status === 404) && u.pathname.startsWith("/catalog/")) return false;
  return true;
}
