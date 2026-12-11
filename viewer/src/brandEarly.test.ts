// public/brand-early.js: the tab shows the site's own name and icon from this browser's last visit, before the app loads.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

const script = readFileSync(resolve(import.meta.dirname, "../public/brand-early.js"), "utf8");
const run = () => new Function(script)();

describe("brand-early.js", () => {
  beforeEach(() => {
    localStorage.clear();
    document.head.innerHTML = '<link rel="icon" type="image/svg+xml" href="./favicon.svg" /><title>Regolith data portal</title>';
    document.documentElement.removeAttribute("data-rgl-title");
  });
  const icon = () => document.querySelector<HTMLLinkElement>('link[rel~="icon"]')!;

  it("puts the remembered name and icon on the tab, keeping the page's own for the app", () => {
    localStorage.setItem("regolith:site-brand", JSON.stringify({ name: "Regolith Weather", favicon: "/brand/icon.png" }));
    run();
    expect(document.title).toBe("Regolith Weather");
    expect(document.documentElement.dataset.rglTitle).toBe("Regolith data portal");
    expect(icon().getAttribute("href")).toBe("/brand/icon.png");
    expect(icon().dataset.rglHref).toBe("./favicon.svg");
    expect(icon().dataset.rglType).toBe("image/svg+xml");
  });

  it("leaves the page alone on a first visit or with a bad stored brand", () => {
    run();
    localStorage.setItem("regolith:site-brand", "{not json");
    run();
    expect(document.title).toBe("Regolith data portal");
    expect(icon().getAttribute("href")).toBe("./favicon.svg");
  });

  it("refuses icon addresses the app would refuse", () => {
    for (const favicon of ["//evil.example/x.png", "javascript:alert(1)", "http://example.org/x.png", "data:text/html,x"]) {
      localStorage.setItem("regolith:site-brand", JSON.stringify({ favicon }));
      run();
      expect(icon().getAttribute("href"), favicon).toBe("./favicon.svg");
    }
  });
});
