import { setWorkerUrl } from "maplibre-gl";
// MapLibre 6 loads its worker from next to its own module, which Vite moves; point it at the real file.
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import "@earthal-labs/regolith-ui/style.css";
import "./viewer.css";

setWorkerUrl(workerUrl);
