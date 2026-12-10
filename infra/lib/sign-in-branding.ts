/**
 * The hosted sign-in page's look: Regolith's blue buttons and the hero's navy behind a white form, with the site's mark
 * above it. Colours are RRGGBBAA hex. Cognito ignores keys it doesn't know, so this sets only what the site needs.
 * To see every setting Cognito accepts, describe a branding with `--return-merged-resources`.
 */

// The viewer's favicon (viewer/public/favicon.svg), with its rounded square drawn as a path: the sign-in page accepts
// only a short list of SVG elements.
export const SIGN_IN_MARK = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">',
  '<path d="M6 0h20a6 6 0 0 1 6 6v20a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V6a6 6 0 0 1 6-6z" fill="#1f4e8c"/>',
  '<path d="M16 7 5 12.5 16 18l11-5.5z" fill="#fff"/>',
  '<path d="m5 17 11 5.5L27 17" fill="none" stroke="#fff" stroke-width="2" stroke-linejoin="round"/>',
  '<path d="m5 21.5 11 5.5 11-5.5" fill="none" stroke="#9fc3f0" stroke-width="2" stroke-linejoin="round"/>',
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
