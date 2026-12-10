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
 * What a page load did wrong. Uncaught errors and CSP blocks always count. Console errors count too, except the expected
 * "no catalog yet" answers (403/404 for catalog files) that an empty stack gives.
 */
export function problemsFromBrowser(seen) {
  return seen
    .filter((e) => e.kind === "pageerror" || !/Failed to load resource: the server responded with a status of 40[34]/.test(e.text))
    .map((e) => (e.kind === "pageerror" ? `uncaught error: ${e.text}` : `console error: ${e.text}`));
}
