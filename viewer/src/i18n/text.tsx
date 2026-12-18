// The viewer's own words in the language the library is showing. `ViewerText` goes around this repository's own
// screens, inside a library page (which chooses the language); `useText()` is their translate function.
//
// A language's words load when someone first reads in it. Until they arrive nothing of ours is drawn on a first load,
// and on a language switch the words already on screen stay, so the page never passes through English.
import { formatMessage, useI18n, type MessageValues } from "@earthal-labs/regolith-ui";
import { createContext, Fragment, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { en, type TextKey } from "./en";

/** One language's words: every key of the English table. */
export type Pack = Record<TextKey, string>;
/** `t("add.title")`, `t("review.files", { n: 3 })`. `locale` is its language, for number and date formats. */
export type Text = ((key: TextKey, values?: MessageValues) => string) & { locale: string };

const loaders = import.meta.glob<{ default: Pack }>("./packs/*.ts");
/** The languages with a pack here, by their base tag: `pt` also serves `pt-PT`. */
const loaderFor = (locale: string) => loaders[`./packs/${locale.toLowerCase().split("-")[0]}.ts`];

/** A translate function over `pack`, falling back to English key by key. */
export function textFor(locale: string, pack?: Partial<Pack>): Text {
  return Object.assign((key: TextKey, values?: MessageValues) => formatMessage(pack?.[key] ?? en[key], values, locale), { locale });
}

export const englishText = textFor("en");
const TextContext = createContext<Text>(englishText);

export function ViewerText({ children }: { children: ReactNode }) {
  const { locale } = useI18n();
  const [loaded, setLoaded] = useState<{ locale: string; pack: Pack } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    const load = loaderFor(locale);
    if (!load) return;
    let live = true;
    load().then(
      (m) => live && setLoaded({ locale, pack: m.default }),
      // Offline, or the file is gone after an update: English beats an empty page.
      () => live && setFailed(locale),
    );
    return () => {
      live = false;
    };
  }, [locale]);

  const pack = loaded?.locale === locale ? loaded.pack : undefined;
  const ready = !loaderFor(locale) || !!pack || failed === locale;
  // What is on screen: the wanted language once its words are here, and until then whatever was showing.
  const [shown, setShown] = useState<{ locale: string; pack?: Pack } | null>(null);
  if (ready && (shown?.locale !== locale || shown.pack !== pack)) setShown({ locale, pack });
  const text = useMemo(() => (shown ? textFor(shown.locale, shown.pack) : null), [shown]);
  if (!text) return null;
  return <TextContext.Provider value={text}>{children}</TextContext.Provider>;
}

/** The viewer's translate function. Outside `ViewerText` it speaks English. */
export function useText(): Text {
  return useContext(TextContext);
}

/**
 * A sentence with elements inside it: `withParts(t("start.cli.run"), { command: <code>portolan push</code> })` puts the
 * element where the translation has `{command}`, wherever the language's word order places it.
 */
export function withParts(sentence: string, parts: Record<string, ReactNode>): ReactNode {
  return sentence.split(/\{(\w+)\}/).map((piece, i) => <Fragment key={i}>{i % 2 ? (parts[piece] ?? `{${piece}}`) : piece}</Fragment>);
}
