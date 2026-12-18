// The viewer's words follow the library's language, and a page never shows English on the way to another language.
import { I18nProvider } from "@earthal-labs/regolith-ui";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useText, ViewerText } from "./text";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe() {
  const t = useText();
  return <p>{t("add.title")}</p>;
}

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

/** Draws the probe in `language` and returns every text the page showed on the way, last one last. */
async function shown(language: string, then?: string): Promise<string[]> {
  const host = document.body.appendChild(document.createElement("div"));
  const seen: string[] = [];
  const note = () => {
    const text = host.querySelector("p")?.textContent;
    if (text && seen.at(-1) !== text) seen.push(text);
  };
  new MutationObserver(note).observe(host, { childList: true, subtree: true, characterData: true });
  const page = (lang: string) => (
    <I18nProvider language={lang}>
      <ViewerText>
        <Probe />
      </ViewerText>
    </I18nProvider>
  );
  root = createRoot(host);
  await act(async () => root!.render(page(language)));
  await vi.waitFor(() => expect(host.querySelector("p")).not.toBeNull());
  note();
  if (then) {
    const before = seen.length;
    await act(async () => root!.render(page(then)));
    await vi.waitFor(() => expect(seen.length).toBeGreaterThan(before));
  }
  return seen;
}

describe("ViewerText", () => {
  it("speaks English at once", async () => {
    expect(await shown("en")).toEqual(["Add data"]);
  });

  it("waits for a language's words instead of showing English first", async () => {
    expect(await shown("ar")).toEqual(["إضافة بيانات"]);
    expect(await shown("pt-PT")).toEqual(["Adicionar dados"]);
  });

  it("goes from one language to the next without passing through English", async () => {
    expect(await shown("de", "fr")).toEqual(["Daten hinzufügen", "Ajouter des données"]);
  });

  it("keeps English for a language it has no words for", async () => {
    expect(await shown("it")).toEqual(["Add data"]);
  });
});
