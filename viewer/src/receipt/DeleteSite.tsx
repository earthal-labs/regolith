// Organization > Deployment: Delete site. Removes this Regolith stack from the AWS account, and the catalog's data too
// when the administrator ticks the box. The API checks the typed stack name again; the browser only asks.
import { ActionButton, Dialog, TextField } from "@earthal-labs/regolith-ui";
import { ExternalLink, Trash2 } from "lucide-react";
import { useId, useState } from "react";

export interface DeleteSiteResult {
  /** The stack's page in the CloudFormation console, to watch the delete or finish it by hand. */
  consoleUrl: string;
}

export interface DeleteSiteProps {
  /** The stack's name: what the administrator types to confirm. */
  stackName: string;
  /** The stack was installed with CatalogOnDelete=Delete: the catalog goes with it, so the box is ticked and fixed. */
  catalogGoesWithStack?: boolean;
  /** Sends the delete. Rejects with a readable message. */
  onDelete: (deleteData: boolean) => Promise<DeleteSiteResult>;
}

export function DeleteSite({ stackName, catalogGoesWithStack = false, onDelete }: DeleteSiteProps) {
  const [open, setOpen] = useState(false);
  const [chosen, setDeleteData] = useState(false);
  const deleteData = catalogGoesWithStack || chosen;
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<DeleteSiteResult | null>(null);
  const boxId = useId();
  const matches = typed.trim() === stackName;
  const close = () => {
    setOpen(false);
    setTyped("");
    setDeleteData(false);
    setError(null);
  };

  if (done)
    return (
      <div className="regolith-receipt__card regolith-deletesite__card regolith-deletesite--done" role="status">
        <p>Deleting the site. It goes offline in a few minutes.</p>
        <a className="rgl-button" href={done.consoleUrl} target="_blank" rel="noreferrer">
          <ExternalLink size={16} aria-hidden="true" />
          <span className="rgl-trim">Watch in AWS</span>
        </a>
      </div>
    );

  return (
    <section className="regolith-deletesite" aria-labelledby="regolith-deletesite-title">
      <h2 id="regolith-deletesite-title" className="regolith-receipt__heading">
        Delete site
      </h2>
      <div className="regolith-receipt__card regolith-deletesite__card">
        <span>Remove this site and its AWS resources</span>
        <button type="button" className="rgl-button rgl-button--danger" onClick={() => setOpen(true)}>
          <Trash2 size={16} aria-hidden="true" />
          <span className="rgl-trim">Delete site</span>
        </button>
      </div>
      <Dialog
        open={open}
        onClose={close}
        heading="Delete this site?"
        size="sm"
        className="rgl-confirm regolith-deletesite__dialog"
        footer={
          <div className="rgl-formactions">
            <button type="button" className="rgl-button" onClick={close}>
              <span className="rgl-trim">Cancel</span>
            </button>
            <ActionButton
              kind="danger"
              disabled={!matches}
              busyLabel="Deleting"
              successLabel="Deleting"
              errorLabel="Couldn't delete"
              onClick={async () => {
                setError(null);
                try {
                  setDone(await onDelete(deleteData));
                } catch (e) {
                  setError(e instanceof Error ? e.message : String(e));
                  throw e;
                }
              }}
            >
              Delete site
            </ActionButton>
          </div>
        }
      >
        <p>Everyone loses access, and every AWS resource of {stackName} is removed. This can&rsquo;t be undone.</p>
        <label className="regolith-deletesite__check" htmlFor={boxId}>
          <input id={boxId} type="checkbox" checked={deleteData} disabled={catalogGoesWithStack} onChange={(e) => setDeleteData(e.target.checked)} />
          <span>Also delete the catalog and its data</span>
        </label>
        <TextField label={`Type ${stackName} to confirm`} value={typed} onChange={setTyped} autoComplete="off" />
        {error ? (
          <p className="rgl-error" role="alert">
            {error}
          </p>
        ) : null}
      </Dialog>
    </section>
  );
}
