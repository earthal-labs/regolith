// Runs Python 3 with the given arguments, on any OS. `python3` alone fails on Windows, where it is often the
// Microsoft Store alias: it exists on PATH but prints nothing and exits 9009. Try candidates until one answers.
// Set PYTHON to pick one explicitly (a path, or a command such as "uv run python").
import { spawnSync } from "node:child_process";

const candidates = [
  ...(process.env.PYTHON ? [process.env.PYTHON.split(" ")] : []),
  ["python3"],
  ["python"],
  ["py", "-3"],
  ["uv", "run", "--no-project", "python"],
];

function works([cmd, ...pre]) {
  const probe = spawnSync(cmd, [...pre, "-c", "import sys; print(sys.version_info[0])"], { encoding: "utf8" });
  return probe.status === 0 && probe.stdout.trim() === "3";
}

const python = candidates.find(works);
if (!python) {
  console.error("No working Python 3 found (tried PYTHON, python3, python, py -3, uv). Install Python 3, or set PYTHON.");
  process.exit(1);
}
const [cmd, ...pre] = python;
const run = spawnSync(cmd, [...pre, ...process.argv.slice(2)], { stdio: "inherit" });
process.exit(run.status ?? 1);
