#!/usr/bin/env node
// Smoke test for a deployed Regolith stack: the checks that only fail on a real stack (CloudFront, headers, sign-in set-up,
// the API route) and a real browser load of each page. Run by .github/workflows/deploy.yml after every deploy.
//
//   node scripts/smoke.mjs cdk-outputs.json [--expect-catalog]
//   node scripts/smoke.mjs --viewer https://dxxxx.cloudfront.net/ [--expect-catalog]   # any stack, from your own computer
//
// --expect-catalog fails when the stack has no catalog (staging always has the sample). Exits non-zero on the first failed
// group of checks and prints every problem it found.
import { readFileSync } from "node:fs";
import { stackOutputs } from "./lib/ci.mjs";
import { authorizeUrl, badResponse, pageAssets, problemsFromBrowser } from "./lib/smoke.mjs";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const expectCatalog = args.includes("--expect-catalog");
const outputsFile = args.find((a) => a.endsWith(".json"));
const outputs = outputsFile ? stackOutputs(readFileSync(outputsFile, "utf8")) : {};
const viewer = new URL(flag("viewer") ?? outputs.ViewerUrl ?? "").href;
if (!/^https?:/.test(viewer)) {
  console.error("Usage: node scripts/smoke.mjs cdk-outputs.json | --viewer <ViewerUrl> [--expect-catalog]");
  process.exit(1);
}

const problems = [];
const passed = [];
const check = (ok, what) => (ok ? passed.push(what) : problems.push(what));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** fetch with retries: a fresh CloudFront distribution or invalidation can take a minute to answer everywhere. */
async function get(url, init = {}, { tries = 6, want = (r) => r.ok } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      last = await fetch(url, { cache: "no-store", ...init });
      if (want(last)) return last;
    } catch (e) {
      last = { ok: false, status: 0, statusText: String(e), headers: new Headers(), text: async () => "" };
    }
    if (i < tries - 1) await sleep(10_000);
  }
  return last;
}

// ---- Pages, headers and the files they load ----------------------------------------------------------------------
const pages = {
  map: viewer,
  portal: new URL("portal.html", viewer).href,
  add: new URL("add.html", viewer).href,
  receipt: new URL("receipt.html", viewer).href,
};
const html = {};
for (const [name, url] of Object.entries(pages)) {
  const res = await get(url);
  check(res.ok && (res.headers.get("content-type") ?? "").includes("text/html"), `${name} page ${url} answers 200 HTML (got ${res.status})`);
  html[name] = res.ok ? await res.text() : "";
  if (name === "map") {
    check(Boolean(res.headers.get("content-security-policy")), "the viewer sends a Content-Security-Policy");
    check(Boolean(res.headers.get("strict-transport-security")), "the viewer sends Strict-Transport-Security");
    check(Boolean(res.headers.get("permissions-policy")), "the viewer sends a Permissions-Policy");
  }
}
{
  const res = await get(new URL("third-party-licenses.md", viewer).href);
  check(res.ok && (await res.text()).includes("maplibre-gl"), `the viewer ships its third-party licences (got ${res.status})`);
}
const assets = new Set(Object.entries(html).flatMap(([name, text]) => pageAssets(text, pages[name])));
for (const url of assets) {
  const res = await get(url, {}, { tries: 3 });
  check(res.ok, `asset ${url} answers 200 (got ${res.status})`);
}

// ---- Stack settings the build doesn't know: config.json, sign-in, API ---------------------------------------------
const configRes = await get(new URL("config.json", viewer).href);
let config = {};
try {
  config = configRes.ok ? await configRes.json() : {};
} catch {
  // reported below
}
check(typeof config.catalogUrl === "string", `config.json is there and names a catalog (got ${configRes.status})`);

if (config.auth?.issuer) {
  const discovery = await get(new URL(".well-known/openid-configuration", config.auth.issuer.replace(/\/?$/, "/")).href);
  const oidc = discovery.ok ? await discovery.json() : {};
  check(Boolean(oidc.authorization_endpoint), `the sign-in provider's discovery document loads (got ${discovery.status})`);
  if (oidc.authorization_endpoint) {
    // Every page with the site bar can start a sign-in and asks to come back to itself, so the provider must accept each
    // one: a wrong callback URL or client id only shows up live (the portal and map once got the provider's error page).
    for (const page of Object.values(pages)) {
      const res = await get(authorizeUrl(oidc.authorization_endpoint, config.auth, page), { redirect: "manual" }, { want: (r) => r.status < 500 });
      const where = res.headers.get("location") ?? "";
      check(
        res.status >= 200 && res.status < 400 && !/[?&]error=/.test(where),
        `the sign-in provider accepts ${page} as the redirect (got ${res.status} ${where.slice(0, 120)})`,
      );
    }
  }
  // The home page's title and tagline come from the portal: visitors who aren't signed in must get them too.
  const featured = await get(new URL(`${config.api ?? "api"}/portal/featured`, viewer).href, {}, { want: (r) => r.status < 500 });
  check(featured.status === 200, `the API answers ${config.api ?? "api"}/portal/featured to a signed-out visitor (got ${featured.status})`);
  // The install receipt names the account's resources: signed out, the API must refuse it (and not 404 or fail).
  const receipt = await get(new URL(`${config.api ?? "api"}/receipt`, viewer).href, {}, { want: (r) => r.status < 500 });
  check(receipt.status === 401, `the API refuses ${config.api ?? "api"}/receipt to a signed-out visitor (got ${receipt.status})`);
  const session = await get(new URL(`${config.api ?? "api"}/session`, viewer).href, {}, { want: (r) => r.status < 500 });
  check(
    session.status < 500 && (session.headers.get("content-type") ?? "").includes("json"),
    `the API answers ${config.api ?? "api"}/session with JSON, not an error page (got ${session.status})`,
  );
}

// ---- The catalog -------------------------------------------------------------------------------------------------
const catalogUrl = new URL(config.catalogUrl ?? "catalog/catalog.json", viewer).href;
const catalog = await get(catalogUrl, {}, { tries: expectCatalog ? 12 : 1 });
if (catalog.ok) {
  const body = await catalog.json().catch(() => ({}));
  check(body.type === "Catalog", `${catalogUrl} is a STAC catalog`);
  // Catalog checkers and GIS clients only read a file in pieces when the host says it can.
  const ranged = await fetch(catalogUrl, { cache: "no-store", headers: { Range: "bytes=0-0", "Accept-Encoding": "identity" } });
  check(
    ranged.status === 206 && ranged.headers.get("accept-ranges") === "bytes",
    `${catalogUrl} answers a ranged GET with 206 and Accept-Ranges: bytes (got ${ranged.status}, ${ranged.headers.get("accept-ranges") ?? "no header"})`,
  );
} else {
  check(!expectCatalog, `${catalogUrl} answers 200 (got ${catalog.status})`);
}

// ---- A real browser: script errors, blocked requests (CSP), and the map drawing ------------------------------------
const { chromium } = await import("playwright");
const browser = await chromium.launch();
try {
  for (const [name, url] of Object.entries(pages)) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const seen = [];
    page.on("pageerror", (e) => seen.push({ kind: "pageerror", text: e.message }));
    page.on("console", (m) => m.type() === "error" && seen.push({ kind: "console", text: m.text() }));
    page.on("response", (r) => badResponse(r.status(), r.url(), new URL(viewer).origin) && seen.push({ kind: "response", text: `${r.status()} ${r.url()}` }));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (e) => console.error(`CSP blocked ${e.blockedURI} (${e.violatedDirective})`));
    });
    await page.goto(url, { waitUntil: "load", timeout: 60_000 });
    if (name === "map") {
      const drawn = await page
        .locator("canvas.maplibregl-canvas")
        .first()
        .waitFor({ state: "visible", timeout: 30_000 })
        .then(() => true)
        .catch(() => false);
      check(drawn || !catalog.ok, "the map page draws a map");
    }
    await page.waitForTimeout(5_000);
    const found = problemsFromBrowser(seen);
    for (const p of found) problems.push(`${name} page: ${p}`);
    if (!found.length) passed.push(`${name} page loads in a browser without script errors or CSP blocks`);
    await page.close();
  }
} finally {
  await browser.close();
}

for (const p of passed) console.log(`ok    ${p}`);
for (const p of problems) console.log(`FAIL  ${p}`);
console.log(`\n${passed.length} passed, ${problems.length} failed: ${viewer}`);
process.exit(problems.length ? 1 : 0);
