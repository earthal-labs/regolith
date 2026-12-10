// A pretend Add Data API for `pnpm --filter viewer dev` with ?demo: jobs move through their steps on a timer.
// Only loaded in development (see add.tsx), so it never ships.
import type { Api, JobRequest, JobStatus } from "./api";

const LABELS: Record<string, string> = {
  fetch: "Get the data",
  convert: "Convert to cloud-native formats",
  describe: "Write the details",
  check: "Check against the Portolan spec",
  publish: "Publish to the catalog",
};

export function demoApi(): Api {
  const jobs = new Map<string, { req: JobRequest; started: number }>();
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  return {
    async session() {
      return { user: { name: "Demo admin", email: "admin@example.org" }, member: true, admin: true };
    },
    async upload(files, onProgress) {
      const total = files.reduce((n, f) => n + f.size, 0) || 1;
      for (let i = 1; i <= 10; i++) {
        await sleep(120);
        onProgress((total * i) / 10, total);
      }
      return { uploadId: "demo-upload-0001", files: files.map((f) => f.name) };
    },
    async startJob(req) {
      const id = `demo-${Math.random().toString(36).slice(2, 10)}`;
      jobs.set(id, { req, started: Date.now() });
      return { id };
    },
    async job(id) {
      const { req, started } = jobs.get(id)!;
      const steps = req.kind === "inspect" ? ["fetch", "convert", "check"] : ["fetch", "convert", "describe", "check", "publish"];
      const at = Math.floor((Date.now() - started) / 900) - 1;
      const state: JobStatus["state"] = at < 0 ? "queued" : at >= steps.length ? "succeeded" : "running";
      const service = ["arcgis", "wfs", "carto"].includes(req.source.type);
      return {
        id,
        kind: req.kind,
        state,
        error: "",
        log: [],
        steps: steps.map((s, i) => ({ id: s, label: LABELS[s]!, state: i < at ? "done" : i === at ? "running" : state === "succeeded" ? "done" : "waiting" })),
        result:
          state !== "succeeded"
            ? {}
            : service && req.kind === "inspect"
              ? {
                  layers: [
                    { id: "0", name: "Parcels", skipped: false, reason: "" },
                    { id: "1", name: "Zoning", skipped: false, reason: "" },
                    { id: "2", name: "Annotation", skipped: true, reason: "Annotation layers have no features" },
                  ],
                }
              : {
                  datasets: [
                    {
                      id: "city-parks",
                      title: "City parks",
                      kind: "vector",
                      featureCount: 112,
                      geometryTypes: ["MultiPolygon"],
                      bbox: [-122.95, 46.98, -122.83, 47.08],
                      columns: ["park_name", "acres", "owner", "opened", "amenities", "parking", "restrooms", "dog_area"],
                    },
                  ],
                  findings: {
                    "city-parks": [
                      { severity: "error", rule_id: "PTL-PRV-001", message: "collection declares no providers", fix_hint: "" },
                      {
                        severity: "warning",
                        rule_id: "PTL-DAT-020",
                        message: "column 'opened' holds dates as text",
                        fix_hint: "Store dates as a date type so filters and time sliders can use them.",
                      },
                    ],
                  },
                  ...(req.kind === "publish" ? { published: ["catalog/city-parks/collection.json"] } : {}),
                },
      };
    },
  };
}
