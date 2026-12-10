/**
 * The viewer's runtime settings. The stack writes `config.json` next to index.html when it deploys, so one
 * build serves every stack. Without it (local dev), the defaults below apply.
 */
export interface ViewerConfig {
  /** Shown in the header; defaults to the catalog's own title. */
  title?: string;
  /** Root catalog.json, absolute or relative to the page. */
  catalogUrl: string;
  /** The S3 bucket that holds the catalog, for the "add data" instructions. */
  catalogBucket?: string;
  /** The key prefix of the catalog in that bucket. */
  catalogPrefix?: string;
  /** The stack's release, shown in the getting-started screen. */
  version?: string;
  /**
   * Sign-in for Add Data: any OpenID Connect provider (the stack's Cognito pool by default). A blank issuer means
   * the stack has no web sign-in.
   */
  auth?: { issuer: string; clientId: string; scopes?: string; provider?: string };
  /** The Add Data API, relative to the page. */
  api?: string;
}

export const DEFAULT_CATALOG_URL: string = import.meta.env.VITE_CATALOG_URL ?? "catalog/catalog.json";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** Reads config.json; falls back to defaults when it is missing or unreadable. Relative URLs resolve against `base`. */
export async function loadConfig(base: string, fetchFn: FetchLike = fetch): Promise<ViewerConfig> {
  let raw: Partial<ViewerConfig> = {};
  try {
    const res = await fetchFn(new URL("config.json", base).href, { cache: "no-store" });
    if (res.ok) raw = (await res.json()) as Partial<ViewerConfig>;
  } catch {
    // No config.json: local dev, or a hand-copied build. Defaults are fine.
  }
  const catalogUrl = typeof raw.catalogUrl === "string" && raw.catalogUrl ? raw.catalogUrl : DEFAULT_CATALOG_URL;
  return {
    ...raw,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : undefined,
    catalogUrl: new URL(catalogUrl, base).href,
  };
}

export type CatalogState = "ready" | "empty" | "unreachable";

/**
 * Is there a catalog yet? A new stack has an empty bucket, and CloudFront answers 403 (S3 without list
 * permission) or 404 for the missing catalog.json. Anything else that fails is "unreachable".
 */
export async function checkCatalog(catalogUrl: string, fetchFn: FetchLike = fetch): Promise<CatalogState> {
  try {
    const res = await fetchFn(catalogUrl, { method: "HEAD", cache: "no-store" });
    if (res.ok) return "ready";
    return res.status === 403 || res.status === 404 ? "empty" : "unreachable";
  } catch {
    return "unreachable";
  }
}

/** The Portolan CLI command that publishes a local catalog to this stack. */
/** The root catalog's own title: what a page shows when the stack sets no SiteTitle (the map and portal do the same). */
export async function catalogTitle(catalogUrl: string, fetchFn: FetchLike = fetch): Promise<string | undefined> {
  try {
    const res = await fetchFn(catalogUrl);
    if (!res.ok) return undefined;
    const cat = (await res.json()) as { title?: unknown };
    return typeof cat.title === "string" && cat.title.trim() ? cat.title.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function pushCommand(config: ViewerConfig): string | undefined {
  if (!config.catalogBucket) return undefined;
  const prefix = (config.catalogPrefix ?? "catalog").replace(/^\/+|\/+$/g, "");
  return `portolan push s3://${config.catalogBucket}/${prefix}`;
}
