/** Licences offered in the Details step: SPDX ids Portolan accepts, the common ones for public data first. */
export const LICENCES: { id: string; label: string }[] = [
  { id: "CC-BY-4.0", label: "CC BY 4.0 (attribution)" },
  { id: "CC0-1.0", label: "CC0 1.0 (public domain)" },
  { id: "PDDL-1.0", label: "Public Domain Dedication and License" },
  { id: "ODbL-1.0", label: "Open Database License (ODbL)" },
  { id: "CC-BY-SA-4.0", label: "CC BY-SA 4.0 (attribution, share alike)" },
  { id: "CC-BY-NC-4.0", label: "CC BY-NC 4.0 (non-commercial)" },
  { id: "OGL-UK-3.0", label: "Open Government Licence v3.0" },
  { id: "other", label: "Other (give a link)" },
];

/** A dataset id from a title: the same rule as the ingest worker's slugify. */
export function slugify(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 63)
    .replace(/[-_]+$/, "");
  return slug || "dataset";
}
