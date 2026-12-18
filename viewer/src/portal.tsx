import "./setup";
import "./receipt/receipt.css";
import { CatalogPortalApp } from "@earthal-labs/regolith-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { useBackends } from "./backends";
import { Boot } from "./Boot";
import type { ViewerConfig } from "./config";
import { DEPLOYMENT_TAB, HOME_DEFAULTS } from "./i18n/site";
import { ViewerText } from "./i18n/text";
import { ReceiptBody } from "./receipt/ReceiptApp";

/** The portal: Home, Datasets (datasets and web maps, each with an item page) and the user menu's pages. A map opens in the Map tab. */
function PortalPage({ config }: { config: ViewerConfig }) {
  const { auth, portal, webMaps, catalogFetch } = useBackends(config);
  return (
    <CatalogPortalApp
      catalogUrl={config.catalogUrl}
      title={config.title}
      fetch={catalogFetch}
      auth={auth}
      portal={portal}
      webMaps={webMaps}
      addHref="./add.html"
      updateHref={(id) => `./add.html?update=${encodeURIComponent(id)}`}
      // Cognito here takes no sign-ups: people join by invitation, so joining by email domain isn't offered.
      domainJoin={false}
      mapViewerHref={(id) => `./?webmap=${encodeURIComponent(id)}`}
      home
      homeDefaults={HOME_DEFAULTS}
      mapHref="./"
      // Organization > Deployment: everything the stack made in the AWS account, for administrators.
      organizationSections={
        auth
          ? [
              {
                id: "receipt",
                label: DEPLOYMENT_TAB,
                privilege: "portal:configure",
                content: (
                  <ViewerText>
                    <div className="regolith-receipt">
                      <ReceiptBody config={config} auth={auth} />
                    </div>
                  </ViewerText>
                ),
              },
            ]
          : undefined
      }
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Boot render={(config) => <PortalPage config={config} />} />
  </StrictMode>,
);
