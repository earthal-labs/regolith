import "./setup";
import "./add/add.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AddDataApp } from "./add/AddDataApp";
import { loadConfig } from "./config";

void (async () => {
  const config = await loadConfig(document.baseURI);
  // `npm run dev` with ?demo: a pretend API, for working on the wizard without a stack. Never in a build.
  const demo = import.meta.env.DEV && new URLSearchParams(location.search).has("demo") ? (await import("./add/demoApi")).demoApi() : undefined;
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <AddDataApp config={config} api={demo} />
    </StrictMode>,
  );
})();
