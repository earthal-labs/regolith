// The install receipt page (receipt.html): everything this stack made in the AWS account, read live from CloudFormation
// by the API (GET api/receipt, administrators only) and explained by Regolith's inventory (docs/resources.md).
import { EmptyState, FormSections, Loader, Notice, SitePage } from "@earthal-labs/regolith-ui";
import { Download, ExternalLink, LogIn, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useBackends, type Backends } from "../backends";
import type { ViewerConfig } from "../config";
import { DeleteSite, type DeleteSiteResult } from "./DeleteSite";

export interface ReceiptResource {
  logicalId: string;
  physicalId: string;
  type: string;
  status: string;
  updated: string;
  component: string;
  title: string;
  purpose: string;
  cost: string;
  onDelete: string;
}
export interface Receipt {
  generated: string;
  stack: {
    name: string;
    status: string;
    description: string;
    created: string;
    updated: string;
    parameters: { key: string; value: string }[];
    outputs: { key: string; value: string }[];
  };
  components: { id: string; title: string; summary: string }[];
  resources: ReceiptResource[];
  also: { component: string; title: string; purpose: string; cost: string }[];
  /** The stack's page in the CloudFormation console. */
  consoleUrl?: string;
  /** This site's deployment id (every resource's regolith:deployment tag) and the Regolith release it runs. */
  deployment?: { id: string; version: string };
}

type State = { phase: "idle" | "loading" } | { phase: "error"; status: number; message: string } | { phase: "done"; receipt: Receipt };

const when = (iso: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
};
const day = (iso: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(undefined, { dateStyle: "medium" }) : "";
};
const ok = (status: string) => /_COMPLETE$/.test(status) && !/ROLLBACK|DELETE/.test(status);

/** `demo` (dev server only, ?demo) shows a made-up receipt without sign-in, for working on the page without a stack. */
export function ReceiptApp({ config, demo }: { config: ViewerConfig; demo?: Receipt }) {
  const backends = useBackends(config);
  return (
    <SitePage
      catalogUrl={config.catalogUrl}
      title={config.title}
      fetch={backends.catalogFetch}
      auth={demo ? undefined : backends.auth}
      portal={backends.portal}
      portalHref="./portal.html"
      home
      mapHref="./"
      inside
    >
      <div className="regolith-addmain regolith-receipt">
        <h1 className="regolith-addmain__h1">Deployment</h1>
        <ReceiptBody config={config} auth={backends.auth} demo={demo} />
      </div>
    </SitePage>
  );
}

/**
 * The receipt with its loading, sign-in and error states, without a page around it: receipt.html wraps it in a page, and
 * the portal shows it as Organization > Install receipt.
 */
export function ReceiptBody({ config, auth: given, demo }: { config: ViewerConfig; auth: Backends["auth"]; demo?: Receipt }) {
  const auth = demo ? undefined : given;
  const signedIn = auth?.status === "signed-in";
  const getToken = auth?.getToken;
  const [state, setState] = useState<State>({ phase: "idle" });

  useEffect(() => {
    if (!signedIn || !getToken) return;
    let live = true;
    setState({ phase: "loading" });
    void (async () => {
      try {
        const token = await getToken();
        const res = await fetch(new URL(`${(config.api ?? "api").replace(/\/+$/, "")}/receipt`, document.baseURI), {
          headers: token ? { authorization: `Bearer ${token}` } : {},
          cache: "no-store",
        });
        const body = await res.json().catch(() => ({}));
        if (!live) return;
        if (!res.ok) setState({ phase: "error", status: res.status, message: body.error ?? body.message ?? `The API answered ${res.status}.` });
        else setState({ phase: "done", receipt: body as Receipt });
      } catch {
        if (live) setState({ phase: "error", status: 0, message: "The receipt couldn't be loaded. Check your connection and reload." });
      }
    })();
    return () => {
      live = false;
    };
  }, [signedIn, getToken, config.api]);

  // Delete site: the API checks the administrator and the typed name again, then starts the stack's delete.
  const deleteSite = async (deleteData: boolean): Promise<DeleteSiteResult> => {
    if (state.phase !== "done") throw new Error("The deployment hasn't loaded.");
    const token = await getToken?.();
    const res = await fetch(new URL(`${(config.api ?? "api").replace(/\/+$/, "")}/site/delete`, document.baseURI), {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ confirm: state.receipt.stack.name, deleteData }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? body.message ?? `The API answered ${res.status}.`);
    return body as DeleteSiteResult;
  };

  let body;
  if (demo)
    body = <ReceiptView receipt={demo} onDelete={async () => ({ consoleUrl: demo.consoleUrl ?? "https://console.aws.amazon.com/cloudformation/home" })} />;
  else if (!auth) {
    body = (
      <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading="This stack has no sign-in">
        <p>
          Run <code>pnpm stack:receipt</code> with AWS credentials instead.
        </p>
      </EmptyState>
    );
  } else if (auth.status === "loading") body = <Loader label="Checking your sign-in" />;
  else if (!signedIn)
    body = (
      <EmptyState
        icon={<LogIn size={32} aria-hidden="true" />}
        heading="Sign in to see the receipt"
        action={
          <button type="button" className="rgl-button rgl-button--primary" onClick={() => void auth.signIn?.()}>
            Sign in
          </button>
        }
      />
    );
  else if (state.phase === "error")
    body =
      state.status === 403 || state.status === 401 ? (
        <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading="For administrators">
          <p>{state.message}</p>
        </EmptyState>
      ) : (
        <Notice kind="error" title="The receipt couldn't be loaded">
          {state.message}
        </Notice>
      );
  else if (state.phase !== "done") body = <Loader label="Reading the stack from CloudFormation" />;
  else body = <ReceiptView receipt={state.receipt} onDelete={deleteSite} />;
  return body;
}

/** The receipt itself: a few facts, then one section per part of the stack, closed until opened. */
export function ReceiptView({ receipt, onDelete }: { receipt: Receipt; onDelete?: (deleteData: boolean) => Promise<DeleteSiteResult> }) {
  const groups = useMemo(() => {
    const known = [...receipt.components, { id: "other", title: "Not in the inventory", summary: "" }];
    return known
      .map((c) => ({ ...c, rows: receipt.resources.filter((r) => r.component === c.id), also: receipt.also.filter((a) => a.component === c.id) }))
      .filter((g) => g.rows.length);
  }, [receipt]);
  const problems = receipt.resources.filter((r) => !ok(r.status)).length;
  const region = receipt.consoleUrl ? (/[?&]region=([a-z0-9-]+)/.exec(receipt.consoleUrl)?.[1] ?? "") : "";
  const download = useMemo(() => URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" })), [receipt]);
  useEffect(() => () => URL.revokeObjectURL(download), [download]);

  return (
    <div className="regolith-receipt__body">
      <section className="regolith-receipt__card regolith-receipt__summary" aria-labelledby="regolith-receipt-stack">
        <div className="regolith-receipt__top">
          <div className="regolith-receipt__name">
            <h2 id="regolith-receipt-stack">{receipt.stack.name}</h2>
            <span className={`regolith-receipt__status regolith-receipt__cap${ok(receipt.stack.status) ? "" : " regolith-receipt__status--bad"}`}>
              {receipt.stack.status.replace(/_/g, " ").toLowerCase()}
            </span>
          </div>
          <div className="regolith-receipt__links">
            {receipt.consoleUrl ? (
              <a className="rgl-button" href={receipt.consoleUrl} target="_blank" rel="noreferrer">
                <ExternalLink size={16} aria-hidden="true" />
                <span>AWS console</span>
              </a>
            ) : null}
            <a className="rgl-button" href={download} download={`regolith-receipt-${receipt.stack.name}.json`}>
              <Download size={16} aria-hidden="true" />
              <span>Download</span>
            </a>
          </div>
        </div>
        <dl className="regolith-receipt__facts">
          {receipt.deployment?.version ? (
            <div>
              <dt>Regolith version</dt>
              <dd>{receipt.deployment.version}</dd>
            </div>
          ) : null}
          {receipt.deployment?.id ? (
            <div className="regolith-receipt__fact--wide">
              <dt>Deployment ID</dt>
              <dd className="regolith-receipt__id" title="Every resource of this site is tagged regolith:deployment with this id">
                {receipt.deployment.id}
              </dd>
            </div>
          ) : null}
          <div>
            <dt>Resources</dt>
            <dd>{receipt.resources.length}</dd>
          </div>
          {region ? (
            <div>
              <dt>Region</dt>
              <dd>{region}</dd>
            </div>
          ) : null}
          <div>
            <dt>Installed</dt>
            <dd title={when(receipt.stack.created)}>{day(receipt.stack.created)}</dd>
          </div>
          {receipt.stack.updated ? (
            <div>
              <dt>Last updated</dt>
              <dd title={when(receipt.stack.updated)}>{day(receipt.stack.updated)}</dd>
            </div>
          ) : null}
        </dl>
      </section>
      <h2 className="regolith-receipt__heading">Resources</h2>
      {problems ? <Notice kind="warning" title={`${problems} resource${problems === 1 ? " isn't" : "s aren't"} finished`} /> : null}
      <FormSections
        headingLevel={2}
        sections={groups.map((g) => {
          const bad = g.rows.filter((r) => !ok(r.status)).length;
          return {
            id: g.id,
            title: g.title,
            preview: bad ? `${bad} not finished` : `${g.rows.length}`,
            invalid: bad > 0,
            children: (
              <>
                <ul className="regolith-receipt__list">
                  {g.rows.map((r) => (
                    <li key={r.logicalId} className="regolith-receipt__item">
                      <div className="regolith-receipt__head">
                        <span className="regolith-receipt__title">{r.title}</span>
                        {ok(r.status) ? null : (
                          <span className="regolith-receipt__status regolith-receipt__status--bad regolith-receipt__cap">
                            {r.status.replace(/_/g, " ").toLowerCase()}
                          </span>
                        )}
                      </div>
                      <p className="regolith-receipt__purpose">{r.purpose}</p>
                      <dl className="regolith-receipt__meta">
                        <div>
                          <dt>Name</dt>
                          <dd>
                            <code className="regolith-receipt__id" title={r.type}>
                              {r.physicalId || "none"}
                            </code>
                          </dd>
                        </div>
                        {r.cost ? (
                          <div>
                            <dt>Cost</dt>
                            <dd>{r.cost}</dd>
                          </div>
                        ) : null}
                        <div>
                          <dt>On stack delete</dt>
                          <dd>{r.onDelete}</dd>
                        </div>
                      </dl>
                    </li>
                  ))}
                  {g.also.map((a) => (
                    <li key={a.title} className="regolith-receipt__item">
                      <span className="regolith-receipt__title">{a.title}</span>
                      <p className="regolith-receipt__purpose">{a.purpose}</p>
                      {a.cost ? (
                        <dl className="regolith-receipt__meta">
                          <div>
                            <dt>Cost</dt>
                            <dd>{a.cost}</dd>
                          </div>
                        </dl>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </>
            ),
          };
        })}
      />
      {onDelete ? (
        <DeleteSite
          stackName={receipt.stack.name}
          catalogGoesWithStack={receipt.stack.parameters.some((p) => p.key === "CatalogOnDelete" && p.value === "Delete")}
          onDelete={onDelete}
        />
      ) : null}
    </div>
  );
}
