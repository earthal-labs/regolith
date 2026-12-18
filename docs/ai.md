# Coding with AI

Regolith ships three things for AI coding assistants.

- **An agent skill.** `npx skills add earthal-labs/regolith` installs [skills/regolith](../skills/regolith/SKILL.md) for
  your assistant: deploying a stack, adding and publishing data, and the rules that keep a customer's data safe.
- **Docs as plain text.** [llms.txt](https://earthal-labs.github.io/regolith/llms.txt) lists every page, and
  [llms-full.txt](https://earthal-labs.github.io/regolith/llms-full.txt) is the whole site in one file.
- **Agent notes in the catalog.** Portolan catalogs carry `AGENTS.md` files beside their `README.md` that tell an
  assistant what the data is and how to read it; the [sample catalog](sample-catalog.md) has filled-in examples.

Building your own site on the same components? regolith-ui has its own skill: `npx skills add earthal-labs/regolith-ui`.
For catalog work, the Portolan project publishes skills too: `npx skills add portolan-sdi/portolan-skills`.
