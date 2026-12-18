// The Add Data wizard: choose a source, let Portolan check it, describe it, add it.
// Each step only asks for what Portolan can't work out from the data itself.
import {
  ActionButton,
  Button,
  ButtonLink,
  Checkbox,
  Chip,
  FileDrop,
  Notice,
  ProgressBar,
  RadioGroup,
  SegmentedControl,
  Select,
  Spinner,
  Stepper,
  TextField,
  VisuallyHidden,
} from "@earthal-labs/regolith-ui";
import { AlertTriangle, Check, CircleAlert, Cloud, Globe, Info, Link2, Server, Table2, Upload, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TextKey } from "../i18n/en";
import { useText, type Text } from "../i18n/text";
import { ApiError, waitForJob, type Api, type DatasetSummary, type Finding, type JobRequest, type JobStatus, type SourceType } from "./api";
import { LICENCES, licenceLabel, slugify } from "./licences";

type StepId = "source" | "check" | "details" | "review";
const STEPS: { id: StepId; label: TextKey }[] = [
  { id: "source", label: "step.source" },
  { id: "check", label: "step.check" },
  { id: "details", label: "step.details" },
  { id: "review", label: "step.add" },
];

/** A source's name and hint: a key of the text table, or `name` for words that stay as they are (a product, file formats). */
const SOURCES: { type: SourceType; label: TextKey | { name: string }; hint: TextKey | { name: string }; icon: ReactNode }[] = [
  {
    type: "upload",
    label: "source.upload",
    hint: { name: "Shapefile, GeoPackage, GeoJSON, CSV, GeoTIFF, GeoParquet" },
    icon: <Upload size={20} aria-hidden="true" />,
  },
  { type: "url", label: "source.url", hint: "source.url.hint", icon: <Link2 size={20} aria-hidden="true" /> },
  { type: "arcgis", label: "source.service", hint: "source.service.hint", icon: <Server size={20} aria-hidden="true" /> },
  { type: "wfs", label: "source.wfs", hint: "source.wfs.hint", icon: <Globe size={20} aria-hidden="true" /> },
  { type: "carto", label: { name: "Carto" }, hint: "source.carto.hint", icon: <Table2 size={20} aria-hidden="true" /> },
  { type: "external", label: "source.external", hint: "source.external.hint", icon: <Cloud size={20} aria-hidden="true" /> },
];
const words = (text: TextKey | { name: string }, t: Text) => (typeof text === "string" ? t(text) : text.name);

/** What went wrong, in the reader's language where the viewer wrote the message; the server's own words otherwise. */
const errorText = (e: unknown, t: Text) => (e instanceof ApiError && e.text ? t(e.text.key, e.text.values) : (e as Error).message);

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
  /** Upload new version: the dataset whose data the upload replaces (add.html?update=<id>). */
  update?: string;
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
  mode: "new" | "append" | "replace";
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

/** A size in the language's own digits and decimal mark; the unit letters are the same everywhere. */
function formatBytes(n: number, locale: string): string {
  const number = (value: number, digits: number) => value.toLocaleString(locale, { minimumFractionDigits: digits, maximumFractionDigits: digits });
  if (n < 1024 ** 2) return `${number(Math.max(1, Math.round(n / 1024)), 0)} KB`;
  return n < 1024 ** 3 ? `${number(n / 1024 ** 2, 1)} MB` : `${number(n / 1024 ** 3, 2)} GB`;
}

export function AddDataWizard({ api, datasets, datasetHref, update }: AddDataWizardProps) {
  const t = useText();
  const startDetails: Details = update ? { ...emptyDetails, mode: "replace", appendTo: update } : emptyDetails;
  const [step, setStep] = useState<StepId>("source");
  const [source, setSource] = useState<SourceType>("upload");
  const [files, setFiles] = useState<File[]>([]);
  const [url, setUrl] = useState("");
  const [upload, setUpload] = useState<{ uploadId: string; files: string[] } | null>(null);
  const [progress, setProgress] = useState<{ loaded: number; total: number } | null>(null);
  const [inspect, setInspect] = useState<JobStatus | null>(null);
  const [layers, setLayers] = useState<string[]>([]);
  const [details, setDetails] = useState<Details>(startDetails);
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
      if ((e as Error).name !== "AbortError") setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  }

  async function runPublish() {
    setError(null);
    setBusy(true);
    abort.current = new AbortController();
    try {
      const append = details.mode !== "new";
      const req: JobRequest = {
        kind: "publish",
        source: sourceRequest(),
        target: { collection: append ? details.appendTo : details.id, append, ...(details.mode === "replace" ? { replace: true } : {}) },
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
      if ((e as Error).name !== "AbortError") setError(errorText(e, t));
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
    setDetails(startDetails);
    setError(null);
  }

  // ---- What each step needs before Next -----------------------------------------------------------------------
  const sourceReady = source === "upload" ? files.length > 0 : /^https:\/\/\S+$|^s3:\/\/\S+$/.test(url.trim());
  const idTaken = details.mode === "new" && ids.has(details.id);
  const idValid = /^[a-z0-9][a-z0-9_-]{0,62}$/.test(details.id);
  const detailsReady =
    (details.mode !== "new" ? !!details.appendTo : !!details.title.trim() && idValid && !idTaken) &&
    !!details.license &&
    (details.license !== "other" || /^https:\/\//.test(details.licenseUrl));
  const checkReady = source === "external" || (inspect?.state === "succeeded" && (!isService || layers.length > 0));

  const index = STEPS.findIndex((s) => s.id === step);
  const titleOf: Record<StepId, string> = {
    source: t("source.title"),
    check: t(source === "external" ? "check.title.none" : "check.title"),
    details: t("details.title"),
    review: t(publish?.state === "succeeded" ? "review.title.done" : "review.title"),
  };

  return (
    <div className="regolith-add">
      <Stepper
        steps={STEPS.map((s) => ({ id: s.id, label: t(s.label) }))}
        current={index}
        complete={publish?.state === "succeeded"}
        label={t("step.label")}
        onStepClick={busy || publish ? undefined : (i) => setStep(STEPS[i]!.id)}
      />
      <section className="regolith-add__panel" aria-labelledby="add-step-title">
        <h2 id="add-step-title" ref={heading} tabIndex={-1} className="regolith-add__title">
          {titleOf[step]}
        </h2>

        {error ? (
          <Notice kind="error" title={t("add.failed")} onDismiss={() => setError(null)}>
            <bdi>{error}</bdi>
          </Notice>
        ) : null}

        {step === "source" ? (
          <SourceStep
            uploadOnly={!!update}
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
              <Button onClick={reset}>{t("nav.addMore")}</Button>
              <ButtonLink variant="primary" href={datasetHref(details.mode !== "new" ? details.appendTo : details.id)}>
                {t("nav.view")}
              </ButtonLink>
            </>
          ) : (
            <>
              {index > 0 && !(step === "review" && busy) ? (
                <Button variant="quiet" onClick={() => setStep(STEPS[index - 1]!.id)} disabled={busy && step !== "check"}>
                  {t("nav.back")}
                </Button>
              ) : null}
              {step === "source" ? (
                <Button variant="primary" disabled={!sourceReady} onClick={() => (source === "external" ? setStep("check") : void runCheck())}>
                  {t("nav.next")}
                </Button>
              ) : step === "check" ? (
                inspect?.state === "failed" ? (
                  <Button variant="primary" onClick={() => void runCheck()}>
                    {t("nav.retry")}
                  </Button>
                ) : (
                  <Button variant="primary" disabled={!checkReady} onClick={() => setStep("details")}>
                    {t("nav.next")}
                  </Button>
                )
              ) : step === "details" ? (
                <Button variant="primary" disabled={!detailsReady} onClick={() => setStep("review")}>
                  {t("nav.next")}
                </Button>
              ) : (
                <ActionButton
                  kind="primary"
                  onClick={runPublish}
                  disabled={busy || publish?.state === "running" || publish?.state === "queued"}
                  busyLabel={t("nav.adding")}
                >
                  {t(publish?.state === "failed" ? "nav.retry" : "nav.add")}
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

// ---- Step 1: source -------------------------------------------------------------------------------------------
function SourceStep(props: {
  /** Upload new version takes a file only. */
  uploadOnly?: boolean;
  source: SourceType;
  setSource: (s: SourceType) => void;
  files: File[];
  setFiles: (f: File[]) => void;
  url: string;
  setUrl: (u: string) => void;
}) {
  const { source, setSource, files, setFiles, url, setUrl, uploadOnly } = props;
  const t = useText();
  const chosen = SOURCES.find((s) => s.type === source)!;
  return (
    <>
      {uploadOnly ? null : (
        <RadioGroup
          label={t("step.source")}
          hideLabel
          variant="cards"
          value={source}
          onChange={setSource}
          options={SOURCES.map((s) => ({ value: s.type, label: words(s.label, t), description: words(s.hint, t), media: s.icon }))}
        />
      )}
      {source === "upload" ? (
        <FileDrop files={files} onChange={setFiles} maxSize={5 * 1024 ** 3} hint={t("source.upload.rule")} />
      ) : (
        <TextField
          label={
            source === "external"
              ? t("source.link.data")
              : source === "url"
                ? t("source.link.file")
                : t("source.link.service", { name: words(chosen.label, t) })
          }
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
          hint={t(source === "external" ? "source.external.rule" : "source.fetch.rule")}
        />
      )}
    </>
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
  const t = useText();
  if (source === "external") {
    return <p className="regolith-add__lead">{t("check.linked")}</p>;
  }
  const uploading = source === "upload" && progress && progress.loaded < progress.total && !status;
  return (
    <>
      {source === "upload" && progress ? (
        <ProgressBar
          label={t(progress.loaded >= progress.total ? "check.uploaded" : "check.uploading")}
          value={progress.total ? progress.loaded / progress.total : 1}
          text={t("check.progress", { loaded: formatBytes(progress.loaded, t.locale), total: formatBytes(progress.total, t.locale) })}
          status={progress.loaded >= progress.total ? "success" : "progress"}
        />
      ) : null}
      {!uploading ? <JobSteps status={status} /> : null}
      {status?.state === "failed" ? (
        <Notice kind="error" title={t("check.failed")}>
          <bdi>{status.error}</bdi>
        </Notice>
      ) : null}
      {status?.state === "succeeded" && status.result.layers ? (
        <fieldset className="regolith-layers">
          <legend>{t("check.layers")}</legend>
          {status.result.layers.map((l) => (
            <Checkbox
              key={l.id}
              label={l.name}
              description={l.skipped ? l.reason || t("check.layerSkipped") : undefined}
              checked={layers.includes(l.id)}
              disabled={l.skipped}
              onChange={(on) => setLayers(on ? [...layers, l.id] : layers.filter((x) => x !== l.id))}
            />
          ))}
        </fieldset>
      ) : null}
      {status?.state === "succeeded" && status.result.datasets?.length ? (
        <>
          {status.result.datasets.map((d) => (
            <DatasetFacts key={d.id} dataset={d} />
          ))}
          {status.result.skipped?.length ? (
            <Notice kind="info" title={t("check.leftOut")}>
              {t("check.leftOut.body", { names: status.result.skipped.join(", "), n: status.result.skipped.length })}
            </Notice>
          ) : null}
          <Findings findings={Object.values(status.result.findings ?? {}).flat()} />
        </>
      ) : null}
    </>
  );
}

/** The ingest task's steps by id, so their names read in the reader's language. A step this viewer doesn't know keeps the task's own label. */
const STEP_TEXT: Record<string, TextKey> = {
  fetch: "job.step.fetch",
  convert: "job.step.convert",
  describe: "job.step.describe",
  check: "job.step.check",
  publish: "job.step.publish",
};

function JobSteps({ status }: { status: JobStatus | null }) {
  const t = useText();
  if (!status || status.state === "queued" || !status.steps.length) {
    return (
      <p className="regolith-job__waiting" role="status">
        <Spinner size="sm" /> {t("job.starting")}
      </p>
    );
  }
  return (
    <ol className="regolith-job" aria-label={t("job.progress")}>
      {status.steps.map((s) => (
        <li key={s.id} className={`regolith-job__step regolith-job__step--${s.state}`}>
          <span className="regolith-job__mark" aria-hidden="true">
            {s.state === "done" ? <Check size={16} /> : s.state === "running" ? <Spinner size="sm" /> : s.state === "failed" ? <X size={16} /> : null}
          </span>
          <span>{STEP_TEXT[s.id] ? t(STEP_TEXT[s.id]!) : s.label}</span>
          <VisuallyHidden>
            {s.state === "done"
              ? ` (${t("job.done")})`
              : s.state === "running"
                ? ` (${t("job.running")})`
                : s.state === "failed"
                  ? ` (${t("job.failed")})`
                  : ""}
          </VisuallyHidden>
        </li>
      ))}
    </ol>
  );
}

function DatasetFacts({ dataset }: { dataset: DatasetSummary }) {
  const t = useText();
  const facts: [string, ReactNode][] = [];
  facts.push([t("facts.type"), t(dataset.kind === "raster" ? "facts.raster" : dataset.kind === "vector" ? "facts.vector" : "facts.table")]);
  if (dataset.featureCount != null) facts.push([t(dataset.kind === "vector" ? "facts.features" : "facts.rows"), dataset.featureCount.toLocaleString(t.locale)]);
  if (dataset.geometryTypes?.length) facts.push([t("facts.geometry"), dataset.geometryTypes.join(", ")]);
  if (dataset.items) facts.push([t("facts.items"), dataset.items.toLocaleString(t.locale)]);
  // Coordinates and ISO dates read the same in every language, left to right.
  if (dataset.bbox?.length === 4) facts.push([t("facts.extent"), <bdi dir="ltr">{dataset.bbox.map((n) => n.toFixed(2)).join(", ")}</bdi>]);
  const [start, end] = dataset.interval ?? [];
  if (start) facts.push([t("facts.time"), start === end || !end ? start.slice(0, 10) : t("facts.range", { start: start.slice(0, 10), end: end.slice(0, 10) })]);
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
          <p className="regolith-facts__label">{t("facts.fields")}</p>
          <div className="regolith-chips">
            {dataset.columns.slice(0, 24).map((c) => (
              <Chip key={c} size="sm">
                {c}
              </Chip>
            ))}
            {dataset.columns.length > 24 ? <span className="regolith-muted">{t("facts.more", { n: dataset.columns.length - 24 })}</span> : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Portolan check's findings, minus the ones the Details step fills in. */
const FILLED_BY_DETAILS = new Set(["PTL-PRV-001", "PTL-PRV-002", "PTL-PRV-003", "PTL-AST-010", "PTL-FIL-005", "PTL-PRO-001"]);

function Findings({ findings }: { findings: Finding[] }) {
  const t = useText();
  const open = findings.filter((f) => !FILLED_BY_DETAILS.has(f.rule_id) && f.severity !== "info");
  const unique = [...new Map(open.map((f) => [`${f.rule_id}:${f.message}`, f])).values()];
  if (!unique.length) {
    return (
      <p className="regolith-ok">
        <Check size={16} aria-hidden="true" /> {t("check.ready")}
      </p>
    );
  }
  return (
    <div className="regolith-findings">
      <p className="regolith-facts__label">{t("check.findings")}</p>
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
              <VisuallyHidden>{t(f.severity === "error" ? "check.error" : f.severity === "warning" ? "check.warning" : "check.info")}: </VisuallyHidden>
              <bdi>
                {f.message}
                {f.fix_hint ? <span className="regolith-muted"> {f.fix_hint}</span> : null}
              </bdi>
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
  const t = useText();
  const [tag, setTag] = useState("");
  const addTag = (value: string) => {
    const word = value.trim();
    if (word && !d.keywords.includes(word)) set({ keywords: [...d.keywords, word] });
    if (value === tag) setTag("");
  };
  return (
    <div className="regolith-form">
      {datasets.length && d.mode !== "replace" ? (
        <SegmentedControl
          label={t("details.addAs")}
          options={[
            { value: "new", label: t("details.new") },
            { value: "append", label: t("details.append") },
          ]}
          value={d.mode}
          onChange={(mode) => set({ mode })}
        />
      ) : null}
      {d.mode === "replace" ? null : d.mode === "append" ? (
        <Select
          label={t("details.dataset")}
          hint={t("details.dataset.hint")}
          value={d.appendTo}
          onChange={(appendTo) => set({ appendTo })}
          options={[{ value: "", label: t("details.choose") }, ...datasets.map((x) => ({ value: x.id, label: x.title }))]}
        />
      ) : (
        <>
          <TextField label={t("details.name")} value={d.title} onChange={(title) => set({ title })} required />
          <TextField
            label={t("details.id")}
            value={d.id}
            onChange={(id) => set({ id: id.toLowerCase(), idEdited: true })}
            hint={t("details.id.hint")}
            status={!d.id ? undefined : idTaken || !idValid ? "invalid" : "valid"}
            message={idTaken ? t("details.id.taken") : d.id && !idValid ? t("details.id.invalid") : undefined}
          />
          <TextField label={t("details.description")} multiline rows={4} value={d.description} onChange={(description) => set({ description })} />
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
              label={t("details.tags")}
              value={tag}
              onChange={(v) => {
                const parts = v.split(",");
                setTag(parts.pop() ?? "");
                if (parts.length) set({ keywords: [...new Set([...d.keywords, ...parts.map((p) => p.trim()).filter(Boolean)])] });
              }}
              onBlur={() => addTag(tag)}
              hint={t("details.tags.hint")}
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
      <Select
        label={t("details.licence")}
        value={d.license}
        onChange={(license) => set({ license })}
        options={LICENCES.map((l) => ({ value: l.id, label: licenceLabel(l, t) }))}
      />
      {d.license === "other" ? (
        <TextField label={t("details.licence.link")} value={d.licenseUrl} onChange={(licenseUrl) => set({ licenseUrl })} inputMode="url" required />
      ) : null}
      <div className="regolith-form__pair">
        <TextField label={t("details.provider")} value={d.provider} onChange={(provider) => set({ provider })} hint={t("details.provider.hint")} />
        <TextField
          label={t("details.providerLink")}
          value={d.providerUrl}
          onChange={(providerUrl) => set({ providerUrl })}
          inputMode="url"
          placeholder="https://"
          hint={t("details.providerLink.hint")}
        />
      </div>
      {dataset?.kind === "raster" || d.mode === "append" ? (
        <TextField
          label={t("details.date")}
          type="datetime-local"
          value={d.datetime}
          onChange={(datetime) => set({ datetime })}
          hint={t("details.date.hint")}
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
  const t = useText();
  const known = LICENCES.find((l) => l.id === d.license);
  const rows: [string, ReactNode][] = [
    [t("step.source"), source === "upload" ? t("review.files", { n: files.length }) : url],
    ...(layers ? ([[t("review.layers"), layers.toLocaleString(t.locale)]] as [string, ReactNode][]) : []),
    d.mode === "replace" ? [t("review.newVersionOf"), d.appendTo] : d.mode === "append" ? [t("review.addsTo"), d.appendTo] : [t("details.name"), d.title],
    ...(d.mode === "new" ? ([[t("details.id"), d.id]] as [string, ReactNode][]) : []),
    [t("details.licence"), known ? licenceLabel(known, t) : d.license],
    ...(d.provider ? ([[t("details.provider"), d.provider]] as [string, ReactNode][]) : []),
    ...(d.keywords.length ? ([[t("details.tags"), d.keywords.join(", ")]] as [string, ReactNode][]) : []),
    ...(d.datetime ? ([[t("details.date"), d.datetime.replace("T", " ")]] as [string, ReactNode][]) : []),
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
      {status ? <JobSteps status={status} /> : null}
      {status?.state === "failed" ? (
        <Notice kind="error" title={t("review.failed")}>
          <bdi>{status.error}</bdi>
        </Notice>
      ) : null}
      {status?.state === "succeeded" ? (
        <Notice kind="success" title={t("review.published")}>
          {t("review.published.body")}
        </Notice>
      ) : null}
    </>
  );
}
