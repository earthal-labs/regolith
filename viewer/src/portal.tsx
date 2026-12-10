import "./setup";
import { CatalogPortalApp } from "@earthal-labs/regolith-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { useBackends } from "./backends";
import { Boot } from "./Boot";
import type { ViewerConfig } from "./config";

/** What a fresh install's Home and Datasets say until an administrator designs the home page (Organization > Home page). */
const HOME_DEFAULTS = {
  title: "Start exploring.",
  tagline: "Search public maps and data, view them in seconds, and download them for your own use.",
};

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
      mapViewerHref={(id) => `./?webmap=${encodeURIComponent(id)}`}
      home
      homeDefaults={HOME_DEFAULTS}
      mapHref="./"
    />
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Boot render={(config) => <PortalPage config={config} />} />
  </StrictMode>,
);
