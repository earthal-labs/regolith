// The signed-in half of the smoke test (scripts/smoke-signed-in.mjs): what only a member can do, on a real stack.
// It publishes one small dataset with an access token, protects its files, proves they are refused without access and
// served with it (signed cookies, a signed link), opens them again and deletes the dataset. Tested against the API's
// own handler in infra/test/signed-in-smoke.test.ts; the worker's moves and CloudFront only run for real.
//
// Nothing secret is logged: Actions logs are public, so the token, cookies and signed queries never reach a message.

const FEATURES = {
  type: "FeatureCollection",
  features: [
    { type: "Feature", properties: { name: "Smoke test A", value: 1 }, geometry: { type: "Point", coordinates: [-77.03, 38.9] } },
    { type: "Feature", properties: { name: "Smoke test B", value: 2 }, geometry: { type: "Point", coordinates: [-76.61, 39.29] } },
  ],
};
const ID_PREFIX = "smoke-test-";
const LEFTOVER_RE = /(?:^|\/)(smoke-test-[a-z0-9-]+)\/collection\.json$/;

/** The `Cookie` header for one dataset's folder, from the API's Set-Cookie lines (each carries its own Path). */
export function cookieHeaderFor(setCookies, path) {
  return setCookies
    .filter((line) =>
      line
        .split(";")
        .slice(1)
        .some((attr) => attr.trim().toLowerCase() === `path=${path.toLowerCase()}`),
    )
    .map((line) => line.split(";")[0].trim())
    .filter((pair) => !pair.endsWith("="))
    .join("; ");
}

/** A dataset id no earlier run used: the catalog refuses a second dataset by the same id. */
export function smokeId(now = new Date(), random = Math.random()) {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:T]/g, "");
  return `${ID_PREFIX}${stamp}-${Math.floor(random * 36 ** 4)
    .toString(36)
    .padStart(4, "0")}`;
}

/**
 * Runs the signed-in checks against a stack. Answers { passed, problems, skipped }.
 * @param {{ viewer: string, token: string, fetchFn?: typeof fetch, sleep?: (ms: number) => Promise<void>, id?: string,
 *   pollMs?: number, jobMinutes?: number, settleTries?: number, log?: (line: string) => void }} options
 */
export async function signedInSmoke({
  viewer,
  token,
  fetchFn = fetch,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  id = smokeId(),
  pollMs = 10_000,
  jobMinutes = 12,
  settleTries = 18,
  log = () => undefined,
}) {
  const passed = [];
  const problems = [];
  const check = (ok, what) => ((ok ? passed : problems).push(what), ok);
  if (!token) return { passed, problems, skipped: "no access token was given" };

  const base = new URL(viewer.replace(/\/?$/, "/"));
  const api = (path) => new URL(`api/${path}`, base).href;
  const file = (path) => new URL(path, base).href;
  const auth = { authorization: `Bearer ${token}` };
  const call = async (method, path, body) => {
    const res = await fetchFn(api(path), {
      method,
      cache: "no-store",
      headers: body === undefined ? auth : { ...auth, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {
      data = undefined;
    }
    return { status: res.status, data, res };
  };
  const why = (r) => `got ${r.status}${r.data?.message || r.data?.error ? `: ${r.data.message ?? r.data.error}` : ""}`;
  /** A read through CloudFront, retried: the cache and the edge take a moment to follow a change. */
  const settles = async (url, want, init = {}) => {
    let status = 0;
    for (let i = 0; i < settleTries; i++) {
      try {
        const res = await fetchFn(url, { cache: "no-store", ...init });
        status = res.status;
        if (want(res.status, await res.text())) return { ok: true, status };
      } catch {
        status = 0;
      }
      if (i < settleTries - 1) await sleep(pollMs);
    }
    return { ok: false, status };
  };
  /** Waits for a worker job. "queued" and "running" are both still going. */
  const jobEnds = async (jobId) => {
    const tries = Math.ceil((jobMinutes * 60_000) / pollMs);
    for (let i = 0; i < tries; i++) {
      const r = await call("GET", `jobs/${jobId}`);
      if (r.status === 200 && (r.data?.state === "succeeded" || r.data?.state === "failed")) return r.data;
      if (r.status >= 400 && r.status !== 404) return { state: "failed", error: why(r) };
      await sleep(pollMs);
    }
    return { state: "failed", error: `still going after ${jobMinutes} minutes` };
  };
  const ended = (job) => `${job.state}${job.error ? `: ${job.error}` : ""}`;
  /** Waits for a move to end: the files are protected (want) or public again (!want), or the move failed. */
  const filesSettle = async (want) => {
    const tries = Math.ceil((jobMinutes * 60_000) / pollMs);
    for (let i = 0; i < tries; i++) {
      const r = await call("GET", `portal/items/${id}/sharing`);
      const state = r.data ?? {};
      if (state.filesFailed) return { ok: false, how: "the move failed" };
      // Another copy of the API can answer from a few seconds ago, so only the answer asked for ends the wait.
      if (r.status === 200 && !state.filesMoving && state.protectFiles === want && state.filesPublic === !want) return { ok: true, how: "moved" };
      await sleep(pollMs);
    }
    return { ok: false, how: `still moving after ${jobMinutes} minutes` };
  };
  const remove = async (dataset) => {
    const del = await call("DELETE", `portal/items/${dataset}`);
    if (del.status !== 202 || typeof del.data?.job !== "string") return { state: "failed", error: why(del) };
    return jobEnds(del.data.job);
  };

  const publicDoc = file(`catalog/${id}/collection.json`);
  const hiddenDoc = file(`restricted/${id}/collection.json`);
  let published = false;
  let deleted = false;
  try {
    // ---- The token is a member who may add data -----------------------------------------------------------------
    const me = await call("GET", "portal/me");
    if (!check(me.status === 200 && typeof me.data?.role === "string", `the access token signs in as a member (${why(me)})`)) return { passed, problems };

    // A run that was cut short may have left its dataset behind: remove up to three, so staging doesn't fill up.
    // They are read from the member's catalog, which also lists a protected one, and one the portal has forgotten.
    const before = await fetchFn(file("catalog/catalog.json"), { cache: "no-store", headers: auth });
    const links = before.ok ? ((await before.json().catch(() => null))?.links ?? []) : [];
    const leftovers = links.flatMap((link) => {
      const found = LEFTOVER_RE.exec(String(link?.href ?? ""));
      return found && found[1] !== id ? [found[1]] : [];
    });
    for (const old of leftovers.slice(0, 3)) {
      log(`removing ${old}, left by an earlier run`);
      await remove(old);
    }

    // ---- Publish one small dataset through Add Data -------------------------------------------------------------
    const name = `${id}.geojson`;
    const bytes = new TextEncoder().encode(JSON.stringify(FEATURES));
    const upload = await call("POST", "uploads", { files: [{ name, size: bytes.byteLength }] });
    const slot = upload.data?.files?.[0];
    if (!check(upload.status === 200 && typeof slot?.url === "string", `Add Data hands out an upload address (${why(upload)})`)) return { passed, problems };
    const put = await fetchFn(slot.url, { method: "PUT", headers: slot.headers ?? {}, body: bytes });
    if (!check(put.ok, `the file uploads to the work bucket (got ${put.status})`)) return { passed, problems };
    const job = await call("POST", "jobs", {
      kind: "publish",
      source: { type: "upload", uploadId: upload.data.uploadId, files: [name] },
      target: { collection: id },
      details: { title: "Deploy smoke test", description: "Made and removed by the deploy smoke test.", license: "CC0-1.0", keywords: ["smoke-test"] },
    });
    if (!check(job.status === 200 && typeof job.data?.id === "string", `Add Data starts a publish job (${why(job)})`)) return { passed, problems };
    log(`publishing ${id}`);
    const done = await jobEnds(job.data.id);
    published = done.state === "succeeded";
    if (!check(published, `the worker publishes the dataset (${ended(done)})`)) return { passed, problems };
    check(done.result?.datasets?.[0]?.id === id, `the published dataset has the id that was asked for (${id})`);
    const open = await settles(publicDoc, (s) => s === 200);
    check(open.ok, `the new dataset is public at catalog/${id}/ (got ${open.status})`);

    // ---- Protect its files: shared with the organization, and "Protect its files too" -----------------------------
    const share = await call("PUT", `portal/items/${id}/sharing`, { access: "org", groups: [], protectFiles: true });
    if (check(share.status === 200 && share.data?.protectFiles === true, `sharing with the organization starts protecting the files (${why(share)})`)) {
      log("protecting its files");
      const hidden = await filesSettle(true);
      if (check(hidden.ok, `the files move behind sign-in (${hidden.how})`)) {
        // Signed out: neither the old address nor the new one answers, and the catalog no longer names the dataset.
        const gone = await settles(publicDoc, (s) => s === 403 || s === 404);
        check(gone.ok, `a signed-out visitor is refused the dataset's old address (got ${gone.status})`);
        const refused = await settles(hiddenDoc, (s) => s === 403);
        check(refused.ok, `a signed-out visitor is refused the protected files (got ${refused.status})`);
        const root = await settles(file("catalog/catalog.json"), (s, text) => s === 200 && !text.includes(id));
        check(root.ok, `the catalog a signed-out visitor reads doesn't name the protected dataset (got ${root.status})`);
        const own = await settles(file("catalog/catalog.json"), (s, text) => s === 200 && text.includes(`restricted/${id}/`), { headers: auth });
        check(own.ok, `the member's own catalog links the protected dataset (got ${own.status})`);

        // With access: signed cookies for the dataset's folder, then a signed link for tools that can't sign in.
        const access = await call("GET", "access");
        const cookies = cookieHeaderFor(access.res.headers.getSetCookie?.() ?? [], `/restricted/${id}/`);
        if (check(access.status === 200 && cookies.split("; ").length === 3, `the API hands the member cookies for the dataset's folder (${why(access)})`)) {
          const withCookies = await settles(hiddenDoc, (s) => s === 200, { headers: { cookie: cookies } });
          check(withCookies.ok, `the member's cookies open the protected files (got ${withCookies.status})`);
        }
        const links = await call("POST", `portal/items/${id}/links`, { days: 1 });
        if (check(links.status === 200 && typeof links.data?.query === "string", `the API signs a link to the protected files (${why(links)})`)) {
          const linked = await settles(`${hiddenDoc}?${links.data.query}`, (s) => s === 200);
          check(linked.ok, `the signed link opens the protected files without signing in (got ${linked.status})`);
        }
      }
      // ---- Open them again ---------------------------------------------------------------------------------------
      const reopen = await call("PUT", `portal/items/${id}/sharing`, { access: "public", groups: [] });
      if (check(reopen.status === 200, `making the dataset public starts opening its files (${why(reopen)})`)) {
        log("opening its files again");
        const shown = await filesSettle(false);
        if (check(shown.ok, `the files move back to the public catalog (${shown.how})`)) {
          const back = await settles(publicDoc, (s) => s === 200);
          check(back.ok, `the dataset is public again at catalog/${id}/ (got ${back.status})`);
        }
      }
    }

    // ---- Delete it, whatever failed above, so the next run starts clean -------------------------------------------
    log("deleting it");
    const removed = await remove(id);
    deleted = removed.state === "succeeded";
    if (check(deleted, `the owner deletes the dataset (${ended(removed)})`)) {
      const none = await settles(publicDoc, (s) => s === 403 || s === 404);
      check(none.ok, `the deleted dataset is gone from the catalog (got ${none.status})`);
    }
  } catch (e) {
    problems.push(`the signed-in checks stopped: ${e instanceof Error ? e.message : String(e)}`);
    if (published && !deleted) await remove(id).catch(() => null);
  }
  return { passed, problems };
}
