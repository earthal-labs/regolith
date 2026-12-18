// Guards for the viewer's own words. A pack must carry every key with its placeholders; the viewer's components must
// take their text from the table; and its stylesheets must lay out by start and end so Arabic mirrors.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { en, type TextKey } from "./en";
import ar from "./packs/ar";
import de from "./packs/de";
import es from "./packs/es";
import fr from "./packs/fr";
import hi from "./packs/hi";
import ja from "./packs/ja";
import pt from "./packs/pt";
import zh from "./packs/zh";
import { DEPLOYMENT_TAB, HOME_DEFAULTS } from "./site";
import { textFor } from "./text";

const PACKS = { de, fr, es, pt, zh, ja, ar, hi };
const KEYS = Object.keys(en) as TextKey[];
/** The names a message fills in, read at the top level only: `{name}` and `{n, plural, one {word} other {words}}` each count once. */
function placeholders(message: string): string {
  const names = new Set<string>();
  let depth = 0;
  for (let i = 0; i < message.length; i++) {
    if (message[i] === "{" && depth++ === 0) names.add(/^\w+/.exec(message.slice(i + 1))?.[0] ?? "");
    else if (message[i] === "}") depth--;
  }
  return [...names].sort().join();
}

describe("the viewer's language packs", () => {
  for (const [code, pack] of Object.entries(PACKS)) {
    it(`${code} translates every string, and nothing else`, () => {
      expect(KEYS.filter((k) => !pack[k]?.trim())).toEqual([]);
      expect(Object.keys(pack).filter((k) => !(k in en))).toEqual([]);
    });

    it(`${code} keeps every placeholder, and an "other" form in every plural`, () => {
      expect(KEYS.filter((k) => placeholders(pack[k]) !== placeholders(en[k])).map((k) => `${k}: ${pack[k]}`)).toEqual([]);
      expect(KEYS.filter((k) => /\{\w+, plural,/.test(pack[k]) && !/other \{/.test(pack[k]))).toEqual([]);
    });
  }

  it("ar gives every plural the forms Arabic counts with", () => {
    const short = KEYS.filter((k) => /\{\w+, plural,/.test(ar[k]) && !["one {", "two {", "few {", "many {", "other {"].every((form) => ar[k].includes(form)));
    expect(short).toEqual([]);
  });

  it("fr keeps its spacing before ? ! : ; and the typographic apostrophe", () => {
    expect(KEYS.filter((k) => /\S [?!:;](\s|$)|\p{L}'\p{L}/u.test(fr[k])).map((k) => `${k}: ${fr[k]}`)).toEqual([]);
  });

  it("writes each language in its own script", () => {
    // A pack pasted over another, or left in English, fails here.
    const scripts = {
      zh: /\p{Script=Han}/u,
      ja: /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u,
      ar: /\p{Script=Arabic}/u,
      hi: /\p{Script=Devanagari}/u,
    };
    for (const [code, letters] of Object.entries(scripts)) {
      const pack = PACKS[code as keyof typeof scripts];
      expect(KEYS.filter((k) => letters.test(pack[k])).length / KEYS.length, code).toBeGreaterThan(0.95);
    }
    // The Latin-script languages share a few words with English (a licence's name); most strings must differ.
    for (const code of ["de", "fr", "es", "pt"] as const) {
      expect(KEYS.filter((k) => PACKS[code][k] === en[k]).length / KEYS.length, code).toBeLessThan(0.05);
    }
  });

  it("fills values and picks plural forms in the language", () => {
    expect(textFor("en")("review.files", { n: 1 })).toBe("1 file from your device");
    expect(textFor("de", de)("review.files", { n: 3 })).toBe("3 Dateien von Ihrem Gerät");
    expect(textFor("ar", ar)("review.files", { n: 2 })).toBe("ملفان من جهازك");
    // A key a pack lacks reads in English rather than as a blank.
    expect(textFor("de", {})("nav.next")).toBe("Next");
  });
});

describe("words handed to the portal as props", () => {
  const languages = ["en", ...Object.keys(PACKS)].sort();
  it("come in every language", () => {
    for (const words of [DEPLOYMENT_TAB, HOME_DEFAULTS.title, HOME_DEFAULTS.tagline]) {
      expect(Object.keys(words).sort()).toEqual(languages);
      expect(Object.values(words).filter((w) => !w.trim())).toEqual([]);
    }
  });
  it("name the Deployment tab as its page does", () => {
    expect(DEPLOYMENT_TAB.en).toBe(en["receipt.title"]);
    for (const [code, pack] of Object.entries(PACKS)) expect(DEPLOYMENT_TAB[code as keyof typeof PACKS], code).toBe(pack["receipt.title"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// No English written straight into a component: text in an attribute, in an option's label, or between tags must come
// from the table. Words that are the same in every language (a product name, a command, a file format) can stay with an
// `i18n: <reason>` comment on the same line or the line above.
const root = resolve(import.meta.dirname, "../..");
const files = (dir: string, ext: RegExp): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name), ext) : ext.test(e.name) && !/\.test\./.test(e.name) ? [join(dir, e.name)] : [],
  );

const ATTR = /\b(label|heading|placeholder|title|aria-label|confirmLabel|busyLabel|hint|message|text|waitingLabel)="([^"]*[A-Za-z]{2}[^"]*)"/g;
const OPTION = /\b(label|heading|title|hint|placeholder):\s*"([^"]*[A-Za-z]{2}[^"]*)"/g;
const INLINE_TEXT = />([A-Z][a-z][^<>{}]*)</g;
const LINE_TEXT = /^\s*([A-Z][a-z][^<>{}=;()`"]*[a-z.!?…:)])\s*(\{.*)?$/;

export function hardCoded(source: string): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  lines.forEach((line, i) => {
    if (/i18n:/.test(line) || /i18n:/.test(lines[i - 1] ?? "")) return;
    const trimmed = line.trim();
    if (/^(\/\/|\*|\/\*|import )/.test(trimmed)) return;
    // A key of the table ("step.source") or a URL is not a sentence.
    const words = (s: string) => !/^[a-z]+(\.[A-Za-z0-9]+)+$/.test(s) && !/^https?:\/\//.test(s) && /[A-Z]|\s/.test(s);
    for (const m of line.matchAll(ATTR)) if (words(m[2]!)) found.push(`${i + 1}: ${m[2]}`);
    for (const m of line.matchAll(OPTION)) if (words(m[2]!)) found.push(`${i + 1}: ${m[2]}`);
    for (const m of line.matchAll(INLINE_TEXT)) found.push(`${i + 1}: ${m[1]}`);
    const own = LINE_TEXT.exec(line);
    if (own && (lines[i - 1] ?? "").trimEnd().endsWith(">")) found.push(`${i + 1}: ${own[1]}`);
  });
  return found;
}

describe("the viewer's own screens", () => {
  it("take their text from the table, not from the component", () => {
    const offenders: Record<string, string[]> = {};
    for (const file of files(join(root, "src"), /\.tsx$/)) {
      const found = hardCoded(readFileSync(file, "utf8"));
      if (found.length) offenders[relative(root, file).replace(/\\/g, "/")] = found;
    }
    expect(offenders).toEqual({});
  });

  it("lay out by start and end, never left and right", () => {
    // A physical side does not mirror for Arabic. One that must stay (a map control, say) takes an `rtl: <reason>` comment.
    const side = /\b(margin|padding|border)-(left|right)\b|(?<![-\w])(left|right)\s*:|\b(text-align|float)\s*:\s*(left|right)\b/;
    const offenders: string[] = [];
    for (const file of files(join(root, "src"), /\.css$/))
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i, lines) => {
          if (/rtl:/.test(line) || /rtl:/.test(lines[i - 1] ?? "")) return;
          if (side.test(line)) offenders.push(`${relative(root, file).replace(/\\/g, "/")}:${i + 1} ${line.trim()}`);
        });
    expect(offenders).toEqual([]);
  });
});
