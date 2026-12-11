"""Portolan CLI, called as a program. Every command runs with --json and its report is parsed here."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

# A command that runs longer than this is stuck; the task's own limit is longer.
TIMEOUT_S = 3 * 60 * 60


class PortolanError(RuntimeError):
    """Portolan said no. `messages` are its own error messages, safe to show to the person."""

    def __init__(self, command: str, messages: list[str], report: dict[str, Any] | None = None):
        self.command = command
        self.messages = messages or [f"portolan {command} failed"]
        self.report = report or {}
        super().__init__("; ".join(self.messages))


def parse_report(stdout: str) -> dict[str, Any]:
    """The JSON report from a command's output. Log lines may come before it."""
    start = stdout.find("{")
    if start < 0:
        raise ValueError("no JSON report in Portolan's output")
    return json.loads(stdout[start:])


def errors_of(report: dict[str, Any]) -> list[str]:
    messages = [str(e.get("message", e)) for e in report.get("errors") or [] if e]
    data = report.get("data") or {}
    for failure in data.get("failures") or []:
        messages.append(f"{Path(str(failure.get('path', ''))).name}: {failure.get('error', 'failed')}")
    return list(dict.fromkeys(messages))


class Portolan:
    """Runs `portolan` in a directory. `runner` is subprocess.run, replaced in tests."""

    def __init__(self, executable: str = "portolan", runner=subprocess.run, env: dict[str, str] | None = None, log=print):
        self.executable = executable
        self.runner = runner
        self.env = env
        self.log = log

    def run(self, args: list[str], cwd: Path, *, check: bool = True) -> dict[str, Any]:
        command = args[0] if args[0] != "extract" else " ".join(args[:2])
        self.log(f"$ portolan {' '.join(_redact(args))}")
        proc = self.runner(
            [self.executable, *args],
            cwd=str(cwd),
            capture_output=True,
            text=True,
            timeout=TIMEOUT_S,
            env={**os.environ, **(self.env or {})},
        )
        if proc.stderr:
            self.log(proc.stderr[-4000:])
        try:
            report = parse_report(proc.stdout)
        except ValueError as e:
            tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-3:]
            raise PortolanError(command, [f"portolan {command} failed: {' '.join(tail) or e}"]) from e
        if check and (proc.returncode != 0 or report.get("success") is False):
            raise PortolanError(command, errors_of(report), report)
        return report

    # The commands Regolith uses ----------------------------------------------------------------------------
    def init(self, root: Path, catalog_id: str, title: str, license: str, license_url: str = "") -> dict[str, Any]:
        root.mkdir(parents=True, exist_ok=True)
        args = ["init", "--auto", "--json", "--id", catalog_id, "--license", license]
        if title:
            args += ["--title", title]
        if license_url:
            args += ["--license-url", license_url]
        return self.run(args, root)

    def add(self, root: Path, paths: list[str], *, datetime: str = "", item_id: str = "") -> dict[str, Any]:
        args = ["add", *paths, "--json", "--stac-geoparquet"]
        if datetime:
            args += ["--datetime", datetime]
        if item_id:
            args += ["--item-id", item_id]
        return self.run(args, root)

    def add_external(self, root: Path, url: str, collection: str, title: str, description: str, license: str, license_url: str) -> dict[str, Any]:
        args = ["add-external", url, "--collection", collection, "--license", license]
        if license_url:
            args += ["--license-url", license_url]
        if title:
            args += ["--title", title]
        if description:
            args += ["--description", description]
        return self.run(args, root)

    def extract(
        self, kind: str, url: str, out: Path, *, catalog_id: str, layers: list[str], license: str, license_url: str, dry_run: bool = False
    ) -> dict[str, Any]:
        args = ["extract", kind, url, str(out), "--json", "--auto", "--id", catalog_id]
        option = {"arcgis": "--layers", "wfs": "--layers", "carto": "--tables"}[kind]
        if layers:
            args += [option, ",".join(layers)]
        if license:
            args += ["--license", license]
        if license_url:
            args += ["--license-url", license_url]
        if dry_run:
            args.append("--dry-run")
        return self.run(args, out.parent)

    def check(self, root: Path) -> dict[str, Any]:
        return self.run(["check", "--json"], root, check=False)

    def check_published(self, root: Path, url: str = "") -> dict[str, Any]:
        """Check the published catalog's documents (no data bytes here); with its address, also what the host serves."""
        args = ["check", "--json", "--metadata", "--no-data"]
        if url:
            args += ["--live", "--url", url]
        return self.run(args, root, check=False)

    def readme(self, root: Path, collection: str) -> bool:
        """Regenerate one collection's README.md. Best effort: a stale README is not worth failing a job."""
        self.log(f"$ portolan readme {collection} --no-recursive")
        proc = self.runner(
            [self.executable, "readme", collection, "--no-recursive"],
            cwd=str(root),
            capture_output=True,
            text=True,
            timeout=600,
            env={**os.environ, **(self.env or {})},
        )
        if proc.returncode != 0:
            self.log((proc.stderr or proc.stdout or "")[-2000:])
        return proc.returncode == 0

    def pull(self, root: Path, remote: str, collection: str) -> dict[str, Any]:
        return self.run(["pull", remote, "--collection", collection, "--json"], root)

    def push(self, root: Path, remote: str, collection: str) -> dict[str, Any]:
        return self.run(["push", remote, "--collection", collection, "--json"], root)


def _redact(args: list[str]) -> list[str]:
    """Hide anything after --token or --password in the job log."""
    out: list[str] = []
    hide = False
    for a in args:
        out.append("***" if hide else a)
        hide = a in ("--token", "--password", "--api-key")
    return out
