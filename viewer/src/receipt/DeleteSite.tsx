// Organization > Deployment: Delete site. Removes this Regolith stack from the AWS account, and the catalog's data too
// when the administrator ticks the box. The API checks the typed stack name again; the browser only asks.
import { Button, ButtonLink, Checkbox, ConfirmDialog } from "@earthal-labs/regolith-ui";
import { ExternalLink, Trash2 } from "lucide-react";
import { useState } from "react";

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
  const [done, setDone] = useState<DeleteSiteResult | null>(null);
  const close = () => {
    setOpen(false);
    setDeleteData(false);
  };

  if (done)
    return (
      <div className="regolith-receipt__card regolith-deletesite__card regolith-deletesite--done" role="status">
        <p>Deleting the site. It goes offline in a few minutes.</p>
        <ButtonLink href={done.consoleUrl} external icon={<ExternalLink size={16} aria-hidden="true" />}>
          Watch in AWS
        </ButtonLink>
      </div>
    );

  return (
    <section className="regolith-deletesite" aria-labelledby="regolith-deletesite-title">
      <h2 id="regolith-deletesite-title" className="regolith-receipt__heading">
        Delete site
      </h2>
      <div className="regolith-receipt__card regolith-deletesite__card">
        <span>Remove this site and its AWS resources</span>
        <Button variant="danger" onClick={() => setOpen(true)} icon={<Trash2 size={16} aria-hidden="true" />}>
          Delete site
        </Button>
      </div>
      <ConfirmDialog
        open={open}
        onClose={close}
        kind="danger"
        heading="Delete this site?"
        confirmLabel="Delete site"
        confirmText={stackName}
        onConfirm={async () => setDone(await onDelete(deleteData))}
      >
        <p>Everyone loses access, and every AWS resource of {stackName} is removed. This can&rsquo;t be undone.</p>
        <Checkbox label="Also delete the catalog and its data" checked={deleteData} disabled={catalogGoesWithStack} onChange={setDeleteData} />
      </ConfirmDialog>
    </section>
  );
}
