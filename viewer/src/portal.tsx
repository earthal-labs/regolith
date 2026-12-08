import "./setup";
import { CatalogPortalApp } from "@earthal-labs/regolith-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Boot } from "./Boot";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Boot render={(config) => <CatalogPortalApp catalogUrl={config.catalogUrl} title={config.title} subtitle={<a href="./">Open the map</a>} />} />
  </StrictMode>,
);
