import "./setup";
import "./add/add.css";
import "./receipt/receipt.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { loadConfig } from "./config";
import { ReceiptApp } from "./receipt/ReceiptApp";

void (async () => {
  const config = await loadConfig(document.baseURI);
  // `pnpm dev` with ?demo: a receipt made up from the inventory, for working on the page without a stack. Never in a build.
  const demo = import.meta.env.DEV && new URLSearchParams(location.search).has("demo") ? (await import("./receipt/demoReceipt")).demoReceipt() : undefined;
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ReceiptApp config={config} demo={demo} />
    </StrictMode>,
  );
})();
