import type { TextKey } from "../i18n/en";
import type { Text } from "../i18n/text";

/**
 * Licences offered in the Details step: SPDX ids Portolan accepts, the common ones for public data first. A licence
 * with a few words of explanation has a `key` in the text table; one that is only its own name keeps the `name`.
 */
export const LICENCES: ({ id: string } & ({ key: TextKey } | { name: string }))[] = [
  { id: "CC-BY-4.0", key: "licence.ccby" },
  { id: "CC0-1.0", key: "licence.cc0" },
  { id: "PDDL-1.0", name: "Public Domain Dedication and License" },
  { id: "ODbL-1.0", name: "Open Database License (ODbL)" },
  { id: "CC-BY-SA-4.0", key: "licence.ccbysa" },
  { id: "CC-BY-NC-4.0", key: "licence.ccbync" },
  { id: "OGL-UK-3.0", name: "Open Government Licence v3.0" },
  { id: "other", key: "licence.other" },
];

/** A licence's name as the list shows it. */
export const licenceLabel = (licence: (typeof LICENCES)[number], t: Text): string => ("key" in licence ? t(licence.key) : licence.name);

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
