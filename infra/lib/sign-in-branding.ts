/**
 * The hosted sign-in page's look: Regolith's blue buttons and the hero's navy behind a white form, with the site's mark
 * above it. Colours are RRGGBBAA hex. Cognito ignores keys it doesn't know, so this sets only what the site needs.
 * To see every setting Cognito accepts, describe a branding with `--return-merged-resources`.
 */

// Regolith's mark (docs/brand/regolith-mark.svg): three tilted bands, blue over ink over teal. The sign-in page accepts
// only a short list of SVG elements, so the bands' tilt is worked into plain paths (no group, transform or title).
export const SIGN_IN_MARK = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="2 2 60 60">',
  '<path d="M17.24 22.92L50.15 14.37" fill="none" stroke="#0a5cad" stroke-width="9.5" stroke-linecap="round"/>',
  '<path d="M10.71 37.54L53.29 26.46" fill="none" stroke="#0b1f33" stroke-width="9.5" stroke-linecap="round"/>',
  '<path d="M13.85 49.63L46.76 41.08" fill="none" stroke="#0e7c6b" stroke-width="9.5" stroke-linecap="round"/>',
  "</svg>",
].join("");

// The library's tokens (regolith-ui --rgl-accent, --rgl-accent-hover) and the hero's darkest navy.
const ACCENT = "1d5fb8ff";
const ACCENT_HOVER = "174d96ff";
const ACCENT_ACTIVE = "143f7aff";
const NAVY = "0b1f3aff";
const WHITE = "ffffffff";
const MUTED = "d5dbe3ff";

export function signInBranding(): { settings: Record<string, unknown>; assets: { category: string; colorMode: string; extension: string; bytes: string }[] } {
  return {
    settings: {
      categories: {
        global: { colorSchemeMode: "LIGHT", spacingDensity: "REGULAR" },
        form: { displayGraphics: true, location: { horizontal: "CENTER", vertical: "CENTER" } },
      },
      componentClasses: {
        buttons: { borderRadius: 6 },
      },
      components: {
        primaryButton: {
          lightMode: {
            defaults: { backgroundColor: ACCENT, textColor: WHITE },
            hover: { backgroundColor: ACCENT_HOVER, textColor: WHITE },
            active: { backgroundColor: ACCENT_ACTIVE, textColor: WHITE },
            disabled: { backgroundColor: MUTED, borderColor: MUTED },
          },
        },
        pageBackground: {
          image: { enabled: false },
          lightMode: { color: NAVY },
        },
      },
    },
    assets: [{ category: "FORM_LOGO", colorMode: "LIGHT", extension: "SVG", bytes: Buffer.from(SIGN_IN_MARK).toString("base64") }],
  };
}
