// The install receipt page (receipt.html): everything this stack made in the AWS account, read live from CloudFormation
// by the API (GET api/receipt, administrators only) and explained by Regolith's inventory (docs/resources.md).
import { EmptyState, Loader, Notice, SitePage } from "@earthal-labs/regolith-ui";
import { Download, LogIn, ReceiptText, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useBackends, type Backends } from "../backends";
import type { ViewerConfig } from "../config";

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
}

type State = { phase: "idle" | "loading" } | { phase: "error"; status: number; message: string } | { phase: "done"; receipt: Receipt };

const when = (iso: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "";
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
        <h1 className="regolith-addmain__h1">Install receipt</h1>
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

  let body;
  if (demo) body = <ReceiptView receipt={demo} />;
  else if (!auth) {
    body = (
      <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading="This stack has no sign-in">
        <p>
          The receipt is for administrators. Without sign-in (SignIn is None), see the stack's Resources tab in the CloudFormation console, or run{" "}
          <code>pnpm stack:receipt</code> from a computer with AWS credentials.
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
      >
        <p>Only administrators can see what the stack installed.</p>
      </EmptyState>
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
  else body = <ReceiptView receipt={state.receipt} />;
  return body;
}

/** The receipt itself: a summary, then each part of the stack with what it holds. */
export function ReceiptView({ receipt }: { receipt: Receipt }) {
  const groups = useMemo(() => {
    const known = [...receipt.components, { id: "other", title: "Not in Regolith's inventory", summary: "Report these: every resource should be described." }];
    return known
      .map((c) => ({ ...c, rows: receipt.resources.filter((r) => r.component === c.id), also: receipt.also.filter((a) => a.component === c.id) }))
      .filter((g) => g.rows.length);
  }, [receipt]);
  const problems = receipt.resources.filter((r) => !ok(r.status)).length;
  const download = useMemo(() => URL.createObjectURL(new Blob([JSON.stringify(receipt, null, 2)], { type: "application/json" })), [receipt]);
  useEffect(() => () => URL.revokeObjectURL(download), [download]);

  return (
    <div className="regolith-receipt__body">
      <p className="regolith-add__lead">
        Everything the <strong>{receipt.stack.name}</strong> stack made in this AWS account, read from CloudFormation just now. Each resource is tagged{" "}
        <code>regolith:component</code> with its part below, so AWS Billing can show what each part costs.
      </p>
      <dl className="regolith-receipt__facts">
        <div>
          <dt>Status</dt>
          <dd>{receipt.stack.status.replace(/_/g, " ").toLowerCase()}</dd>
        </div>
        <div>
          <dt>Resources</dt>
          <dd>{receipt.resources.length}</dd>
        </div>
        <div>
          <dt>Installed</dt>
          <dd>{when(receipt.stack.created)}</dd>
        </div>
        {receipt.stack.updated ? (
          <div>
            <dt>Last updated</dt>
            <dd>{when(receipt.stack.updated)}</dd>
          </div>
        ) : null}
      </dl>
      {problems ? (
        <Notice kind="warning" title={`${problems} resource${problems === 1 ? " isn't" : "s aren't"} in a finished state`}>
          Check the stack's Events tab in the CloudFormation console.
        </Notice>
      ) : null}
      <p className="regolith-receipt__actions">
        <a className="rgl-button" href={download} download={`regolith-receipt-${receipt.stack.name}.json`}>
          <Download size={16} aria-hidden="true" />
          <span>Download as JSON</span>
        </a>
      </p>
      {groups.map((g) => (
        <section key={g.id} className="regolith-add__panel regolith-receipt__group" aria-labelledby={`receipt-${g.id}`}>
          <header>
            <h2 id={`receipt-${g.id}`} className="regolith-add__title">
              {g.title} <span className="regolith-muted">({g.rows.length})</span>
            </h2>
            <p className="regolith-add__lead">{g.summary}</p>
          </header>
          <ul className="regolith-receipt__list">
            {g.rows.map((r) => (
              <li key={r.logicalId} className="regolith-receipt__item">
                <div className="regolith-receipt__head">
                  <span className="regolith-receipt__title">{r.title}</span>
                  <span className={ok(r.status) ? "regolith-receipt__status" : "regolith-receipt__status regolith-receipt__status--bad"}>
                    {r.status.replace(/_/g, " ").toLowerCase()}
                  </span>
                </div>
                <p className="regolith-receipt__purpose">{r.purpose}</p>
                <dl className="regolith-receipt__meta">
                  <div>
                    <dt>Type</dt>
                    <dd>
                      <code>{r.type}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Name or id</dt>
                    <dd>
                      <code className="regolith-receipt__id">{r.physicalId || "none"}</code>
                    </dd>
                  </div>
                  {r.cost ? (
                    <div>
                      <dt>Cost</dt>
                      <dd>{r.cost}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt>If you delete the stack</dt>
                    <dd>{r.onDelete}</dd>
                  </div>
                </dl>
              </li>
            ))}
          </ul>
          {g.also.length ? (
            <div className="regolith-receipt__also">
              <h3>Also, outside CloudFormation's list</h3>
              <ul>
                {g.also.map((a) => (
                  <li key={a.title}>
                    <strong>{a.title}.</strong> {a.purpose} {a.cost}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </section>
      ))}
      <p className="regolith-muted regolith-receipt__footer">
        <ReceiptText size={14} aria-hidden="true" /> Read {when(receipt.generated)}. Resource purposes and costs: docs/resources.md in the Regolith repository.
      </p>
    </div>
  );
}
