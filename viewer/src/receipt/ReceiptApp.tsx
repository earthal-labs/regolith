// The install receipt page (receipt.html): everything this stack made in the AWS account, read live from CloudFormation
// by the API (GET api/receipt, administrators only) and explained by Regolith's inventory (docs/resources.md).
import { Button, ButtonLink, EmptyState, FormSections, Loader, Notice, SitePage } from "@earthal-labs/regolith-ui";
import { Download, ExternalLink, LogIn, ShieldAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useBackends, type Backends } from "../backends";
import type { ViewerConfig } from "../config";
import { useText, ViewerText, withParts } from "../i18n/text";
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

const when = (iso: string, locale: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) : "";
};
const day = (iso: string, locale: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toLocaleDateString(locale, { dateStyle: "medium" }) : "";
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
      <ViewerText>
        <div className="regolith-addmain regolith-receipt">
          <ReceiptHeading />
          <ReceiptBody config={config} auth={backends.auth} demo={demo} />
        </div>
      </ViewerText>
    </SitePage>
  );
}

function ReceiptHeading() {
  const t = useText();
  return <h1 className="regolith-addmain__h1">{t("receipt.title")}</h1>;
}

/**
 * The receipt with its loading, sign-in and error states, without a page around it: receipt.html wraps it in a page, and
 * the portal shows it as Organization > Deployment. Draw it inside `ViewerText`.
 */
export function ReceiptBody({ config, auth: given, demo }: { config: ViewerConfig; auth: Backends["auth"]; demo?: Receipt }) {
  const t = useText();
  const auth = demo ? undefined : given;
  const signedIn = auth?.status === "signed-in";
  const getToken = auth?.getToken;
  const [state, setState] = useState<State>({ phase: "idle" });

  // The API's own words when it sends some; ours, in the reader's language, when it sends none.
  const answered = (body: { error?: string; message?: string }, status: number) =>
    body.error ?? body.message ?? t("common.apiAnswered", { status: String(status) });
  const lost = t("receipt.failed.body");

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
        if (!res.ok) setState({ phase: "error", status: res.status, message: body.error ?? body.message ?? "" });
        else setState({ phase: "done", receipt: body as Receipt });
      } catch {
        if (live) setState({ phase: "error", status: 0, message: "" });
      }
    })();
    return () => {
      live = false;
    };
  }, [signedIn, getToken, config.api]);

  // Delete site: the API checks the administrator and the typed name again, then starts the stack's delete.
  const deleteSite = async (deleteData: boolean): Promise<DeleteSiteResult> => {
    if (state.phase !== "done") throw new Error(t("receipt.notLoaded"));
    const token = await getToken?.();
    const res = await fetch(new URL(`${(config.api ?? "api").replace(/\/+$/, "")}/site/delete`, document.baseURI), {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ confirm: state.receipt.stack.name, deleteData }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(answered(body, res.status));
    return body as DeleteSiteResult;
  };

  let body;
  if (demo)
    body = <ReceiptView receipt={demo} onDelete={async () => ({ consoleUrl: demo.consoleUrl ?? "https://console.aws.amazon.com/cloudformation/home" })} />;
  else if (!auth) {
    body = (
      <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading={t("receipt.noSignIn")}>
        <p>{withParts(t("receipt.noSignIn.body"), { command: <code>pnpm stack:receipt</code> })}</p>
      </EmptyState>
    );
  } else if (auth.status === "loading") body = <Loader label={t("common.checkingSignIn")} />;
  else if (!signedIn)
    body = (
      <EmptyState
        icon={<LogIn size={32} aria-hidden="true" />}
        heading={t("receipt.signIn")}
        action={
          <Button variant="primary" onClick={() => void auth.signIn?.()}>
            {t("common.signIn")}
          </Button>
        }
      />
    );
  else if (state.phase === "error") {
    // Status 0: the request never arrived.
    const message = state.message || (state.status ? answered({}, state.status) : lost);
    body =
      state.status === 403 || state.status === 401 ? (
        <EmptyState icon={<ShieldAlert size={32} aria-hidden="true" />} heading={t("receipt.admins")}>
          <p>
            <bdi>{message}</bdi>
          </p>
        </EmptyState>
      ) : (
        <Notice kind="error" title={t("receipt.failed")}>
          <bdi>{message}</bdi>
        </Notice>
      );
  } else if (state.phase !== "done") body = <Loader label={t("receipt.reading")} />;
  else body = <ReceiptView receipt={state.receipt} onDelete={deleteSite} />;
  return body;
}

/** The receipt itself: a few facts, then one section per part of the stack, closed until opened. */
export function ReceiptView({ receipt, onDelete }: { receipt: Receipt; onDelete?: (deleteData: boolean) => Promise<DeleteSiteResult> }) {
  const t = useText();
  const groups = useMemo(() => {
    const known = [...receipt.components, { id: "other", title: t("receipt.other"), summary: "" }];
    return known
      .map((c) => ({ ...c, rows: receipt.resources.filter((r) => r.component === c.id), also: receipt.also.filter((a) => a.component === c.id) }))
      .filter((g) => g.rows.length);
  }, [receipt, t]);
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
              <ButtonLink href={receipt.consoleUrl} external icon={<ExternalLink size={16} aria-hidden="true" />}>
                {t("receipt.console")}
              </ButtonLink>
            ) : null}
            <ButtonLink href={download} download={`regolith-receipt-${receipt.stack.name}.json`} icon={<Download size={16} aria-hidden="true" />}>
              {t("receipt.download")}
            </ButtonLink>
          </div>
        </div>
        <dl className="regolith-receipt__facts">
          {receipt.deployment?.version ? (
            <div>
              <dt>{t("receipt.version")}</dt>
              <dd>{receipt.deployment.version}</dd>
            </div>
          ) : null}
          {receipt.deployment?.id ? (
            <div className="regolith-receipt__fact--wide">
              <dt>{t("receipt.deploymentId")}</dt>
              <dd className="regolith-receipt__id" title={t("receipt.deploymentId.hint")}>
                {receipt.deployment.id}
              </dd>
            </div>
          ) : null}
          <div>
            <dt>{t("receipt.resources")}</dt>
            <dd>{receipt.resources.length.toLocaleString(t.locale)}</dd>
          </div>
          {region ? (
            <div>
              <dt>{t("receipt.region")}</dt>
              <dd>{region}</dd>
            </div>
          ) : null}
          <div>
            <dt>{t("receipt.installed")}</dt>
            <dd title={when(receipt.stack.created, t.locale)}>{day(receipt.stack.created, t.locale)}</dd>
          </div>
          {receipt.stack.updated ? (
            <div>
              <dt>{t("receipt.updated")}</dt>
              <dd title={when(receipt.stack.updated, t.locale)}>{day(receipt.stack.updated, t.locale)}</dd>
            </div>
          ) : null}
        </dl>
      </section>
      <h2 className="regolith-receipt__heading">{t("receipt.resources")}</h2>
      {problems ? <Notice kind="warning" title={t("receipt.unfinished", { n: problems })} /> : null}
      <FormSections
        headingLevel={2}
        sections={groups.map((g) => {
          const bad = g.rows.filter((r) => !ok(r.status)).length;
          return {
            id: g.id,
            title: g.title,
            preview: bad ? t("receipt.notFinished", { n: bad }) : g.rows.length.toLocaleString(t.locale),
            invalid: bad > 0,
            children: (
              <>
                <ul className="regolith-receipt__list">
                  {g.rows.map((r) => (
                    <li key={r.logicalId} className="regolith-receipt__item">
                      <div className="regolith-receipt__head">
                        <bdi className="regolith-receipt__title">{r.title}</bdi>
                        {ok(r.status) ? null : (
                          <span className="regolith-receipt__status regolith-receipt__status--bad regolith-receipt__cap">
                            {r.status.replace(/_/g, " ").toLowerCase()}
                          </span>
                        )}
                      </div>
                      <p className="regolith-receipt__purpose">
                        <bdi>{r.purpose}</bdi>
                      </p>
                      <dl className="regolith-receipt__meta">
                        <div>
                          <dt>{t("receipt.name")}</dt>
                          <dd>
                            <code className="regolith-receipt__id" title={r.type}>
                              {r.physicalId || t("receipt.none")}
                            </code>
                          </dd>
                        </div>
                        {r.cost ? (
                          <div>
                            <dt>{t("receipt.cost")}</dt>
                            <dd>
                              <bdi>{r.cost}</bdi>
                            </dd>
                          </div>
                        ) : null}
                        <div>
                          <dt>{t("receipt.onDelete")}</dt>
                          <dd>
                            <bdi>{r.onDelete}</bdi>
                          </dd>
                        </div>
                      </dl>
                    </li>
                  ))}
                  {g.also.map((a) => (
                    <li key={a.title} className="regolith-receipt__item">
                      <bdi className="regolith-receipt__title">{a.title}</bdi>
                      <p className="regolith-receipt__purpose">
                        <bdi>{a.purpose}</bdi>
                      </p>
                      {a.cost ? (
                        <dl className="regolith-receipt__meta">
                          <div>
                            <dt>{t("receipt.cost")}</dt>
                            <dd>
                              <bdi>{a.cost}</bdi>
                            </dd>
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
