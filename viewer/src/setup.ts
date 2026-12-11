import { configureThumbnailCache } from "@earthal-labs/regolith-ui";
import { setWorkerUrl } from "maplibre-gl";
// MapLibre 6 loads its worker from next to its own module, which Vite moves; point it at the real file.
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import "@earthal-labs/regolith-ui/style.css";
import "./viewer.css";

setWorkerUrl(workerUrl);

// Drawn thumbnails are kept in browser storage between visits, which outlives a sign-out: keep only those of public
// datasets, never of restricted ones (served under /restricted/, docs/sharing.md).
configureThumbnailCache({ keep: (collection) => !new URL(collection.url, document.baseURI).pathname.includes("/restricted/") });
