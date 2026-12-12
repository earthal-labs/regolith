// The viewer is built from regolith-ui's components, never from hand-made copies of them. This test reads every
// source file and fails on a raw <button>, <select>, <textarea> or <input>, or on one of the library's component class
// names (`rgl-button`, `rgl-textfield`, ...) written by hand. Use the component instead (Button, ButtonLink, Select,
// TextField, Checkbox, RadioGroup, ConfirmDialog, FormActions, VisuallyHidden, ...); if the library lacks something,
// add it there (an issue in the library repository) rather than here. A rare exception needs a
// `base-components: <reason>` comment on the line above or the same line.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx$/.test(e.name) && !/\.test\./.test(e.name) ? [join(dir, e.name)] : [],
  );
const sources = files(join(root, "src")).map((p) => ({ path: relative(root, p), lines: readFileSync(p, "utf8").split("\n") }));

/** Library utility classes an app may use on its own elements; everything else `rgl-` belongs to a component. */
const UTILITIES = new Set(["rgl-visually-hidden", "rgl-muted", "rgl-trim"]);

function offences(test: (line: string) => string[]): string[] {
  const out: string[] = [];
  for (const { path, lines } of sources)
    lines.forEach((line, i) => {
      if (/base-components:/.test(line) || /base-components:/.test(lines[i - 1] ?? "")) return;
      for (const what of test(line)) out.push(`${path}:${i + 1} ${what}`);
    });
  return out;
}

describe("the viewer uses library components", () => {
  it("writes no raw controls", () => {
    expect(offences((l) => [...l.matchAll(/<(button|select|textarea|input)\b/g)].map((m) => `<${m[1]}>`))).toEqual([]);
  });
  it("writes no library component classes by hand", () => {
    expect(offences((l) => [...l.matchAll(/\brgl-[a-z0-9_-]+/g)].map((m) => m[0]).filter((c) => !UTILITIES.has(c)))).toEqual([]);
  });
});
