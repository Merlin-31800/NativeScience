"""CLI entry point for the Nexus AI Browser sidecar."""

from __future__ import annotations

import argparse
import json
import os
import platform
import sys
from importlib.metadata import version


def _version_payload() -> dict[str, str]:
    import browser_use

    return {
        "service": version("nexus-browser-service"),
        "browserUse": version("browser-use"),
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "executable": sys.executable,
        "module": browser_use.__file__ or "",
    }


def _smoke_payload() -> dict[str, object]:
    from browser_use import Agent, Browser

    return {
        "ok": True,
        "agent": Agent.__name__,
        "browser": Browser.__name__,
    }


def _is_daemon_invocation(args: list[str]) -> bool:
    """browser-harness spawns its daemon as `<python> -m browser_harness.daemon`.

    In the frozen sidecar `sys.executable` is this executable, so route that
    exact command shape back into the bundled daemon module.
    """
    return len(args) >= 2 and args[0] == "-m" and args[1] == "browser_harness.daemon"


def main(argv: list[str] | None = None) -> int:
    os.environ.setdefault("ANONYMIZED_TELEMETRY", "false")
    args_list = list(sys.argv[1:] if argv is None else argv)
    if _is_daemon_invocation(args_list):
        try:
            import runpy

            sys.argv = [sys.argv[0], *args_list[2:]]
            runpy.run_module("browser_harness.daemon", run_name="__main__")
        except BaseException:
            raise
        return 0

    parser = argparse.ArgumentParser(prog="nexus-browser-service")
    sub = parser.add_subparsers(dest="cmd", required=True)
    sub.add_parser("version", help="print service and browser-use versions")
    sub.add_parser("smoke", help="import browser-use and print its public classes")
    sub.add_parser("serve", help="run the stdio NDJSON JSON-RPC service")
    args = parser.parse_args(args_list)

    if args.cmd == "version":
        print(json.dumps(_version_payload(), ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "smoke":
        print(json.dumps(_smoke_payload(), ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "serve":
        # PyInstaller executes this file as a script, so a relative import has
        # no parent package; use the absolute package import in both layouts.
        from nexus_browser_service.server import serve_stdio

        return serve_stdio()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
