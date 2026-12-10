// Runs a Python command-line tool that `pnpm check` needs (cfn-lint, ruff), and says how to install it when it's
// missing, instead of the shell's bare "cfn-lint: not found". The versions are the ones CI installs.
//
//   node scripts/pytool.mjs cfn-lint <args>
//   node scripts/pytool.mjs ruff <args>
import { spawnSync } from "node:child_process";
import { PYTHON_TOOLS } from "./lib/pytools.mjs";

const [tool, ...args] = process.argv.slice(2);
const pin = PYTHON_TOOLS[tool];
if (!pin) {
  console.error(`Unknown tool ${tool}. Known: ${Object.keys(PYTHON_TOOLS).join(", ")}`);
  process.exit(2);
}
const run = spawnSync(tool, args, { stdio: "inherit", shell: process.platform === "win32" });
if (run.error?.code === "ENOENT" || run.status === 127 || (process.platform === "win32" && run.status === 9009)) {
  console.error(`\n${tool} is not installed. Install the version CI uses, then run the check again:\n\n  pip install ${pin}\n`);
  process.exit(1);
}
process.exit(run.status ?? 1);
