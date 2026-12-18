// The Add Data API (infra/lambda/api) and the job documents the ingest task writes (ingest/regolith_ingest/runner.py).
import type { MessageValues } from "@earthal-labs/regolith-ui";
import type { TextKey } from "../i18n/en";
import { englishText } from "../i18n/text";

export type SourceType = "upload" | "url" | "arcgis" | "wfs" | "carto" | "external";

export interface JobRequest {
  kind: "inspect" | "publish";
  source: { type: SourceType; uploadId?: string; files?: string[]; url?: string; layers?: string[] };
  target?: { collection?: string; item?: string; append?: boolean; replace?: boolean };
  details?: {
    title?: string;
    description?: string;
    keywords?: string[];
    license?: string;
    licenseUrl?: string;
    provider?: string;
    providerUrl?: string;
    datetime?: string;
  };
}

export interface DatasetSummary {
  id: string;
  title?: string;
  kind: "vector" | "raster" | "data";
  bbox?: number[];
  interval?: (string | null)[];
  items?: number;
  featureCount?: number;
  geometryTypes?: string[];
  columns?: string[];
  crs?: string;
}

export interface Finding {
  severity: "error" | "warning" | "info";
  rule_id: string;
  message: string;
  fix_hint: string;
}

export interface JobStatus {
  id: string;
  kind: "inspect" | "publish";
  state: "queued" | "running" | "succeeded" | "failed";
  steps: { id: string; label: string; state: "waiting" | "running" | "done" | "failed" }[];
  result: {
    datasets?: DatasetSummary[];
    findings?: Record<string, Finding[]>;
    layers?: { id: string; name: string; skipped: boolean; reason: string }[];
    skipped?: string[];
    published?: string[];
    messages?: string[];
  };
  error: string;
  log: string[];
}

export interface Api {
  session(): Promise<{ user: { name: string; email: string }; member?: boolean; admin: boolean }>;
  upload(files: File[], onProgress: (loaded: number, total: number) => void): Promise<{ uploadId: string; files: string[] }>;
  startJob(job: JobRequest): Promise<{ id: string }>;
  job(id: string): Promise<JobStatus>;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The same message as a key of the viewer's text table, when the viewer wrote it (the server's own words have none). */
    readonly text?: { key: TextKey; values?: MessageValues },
  ) {
    super(message);
  }
}

/** An error the viewer words itself: English in `message` for logs, and the key to say it in the reader's language. */
const ownError = (status: number, key: TextKey, values: MessageValues) => new ApiError(status, englishText(key, values), { key, values });

export function httpApi(base: string, getToken: () => Promise<string | null>): Api {
  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const token = await getToken();
    const res = await fetch(`${base.replace(/\/+$/, "")}/${path}`, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) throw data.error ? new ApiError(res.status, data.error) : ownError(res.status, "common.apiAnswered", { status: String(res.status) });
    return data;
  }

  return {
    session: () => call("GET", "session"),
    startJob: (job) => call("POST", "jobs", job),
    job: (id) => call("GET", `jobs/${encodeURIComponent(id)}`),
    async upload(files, onProgress) {
      const { uploadId, files: targets } = await call<{ uploadId: string; files: { name: string; url: string; headers: Record<string, string> }[] }>(
        "POST",
        "uploads",
        {
          files: files.map((f) => ({ name: f.name, size: f.size })),
        },
      );
      const total = files.reduce((n, f) => n + f.size, 0);
      const loaded = new Map<string, number>();
      const report = () =>
        onProgress(
          [...loaded.values()].reduce((a, b) => a + b, 0),
          total,
        );
      // Straight to S3 with the presigned URL. XHR, not fetch, for upload progress. Two at a time.
      const queue = [...files];
      const worker = async () => {
        for (let f = queue.shift(); f; f = queue.shift()) {
          const file = f;
          const target = targets.find((t) => t.name === file.name)!;
          await new Promise<void>((resolve, reject) => {
            const xhr = new XMLHttpRequest();
            xhr.open("PUT", target.url);
            for (const [k, v] of Object.entries(target.headers)) xhr.setRequestHeader(k, v);
            xhr.upload.onprogress = (e) => {
              loaded.set(file.name, e.loaded);
              report();
            };
            xhr.onload = () =>
              xhr.status < 300 ? resolve() : reject(ownError(xhr.status, "add.upload.failed", { name: file.name, status: String(xhr.status) }));
            xhr.onerror = () => reject(ownError(0, "add.upload.offline", { name: file.name }));
            xhr.send(file);
          });
          loaded.set(file.name, file.size);
          report();
        }
      };
      await Promise.all([worker(), worker()]);
      return { uploadId, files: files.map((f) => f.name) };
    },
  };
}

/** Polls a job until it ends. Backs off from 1.5 s to 5 s: a Fargate task takes about a minute to start. */
export async function waitForJob(api: Api, id: string, onUpdate: (s: JobStatus) => void, signal?: AbortSignal): Promise<JobStatus> {
  let delay = 1500;
  for (;;) {
    if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
    const status = await api.job(id);
    onUpdate(status);
    if (status.state === "succeeded" || status.state === "failed") return status;
    await new Promise((r) => setTimeout(r, delay));
    delay = Math.min(delay * 1.3, 5000);
  }
}
