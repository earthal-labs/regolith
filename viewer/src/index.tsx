import "./setup";
import { CatalogExplorerApp } from "@earthal-labs/regolith-ui";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Boot } from "./Boot";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Boot
      render={(config) => (
        <CatalogExplorerApp
          catalogUrl={config.catalogUrl}
          title={config.title}
          links={[
            { label: "Datasets", href: "./portal.html" },
            { label: "Map", href: "./", current: true },
          ]}
        />
      )}
    />
  </StrictMode>,
);
