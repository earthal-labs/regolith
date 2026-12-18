// Copies the repository's docs/*.md into the site, so docs/ stays the one source and still reads well on GitHub.
// Each page's first heading becomes its title, links between docs become site links, and links to other files in the
// repository go to GitHub. Generated pages are .md; the hand-written ones in src/content/docs are .mdx.
//
//   node scripts/sync-docs.mjs
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const site = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const docs = resolve(site, "../docs");
const content = join(site, "src/content/docs");
const repo = "https://github.com/earthal-labs/regolith/blob/main";

for (const f of readdirSync(content).filter((f) => f.endsWith(".md"))) rmSync(join(content, f));
for (const dir of ["images", "brand"]) {
  rmSync(join(site, "public", dir), { recursive: true, force: true });
  if (existsSync(join(docs, dir))) cpSync(join(docs, dir), join(site, "public", dir), { recursive: true });
}
rmSync(join(site, "src/assets/brand"), { recursive: true, force: true });
cpSync(join(docs, "brand"), join(site, "src/assets/brand"), { recursive: true });
mkdirSync(join(site, "public"), { recursive: true });

export function toPage(text, name, repoUrl) {
  text = text.replace(/^<!--[\s\S]*?-->\s*/, "");
  const heading = text.match(/^# (.+)\n+/m);
  const title = heading ? heading[1].trim() : name;
  if (heading) text = text.replace(heading[0], "");
  text = text.replace(/\]\(([^)\s]+)\)/g, (link, target) => {
    if (/^(https?:|mailto:|#)/.test(target)) return link;
    const [path, hash = ""] = target.split("#");
    const anchor = hash ? `#${hash}` : "";
    if (/^[\w-]+\.md$/.test(path)) return `](../${basename(path, ".md")}/${anchor})`;
    if (/^(images|brand)\//.test(path)) return `](../${path})`;
    return `](${repoUrl}/${path.replace(/^\.\.\//, "")}${anchor})`;
  });
  return `---\ntitle: ${JSON.stringify(title)}\neditUrl: ${repoUrl.replace("/blob/", "/edit/")}/docs/${name}.md\n---\n\n${text}`;
}

for (const f of readdirSync(docs).filter((f) => f.endsWith(".md"))) {
  const name = basename(f, ".md");
  writeFileSync(join(content, f), toPage(readFileSync(join(docs, f), "utf8"), name, repo));
}
