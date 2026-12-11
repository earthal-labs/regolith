import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SIGN_IN_MARK } from "../lib/sign-in-branding.ts";

describe("the sign-in page's mark", () => {
  it("uses only elements the hosted sign-in page accepts", () => {
    const elements = [...SIGN_IN_MARK.matchAll(/<([a-zA-Z]+)/g)].map((m) => m[1]);
    expect(new Set(elements)).toEqual(new Set(["svg", "path"]));
    expect(SIGN_IN_MARK).not.toMatch(/transform=/);
  });

  it("is Regolith's mark, in the same three colours", () => {
    const mark = readFileSync(new URL("../../docs/brand/regolith-mark.svg", import.meta.url), "utf8");
    const colours = (svg: string) => [...svg.matchAll(/stroke="(#[0-9a-f]{6})"/g)].map((m) => m[1]);
    expect(colours(SIGN_IN_MARK)).toEqual(colours(mark));
  });
});
