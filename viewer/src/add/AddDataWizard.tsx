// The Add Data wizard, after a hosted GIS portal's "New item": choose a source, let Portolan check it, describe it, add it.
// Each step only asks for what Portolan can't work out from the data itself.
import { ActionButton, Chip, Notice, ProgressBar, SegmentedControl, Spinner, TextField } from "@earthal-labs/regolith-ui";
import { AlertTriangle, Check, CircleAlert, Cloud, FileUp, Globe, Info, Link2, Server, Table2, Upload, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { waitForJob, type Api, type DatasetSummary, type Finding, type JobRequest, type JobStatus, type SourceType } from "./api";
import { LICENCES, slugify } from "./licences";

type StepId = "source" | "check" | "details" | "review";
const STEPS: { id: StepId; label: string }[] = [
  { id: "source", label: "Source" },
  { id: "check", label: "Check" },
  { id: "details", label: "Details" },
  { id: "review", label: "Add" },
];

const SOURCES: { type: SourceType; label: string; hint: string; icon: ReactNode }[] = [
  { type: "upload", label: "Your device", hint: "Shapefile, GeoPackage, GeoJSON, CSV, GeoTIFF, GeoParquet", icon: <Upload size={20} aria-hidden="true" /> },
  { type: "url", label: "A file on the web", hint: "A link to one file or a .zip", icon: <Link2 size={20} aria-hidden="true" /> },
  { type: "arcgis", label: "ArcGIS service", hint: "FeatureServer, MapServer or ImageServer", icon: <Server size={20} aria-hidden="true" /> },
  { type: "wfs", label: "WFS service", hint: "OGC Web Feature Service layers", icon: <Globe size={20} aria-hidden="true" /> },
  { type: "carto", label: "Carto", hint: "Tables from a Carto account", icon: <Table2 size={20} aria-hidden="true" /> },
  { type: "external", label: "Link without copying", hint: "Cloud-native data that stays where it is", icon: <Cloud size={20} aria-hidden="true" /> },
];

export interface CatalogDataset {
  id: string;
  title: string;
}

export interface AddDataWizardProps {
  api: Api;
  /** Datasets already in the catalog, for "add to an existing dataset" and to keep new ids unique. */
  datasets: CatalogDataset[];
  /** Link to a published dataset in the portal. */
  datasetHref: (id: string) => string;
}

interface Details {
  title: string;
  id: string;
  idEdited: boolean;
  description: string;
  keywords: string[];
  license: string;
  licenseUrl: string;
  provider: string;
  providerUrl: string;
  datetime: string;
  mode: "new" | "append";
  appendTo: string;
}

const emptyDetails: Details = {
  title: "",
  id: "",
  idEdited: false,
  description: "",
  keywords: [],
  license: "CC-BY-4.0",
  licenseUrl: "",
  provider: "",
  providerUrl: "",
  datetime: "",
  mode: "new",
  appendTo: "",
};

const formatBytes = (n: number) =>
  n < 1024 ** 2 ? `${Math.max(1, Math.round(n / 1024))} KB` : n < 1024 ** 3 ? `${(n / 1024 ** 2).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(2)} GB`;

export function AddDataWizard({ api, datasets, datasetHref }: AddDataWizardProps) {
  const [step, setStep] = useState<StepId>("source");
  const [source, setSource] = useState<SourceType>("upload");
  const [files, setFiles] = useState<File[]>([]);
  const [url, setUrl] = useState("");
  const [upload, setUpload] = useState<{ uploadId: string; files: string[] } | null>(null);
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [inspect, setInspect] = useState<JobStatus | null>(null);
  const [layers, setLayers] = useState<string[]>([]);
  const [details, setDetails] = useState<Details>(emptyDetails);
  const [publish, setPublish] = useState<JobStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => () => abort.current?.abort(), []);
  // Move focus to the new step's heading, so keyboard and screen-reader users land where the content changed.
  useEffect(() => heading.current?.focus(), [step]);

  const ids = useMemo(() => new Set(datasets.map((d) => d.id)), [datasets]);
  const firstDataset = inspect?.result.datasets?.[0];
  const isService = source === "arcgis" || source === "wfs" || source === "carto";

  const set = (patch: Partial<Details>) =>
    setDetails((d) => {
      const next = { ...d, ...patch };
      if (patch.title !== undefined && !next.idEdited) next.id = slugify(patch.title);
      return next;
    });

  function sourceRequest(): JobRequest["source"] {
    if (source === "upload") return { type: "upload", uploadId: upload?.uploadId, files: upload?.files };
    return { type: source, url: url.trim(), ...(isService ? { layers } : {}) };
  }

  async function runCheck() {
    setError(null);
    setInspect(null);
    setBusy(true);
    setStep("check");
    abort.current = new AbortController();
    try {
      let up = upload;
      if (source === "upload" && !up) {
        setProgress({ loaded: 0, total: files.reduce((n, f) => n + f.size, 0) });
        up = await api.upload(files, (loaded, total) => setProgress({ loaded, total }));
        setUpload(up);
      }
      const req: JobRequest = {
        kind: "inspect",
        source: source === "upload" ? { type: "upload", uploadId: up!.uploadId, files: up!.files } : { type: source, url: url.trim() },
      };
      const { id } = await api.startJob(req);
      const done = await waitForJob(api, id, setInspect, abort.current.signal);
      if (done.state === "succeeded") {
        const ds = done.result.datasets?.[0];
        const name = ds?.title && ds.title !== ds.id ? ds.title : (files[0]?.name.replace(/\.[^.]+$/, "") ?? url.split("/").pop() ?? "");
        setDetails((d) => ({ ...d, title: d.title || prettify(name), id: d.idEdited ? d.id : slugify(d.title || prettify(name)) }));
        setLayers((done.result.layers ?? []).filter((l) => !l.skipped).map((l) => l.id));
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function runPublish() {
    setError(null);
    setBusy(true);
    abort.current = new AbortController();
    try {
      const append = details.mode === "append";
      const req: JobRequest = {
        kind: "publish",
        source: sourceRequest(),
        target: { collection: append ? details.appendTo : details.id, append },
        details: {
          title: append ? undefined : details.title,
          description: details.description,
          keywords: details.keywords,
          license: details.license === "other" ? "other" : details.license,
          licenseUrl: details.licenseUrl,
          provider: details.provider,
          providerUrl: details.providerUrl,
          datetime: details.datetime,
        },
      };
      const { id } = await api.startJob(req);
      await waitForJob(api, id, setPublish, abort.current.signal);
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    abort.current?.abort();
    setStep("source");
    setFiles([]);
    setUrl("");
    setUpload(null);
    setProgress(null);
    setInspect(null);
    setPublish(null);
    setDetails(emptyDetails);
    setError(null);
  }

  // ---- What each step needs before Next -----------------------------------------------------------------------
  const sourceReady = source === "upload" ? files.length > 0 : /^https:\/\/\S+$|^s3:\/\/\S+$/.test(url.trim());
  const idTaken = details.mode === "new" && ids.has(details.id);
  const idValid = /^[a-z0-9][a-z0-9_-]{0,62}$/.test(details.id);
  const detailsReady =
    (details.mode === "append" ? !!details.appendTo : !!details.title.trim() && idValid && !idTaken) &&
    !!details.license &&
    (details.license !== "other" || /^https:\/\//.test(details.licenseUrl));
  const checkReady = source === "external" || (inspect?.state === "succeeded" && (!isService || layers.length > 0));

  const index = STEPS.findIndex((s) => s.id === step);
  const titleOf: Record<StepId, string> = {
    source: "Where is the data?",
    check: source === "external" ? "Nothing to check" : "What Portolan found",
    details: "Describe the dataset",
    review: publish?.state === "succeeded" ? "Added to the catalog" : "Add to the catalog",
  };

  return (
    <div className="regolith-add">
      <Stepper steps={STEPS} current={index} done={publish?.state === "succeeded"} />
      <section className="regolith-add__panel" aria-labelledby="add-step-title">
        <h2 id="add-step-title" ref={heading} tabIndex={-1} className="regolith-add__title">
          {titleOf[step]}
        </h2>

        {error ? (
          <Notice kind="error" title="That didn't work" onDismiss={() => setError(null)}>
            {error}
          </Notice>
        ) : null}

        {step === "source" ? (
          <SourceStep
            source={source}
            setSource={setSource}
            files={files}
            setFiles={(f) => {
              setFiles(f);
              setUpload(null); // different files: upload again
            }}
            url={url}
            setUrl={setUrl}
          />
        ) : step === "check" ? (
          <CheckStep source={source} progress={progress} status={inspect} layers={layers} setLayers={setLayers} busy={busy} />
        ) : step === "details" ? (
          <DetailsStep details={details} set={set} datasets={datasets} idTaken={idTaken} idValid={idValid} dataset={firstDataset} />
        ) : (
          <ReviewStep source={source} files={files} url={url} details={details} status={publish} datasetHref={datasetHref} layers={layers.length} />
        )}

        <div className="regolith-add__nav">
          {publish?.state === "succeeded" ? (
            <>
              <button type="button" className="rgl-button" onClick={reset}>
                Add more data
              </button>
              <a className="rgl-button rgl-button--primary" href={datasetHref(details.mode === "append" ? details.appendTo : details.id)}>
                View the dataset
              </a>
            </>
          ) : (
            <>
              {index > 0 && !(step === "review" && busy) ? (
                <button
                  type="button"
                  className="rgl-button rgl-button--quiet"
                  onClick={() => setStep(STEPS[index - 1]!.id)}
                  disabled={busy && step !== "check"}
                >
                  Back
                </button>
              ) : null}
              {step === "source" ? (
                <button
                  type="button"
                  className="rgl-button rgl-button--primary"
                  disabled={!sourceReady}
                  onClick={() => (source === "external" ? setStep("check") : void runCheck())}
                >
                  Next
                </button>
              ) : step === "check" ? (
                inspect?.state === "failed" ? (
                  <button type="button" className="rgl-button rgl-button--primary" onClick={() => void runCheck()}>
                    Try again
                  </button>
                ) : (
                  <button type="button" className="rgl-button rgl-button--primary" disabled={!checkReady} onClick={() => setStep("details")}>
                    Next
                  </button>
                )
              ) : step === "details" ? (
                <button type="button" className="rgl-button rgl-button--primary" disabled={!detailsReady} onClick={() => setStep("review")}>
                  Next
                </button>
              ) : (
                <ActionButton
                  kind="primary"
                  onClick={runPublish}
                  disabled={busy || publish?.state === "running" || publish?.state === "queued"}
                  busyLabel="Adding"
                >
                  {publish?.state === "failed" ? "Try again" : "Add to catalog"}
                </ActionButton>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  );
}

function prettify(name: string): string {
  const words = name.replace(/[_-]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : "";
}

// ---- Stepper --------------------------------------------------------------------------------------------------
// TODO(regolith-ui#53): a generic Stepper belongs in the library; use it from there once released.
function Stepper({ steps, current, done }: { steps: { id: string; label: string }[]; current: number; done: boolean }) {
  return (
    <ol className="regolith-stepper" aria-label="Steps">
      {steps.map((s, i) => {
        const state = done || i < current ? "done" : i === current ? "current" : "todo";
        return (
          <li key={s.id} className={`regolith-stepper__step regolith-stepper__step--${state}`} aria-current={state === "current" ? "step" : undefined}>
            <span className="regolith-stepper__mark" aria-hidden="true">
              {state === "done" ? <Check size={14} strokeWidth={2.5} /> : i + 1}
            </span>
            <span className="regolith-stepper__label">
              {s.label}
              {state === "done" ? <span className="regolith-sr"> (done)</span> : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

// ---- Step 1: source -------------------------------------------------------------------------------------------
function SourceStep(props: {
  source: SourceType;
  setSource: (s: SourceType) => void;
  files: File[];
  setFiles: (f: File[]) => void;
  url: string;
  setUrl: (u: string) => void;
}) {
  const { source, setSource, files, setFiles, url, setUrl } = props;
  const name = useId();
  const chosen = SOURCES.find((s) => s.type === source)!;
  return (
    <>
      <fieldset className="regolith-sources">
        <legend className="regolith-sr">Source</legend>
        {SOURCES.map((s) => (
          <label key={s.type} className={`regolith-source${s.type === source ? " regolith-source--on" : ""}`}>
            <input type="radio" name={name} value={s.type} checked={s.type === source} onChange={() => setSource(s.type)} />
            <span className="regolith-source__icon">{s.icon}</span>
            <span className="regolith-source__text">
              <span className="regolith-source__label">{s.label}</span>
              <span className="regolith-source__hint">{s.hint}</span>
            </span>
          </label>
        ))}
      </fieldset>
      {source === "upload" ? (
        <FileDrop files={files} onChange={setFiles} />
      ) : (
        <TextField
          label={source === "external" ? "Link to the data" : source === "url" ? "Link to the file" : `${chosen.label} URL`}
          value={url}
          onChange={setUrl}
          inputMode="url"
          placeholder={
            source === "arcgis"
              ? "https://example.com/…/FeatureServer"
              : source === "wfs"
                ? "https://example.gov/geoserver/wfs"
                : source === "carto"
                  ? "https://account.carto.com"
                  : source === "external"
                    ? "https://… or s3://bucket/path/*.parquet"
                    : "https://example.gov/data/parcels.zip"
          }
          hint={
            source === "external"
              ? "The catalog points at the data where it is. Nothing is copied, so it must already be cloud-native (GeoParquet, COG, PMTiles)."
              : "Regolith fetches it from AWS, so it must be public."
          }
        />
      )}
    </>
  );
}

// TODO(regolith-ui#53): a generic FileDrop belongs in the library; use it from there once released.
function FileDrop({ files, onChange }: { files: File[]; onChange: (f: File[]) => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [over, setOver] = useState(false);
  const add = (list: FileList | null) => {
    if (!list) return;
    const byName = new Map(files.map((f) => [f.name, f]));
    for (const f of Array.from(list)) byName.set(f.name, f);
    onChange([...byName.values()]);
  };
  return (
    <div className="regolith-drop-wrap">
      <div
        className={`regolith-drop${over ? " regolith-drop--over" : ""}`}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          add(e.dataTransfer.files);
        }}
      >
        <FileUp size={28} aria-hidden="true" className="regolith-drop__icon" />
        <p className="regolith-drop__text">Drag files here</p>
        <button type="button" className="rgl-button" onClick={() => input.current?.click()}>
          Choose files
        </button>
        <input ref={input} type="file" multiple hidden onChange={(e) => add(e.target.files)} />
        <p className="regolith-drop__hint">A shapefile's .shp, .dbf, .shx and .prj go together, or zip them. Up to 5 GB a file.</p>
      </div>
      {files.length ? (
        <ul className="regolith-files" aria-label="Chosen files">
          {files.map((f) => (
            <li key={f.name} className="regolith-files__row">
              <span className="regolith-files__name">{f.name}</span>
              <span className="regolith-files__size">{formatBytes(f.size)}</span>
              <button
                type="button"
                className="rgl-button rgl-button--quiet regolith-files__remove"
                aria-label={`Remove ${f.name}`}
                onClick={() => onChange(files.filter((x) => x !== f))}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

// ---- Step 2: check --------------------------------------------------------------------------------------------
function CheckStep(props: {
  source: SourceType;
  progress: { loaded: number; total: number } | null;
  status: JobStatus | null;
  layers: string[];
  setLayers: (l: string[]) => void;
  busy: boolean;
}) {
  const { source, progress, status, layers, setLayers } = props;
  if (source === "external") {
    return <p className="regolith-add__lead">Linked data isn't downloaded, so there is nothing to convert. Portolan checks the link when it adds it.</p>;
  }
  const uploading = source === "upload" && progress && progress.loaded < progress.total && !status;
  return (
    <>
      {source === "upload" && progress ? (
        <ProgressBar
          label={progress.loaded >= progress.total ? "Uploaded" : "Uploading"}
          value={progress.total ? progress.loaded / progress.total : 1}
          text={`${formatBytes(progress.loaded)} of ${formatBytes(progress.total)}`}
          status={progress.loaded >= progress.total ? "success" : "progress"}
        />
      ) : null}
      {!uploading ? <JobSteps status={status} waitingLabel="Starting Portolan (this takes about a minute)" /> : null}
      {status?.state === "failed" ? (
        <Notice kind="error" title="Portolan couldn't read this">
          {status.error}
        </Notice>
      ) : null}
      {status?.state === "succeeded" && status.result.layers ? (
        <fieldset className="regolith-layers">
          <legend>Layers to add</legend>
          {status.result.layers.map((l) => (
            <label key={l.id} className="regolith-layers__row">
              <input
                type="checkbox"
                checked={layers.includes(l.id)}
                disabled={l.skipped}
                onChange={(e) => setLayers(e.target.checked ? [...layers, l.id] : layers.filter((x) => x !== l.id))}
              />
              <span>{l.name}</span>
              {l.skipped ? <span className="regolith-muted">{l.reason || "Portolan skips this layer"}</span> : null}
            </label>
          ))}
        </fieldset>
      ) : null}
      {status?.state === "succeeded" && status.result.datasets?.length ? (
        <>
          {status.result.datasets.map((d) => (
            <DatasetFacts key={d.id} dataset={d} />
          ))}
          {status.result.skipped?.length ? (
            <Notice kind="info" title="Left out">
              Portolan doesn't read {status.result.skipped.join(", ")}, so {status.result.skipped.length === 1 ? "it stays" : "they stay"} out of the catalog.
            </Notice>
          ) : null}
          <Findings findings={Object.values(status.result.findings ?? {}).flat()} />
        </>
      ) : null}
    </>
  );
}

function JobSteps({ status, waitingLabel }: { status: JobStatus | null; waitingLabel: string }) {
  if (!status || status.state === "queued" || !status.steps.length) {
    return (
      <p className="regolith-job__waiting" role="status">
        <Spinner size="sm" /> {waitingLabel}
      </p>
    );
  }
  return (
    <ol className="regolith-job" aria-label="Progress">
      {status.steps.map((s) => (
        <li key={s.id} className={`regolith-job__step regolith-job__step--${s.state}`}>
          <span className="regolith-job__mark" aria-hidden="true">
            {s.state === "done" ? <Check size={16} /> : s.state === "running" ? <Spinner size="sm" /> : s.state === "failed" ? <X size={16} /> : null}
          </span>
          <span>{s.label}</span>
          <span className="regolith-sr">
            {s.state === "done" ? " (done)" : s.state === "running" ? " (in progress)" : s.state === "failed" ? " (failed)" : ""}
          </span>
        </li>
      ))}
    </ol>
  );
}

function DatasetFacts({ dataset }: { dataset: DatasetSummary }) {
  const facts: [string, ReactNode][] = [];
  facts.push(["Type", dataset.kind === "raster" ? "Raster (Cloud-optimized GeoTIFF)" : dataset.kind === "vector" ? "Vector (GeoParquet)" : "Table"]);
  if (dataset.featureCount != null) facts.push([dataset.kind === "vector" ? "Features" : "Rows", dataset.featureCount.toLocaleString()]);
  if (dataset.geometryTypes?.length) facts.push(["Geometry", dataset.geometryTypes.join(", ")]);
  if (dataset.items) facts.push(["Items", dataset.items.toLocaleString()]);
  if (dataset.bbox?.length === 4) facts.push(["Extent", dataset.bbox.map((n) => n.toFixed(2)).join(", ")]);
  const [start, end] = dataset.interval ?? [];
  if (start) facts.push(["Time", start === end || !end ? start.slice(0, 10) : `${start.slice(0, 10)} to ${end.slice(0, 10)}`]);
  return (
    <div className="regolith-facts">
      <dl className="regolith-facts__list">
        {facts.map(([k, v]) => (
          <div key={k} className="regolith-facts__row">
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {dataset.columns?.length ? (
        <div className="regolith-facts__columns">
          <p className="regolith-facts__label">Fields</p>
          <div className="regolith-chips">
            {dataset.columns.slice(0, 24).map((c) => (
              <Chip key={c} size="sm">
                {c}
              </Chip>
            ))}
            {dataset.columns.length > 24 ? <span className="regolith-muted">and {dataset.columns.length - 24} more</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Portolan check's findings, minus the ones the Details step fills in. */
const FILLED_BY_DETAILS = new Set(["PTL-PRV-001", "PTL-PRV-002", "PTL-PRV-003", "PTL-AST-010", "PTL-FIL-005", "PTL-PRO-001"]);

function Findings({ findings }: { findings: Finding[] }) {
  const open = findings.filter((f) => !FILLED_BY_DETAILS.has(f.rule_id) && f.severity !== "info");
  const unique = [...new Map(open.map((f) => [`${f.rule_id}:${f.message}`, f])).values()];
  if (!unique.length) {
    return (
      <p className="regolith-ok">
        <Check size={16} aria-hidden="true" /> Ready to describe. The next step fills in what the Portolan spec asks for.
      </p>
    );
  }
  return (
    <div className="regolith-findings">
      <p className="regolith-facts__label">From Portolan's check</p>
      <ul>
        {unique.slice(0, 8).map((f) => (
          <li key={`${f.rule_id}:${f.message}`} className={`regolith-findings__row regolith-findings__row--${f.severity}`}>
            {f.severity === "error" ? (
              <CircleAlert size={16} aria-hidden="true" />
            ) : f.severity === "warning" ? (
              <AlertTriangle size={16} aria-hidden="true" />
            ) : (
              <Info size={16} aria-hidden="true" />
            )}
            <span>
              <span className="regolith-sr">{f.severity}: </span>
              {f.message}
              {f.fix_hint ? <span className="regolith-muted"> {f.fix_hint}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

// ---- Step 3: details ------------------------------------------------------------------------------------------
function DetailsStep(props: {
  details: Details;
  set: (p: Partial<Details>) => void;
  datasets: CatalogDataset[];
  idTaken: boolean;
  idValid: boolean;
  dataset?: DatasetSummary;
}) {
  const { details: d, set, datasets, idTaken, idValid, dataset } = props;
  const [tag, setTag] = useState("");
  const descId = useId();
  const licenceId = useId();
  const appendId = useId();
  const addTag = (value: string) => {
    const t = value.trim();
    if (t && !d.keywords.includes(t)) set({ keywords: [...d.keywords, t] });
    if (value === tag) setTag("");
  };
  return (
    <div className="regolith-form">
      {datasets.length ? (
        <SegmentedControl
          label="Add as"
          options={[
            { value: "new", label: "A new dataset" },
            { value: "append", label: "More of an existing dataset" },
          ]}
          value={d.mode}
          onChange={(mode) => set({ mode })}
        />
      ) : null}
      {d.mode === "append" ? (
        <div className="rgl-textfield">
          <label htmlFor={appendId} className="rgl-textfield__label">
            Dataset
          </label>
          <p className="rgl-textfield__hint">For a new time step of a raster, or more files for the same layer.</p>
          <select id={appendId} className="regolith-select" value={d.appendTo} onChange={(e) => set({ appendTo: e.target.value })}>
            <option value="">Choose a dataset</option>
            {datasets.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title}
              </option>
            ))}
          </select>
        </div>
      ) : (
        <>
          <TextField label="Title" value={d.title} onChange={(title) => set({ title })} required />
          <TextField
            label="Id"
            value={d.id}
            onChange={(id) => set({ id: id.toLowerCase(), idEdited: true })}
            hint="Part of the dataset's address. Lower-case letters, digits, - and _."
            status={!d.id ? undefined : idTaken || !idValid ? "invalid" : "valid"}
            message={idTaken ? "The catalog already has a dataset with this id." : d.id && !idValid ? "Use only a-z, 0-9, - and _." : undefined}
          />
          <div className="rgl-textfield">
            <label htmlFor={descId} className="rgl-textfield__label">
              Description
            </label>
            <textarea id={descId} className="regolith-textarea" rows={4} value={d.description} onChange={(e) => set({ description: e.target.value })} />
          </div>
          <div
            className="regolith-tags"
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.target as HTMLElement).tagName === "INPUT") {
                e.preventDefault();
                addTag(tag);
              }
            }}
          >
            <TextField
              label="Tags"
              value={tag}
              onChange={(v) => {
                const parts = v.split(",");
                setTag(parts.pop() ?? "");
                if (parts.length) set({ keywords: [...new Set([...d.keywords, ...parts.map((p) => p.trim()).filter(Boolean)])] });
              }}
              onBlur={() => addTag(tag)}
              hint="Press Enter or type a comma after each."
            />
            {d.keywords.length ? (
              <div className="regolith-chips">
                {d.keywords.map((k) => (
                  <Chip key={k} onRemove={() => set({ keywords: d.keywords.filter((x) => x !== k) })}>
                    {k}
                  </Chip>
                ))}
              </div>
            ) : null}
          </div>
        </>
      )}
      <div className="rgl-textfield">
        <label htmlFor={licenceId} className="rgl-textfield__label">
          Licence
        </label>
        <select id={licenceId} className="regolith-select" value={d.license} onChange={(e) => set({ license: e.target.value })}>
          {LICENCES.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}
            </option>
          ))}
        </select>
      </div>
      {d.license === "other" ? (
        <TextField label="Link to the licence" value={d.licenseUrl} onChange={(licenseUrl) => set({ licenseUrl })} inputMode="url" required />
      ) : null}
      <div className="regolith-form__pair">
        <TextField label="Source" value={d.provider} onChange={(provider) => set({ provider })} hint="Who made the data, e.g. a city or agency." />
        <TextField
          label="Source link"
          value={d.providerUrl}
          onChange={(providerUrl) => set({ providerUrl })}
          inputMode="url"
          placeholder="https://"
          hint="Its website, or where the data came from."
        />
      </div>
      {dataset?.kind === "raster" || d.mode === "append" ? (
        <TextField
          label="Date"
          type="datetime-local"
          value={d.datetime}
          onChange={(datetime) => set({ datetime })}
          hint="When the data is for. Each date becomes a time step on the map's slider."
        />
      ) : null}
    </div>
  );
}

// ---- Step 4: review and add -----------------------------------------------------------------------------------
function ReviewStep(props: {
  source: SourceType;
  files: File[];
  url: string;
  details: Details;
  status: JobStatus | null;
  datasetHref: (id: string) => string;
  layers: number;
}) {
  const { source, files, url, details: d, status, layers } = props;
  const licence = LICENCES.find((l) => l.id === d.license)?.label ?? d.license;
  const rows: [string, ReactNode][] = [
    ["Source", source === "upload" ? `${files.length} file${files.length === 1 ? "" : "s"} from your device` : url],
    ...(layers ? ([["Layers", String(layers)]] as [string, ReactNode][]) : []),
    d.mode === "append" ? ["Adds to", d.appendTo] : ["Title", d.title],
    ...(d.mode === "new" ? ([["Id", d.id]] as [string, ReactNode][]) : []),
    ["Licence", licence],
    ...(d.provider ? ([["Source", d.provider]] as [string, ReactNode][]) : []),
    ...(d.keywords.length ? ([["Tags", d.keywords.join(", ")]] as [string, ReactNode][]) : []),
    ...(d.datetime ? ([["Date", d.datetime.replace("T", " ")]] as [string, ReactNode][]) : []),
  ];
  return (
    <>
      {!status ? (
        <dl className="regolith-facts__list regolith-review">
          {rows.map(([k, v], i) => (
            <div key={i} className="regolith-facts__row">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {status ? <JobSteps status={status} waitingLabel="Starting Portolan (this takes about a minute)" /> : null}
      {status?.state === "failed" ? (
        <Notice kind="error" title="It wasn't added">
          {status.error}
        </Notice>
      ) : null}
      {status?.state === "succeeded" ? (
        <Notice kind="success" title="Published">
          It's in the catalog now. The portal and map show it within a minute.
        </Notice>
      ) : null}
    </>
  );
}
