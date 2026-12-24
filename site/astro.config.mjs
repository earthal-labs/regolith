// The documentation site at https://earthal-labs.github.io/regolith/. Pages come from ../docs (scripts/sync-docs.mjs).
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import llmsTxt from "starlight-llms-txt";

export default defineConfig({
  site: "https://earthal-labs.github.io",
  base: "/regolith",
  trailingSlash: "always",
  integrations: [
    starlight({
      title: "Regolith",
      description: "A complete GIS portal in your own AWS account, from one CloudFormation stack.",
      logo: { src: "./src/assets/brand/regolith-mark.svg", alt: "" },
      favicon: "/brand/regolith-mark.svg",
      customCss: ["./src/styles/theme.css"],
      social: [{ icon: "github", label: "GitHub", href: "https://github.com/earthal-labs/regolith" }],
      editLink: { baseUrl: "https://github.com/earthal-labs/regolith/edit/main/site/" },
      lastUpdated: false,
      plugins: [
        llmsTxt({
          projectName: "Regolith",
          description: "A serverless GIS portal on a Portolan catalog in your own AWS account, from one CloudFormation stack.",
        }),
      ],
      sidebar: [
        {
          label: "Start here",
          items: [
            "deploy",
            "custom-domain",
            { label: "Live demo", link: "https://earthal-labs.github.io/regolith-ui/demo/" },
            { label: "Hosted plans", link: "https://www.earthallabs.com/pricing#regolith" },
            "ai",
          ],
        },
        { label: "Data", items: ["add-data", "publishing", "sample-catalog"] },
        { label: "People", items: ["sharing"] },
        { label: "Running a stack", items: ["organization", "security", "privacy", "traffic", "resources"] },
        {
          label: "Contributing",
          items: ["ci", { label: "Changelog", link: "https://github.com/earthal-labs/regolith/blob/main/CHANGELOG.md" }],
        },
      ],
    }),
  ],
});
