"""Visible launchers of agenda-cron: run the agent in a tab of a terminal multiplexer
(herdr, cmux, tmux, zellij) instead of headless, so a person can watch and steer it.

Each launcher starts its multiplexer when it is not running, opens a tab named after
the recurring that runs `bash <launch.sh>` (the wrapper agenda-cron writes into the run
folder), and opens a terminal window showing the multiplexer when no client is
attached. A launcher that cannot do this raises LaunchError; agenda-cron then falls
back to headless and records why. Keys and defaults: skill `recurring`.
"""
from __future__ import annotations

import json
import os
import platform
import shlex
import shutil
import subprocess
import time
from pathlib import Path

# A multiplexer started by the runner must not inherit the context of the one the
# runner itself may be running in (a manual `run --now` from a pane): its CLI would
# talk to that session instead of the configured one.
# TMUX_TMPDIR stays: it chooses the tmux server, it is not the context of a pane.
FOREIGN = ("HERDR_", "CMUX_", "ZELLIJ")
FOREIGN_EXACT = {"TMUX", "TMUX_PANE"}


class LaunchError(Exception):
    pass


def clean_env(env: dict) -> dict:
    return {k: v for k, v in env.items() if not k.startswith(FOREIGN) and k not in FOREIGN_EXACT}


def fill(template: str, vars: dict[str, str]) -> str:
    for k, v in vars.items():
        template = template.replace("{" + k + "}", v)
    return template


class Launcher:
    name = ""
    start_wait = 20.0

    def __init__(self, values: dict, run_dir: Path, env: dict, log):
        self.v, self.run_dir, self.log = values, run_dir, log
        self.env = clean_env(env)
        self.session = str(values.get("launcher_session") or "")
        self.opened = False  # whether this run opened the multiplexer or a window on it

    # -- helpers
    def sh(self, *args: str, check: bool = True, timeout: float = 30) -> str:
        try:
            p = subprocess.run(list(args), env=self.env, capture_output=True, text=True, timeout=timeout)
        except FileNotFoundError:
            raise LaunchError(f"{args[0]} is not on PATH") from None
        except subprocess.TimeoutExpired:
            raise LaunchError(f"`{shlex.join(args)}` did not answer within {timeout:.0f}s") from None
        if check and p.returncode != 0:
            raise LaunchError(f"`{shlex.join(args)}` failed: {(p.stderr or p.stdout).strip()[:300]}")
        return p.stdout

    def ok(self, *args: str) -> bool:
        try:
            return subprocess.run(list(args), env=self.env, capture_output=True, timeout=15).returncode == 0
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return False

    def detach(self, line: str) -> None:
        """Start a long-lived command line on its own (server, app), never waited for."""
        with open(self.run_dir / "launcher.log", "ab") as out:
            subprocess.Popen(line, shell=True, executable="/bin/bash", env=self.env, cwd=str(Path.home()),
                             stdin=subprocess.DEVNULL, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)

    # -- the flow agenda-cron calls
    def ensure(self) -> None:
        """Make sure the multiplexer runs; start it when it does not."""
        if self.running():
            return
        line = str(self.v.get("launcher_start") or "") or self.default_start()
        if not line:
            raise LaunchError(f"{self.name} is not running and launcher_start is empty")
        self.log(f"{self.name} is not running: starting it with `{line}`")
        self.detach(fill(line, {"session": self.session}))
        self.opened = True
        deadline = time.monotonic() + self.start_wait
        while time.monotonic() < deadline:
            if self.running():
                return
            time.sleep(0.5)
        tail = (self.run_dir / "launcher.log").read_text(errors="replace").strip()[-300:]
        raise LaunchError(f"{self.name} did not start within {self.start_wait:.0f}s ({line}){': ' + tail if tail else ''}")

    def show(self) -> None:
        """Open a terminal window on the multiplexer when nobody is looking at it."""
        attach = self.attach_command()
        if not attach or self.has_client():
            return
        line = str(self.v.get("launcher_open") or "") or ("open {file}" if platform.system() == "Darwin" else "")
        if not line:
            self.log(f"no client is attached to {self.name} and launcher_open is empty: attach with `{shlex.join(attach)}`")
            return
        # The window's shell may not have this PATH (launchd, a terminal profile): name the binary in full.
        attach = [shutil.which(attach[0], path=self.env.get("PATH")) or attach[0], *attach[1:]]
        script = self.run_dir / "attach.command"
        script.write_text(f"#!/bin/bash\nexec {shlex.join(attach)}\n")
        script.chmod(0o755)
        line = fill(line, {"file": shlex.quote(str(script)), "path": str(script), "attach": shlex.join(attach)})
        self.log(f"opening a window on {self.name}: {line}")
        self.detach(line)
        self.opened = True

    # -- per multiplexer
    def running(self) -> bool: raise NotImplementedError
    def default_start(self) -> str: raise NotImplementedError
    def attach_command(self) -> list[str]: return []
    def has_client(self) -> bool: return True
    def spawn(self, title: str, cwd: Path, script: Path) -> str: raise NotImplementedError
    def alive(self, handle: str) -> bool: return True
    def close(self, handle: str) -> None: pass


class Herdr(Launcher):
    """herdr: a tab per run in the workspace labelled `recurring` (created if missing)."""
    name = "herdr"
    WORKSPACE = "recurring"

    def h(self, *args: str, check: bool = True) -> dict:
        out = self.sh(*self.base(), *args, check=check)
        try:
            return json.loads(out) if out.strip() else {}
        except ValueError:
            return {"text": out}

    def base(self) -> list[str]:
        return ["herdr"] + (["--session", self.session] if self.session else [])

    def running(self) -> bool:
        if not shutil.which("herdr", path=self.env.get("PATH")):
            raise LaunchError("herdr is not on PATH")
        return "status: running" in self.sh(*self.base(), "status", "server", check=False)

    def default_start(self) -> str:
        return shlex.join(self.base() + ["server"])

    def attach_command(self) -> list[str]:
        return self.base()

    def has_client(self) -> bool:
        # The server API does not list clients: a client is a `herdr` process with no
        # subcommand (or `session attach`) on this session.
        want = self.session or "default"
        try:
            ps = subprocess.run(["ps", "-axo", "args="], capture_output=True, text=True, timeout=10).stdout
        except (OSError, subprocess.TimeoutExpired):
            return False
        for line in ps.splitlines():
            try:
                argv = shlex.split(line)
            except ValueError:
                continue
            if not argv or os.path.basename(argv[0]) != "herdr":
                continue
            rest, session = argv[1:], "default"
            if rest[:1] == ["--session"] and len(rest) > 1:
                session, rest = rest[1], rest[2:]
            if rest[:2] == ["session", "attach"] and len(rest) > 2:
                session, rest = rest[2], []
            if not rest and session == want:
                return True
        return False

    def spawn(self, title: str, cwd: Path, script: Path) -> str:
        watched = self.has_client()
        focus = ["--no-focus"] if watched else []
        ws = next((w["workspace_id"] for w in self.h("workspace", "list").get("result", {}).get("workspaces", [])
                   if w.get("label") == self.WORKSPACE), None)
        if ws is None:
            res = self.h("workspace", "create", "--cwd", str(cwd), "--label", self.WORKSPACE, *focus)["result"]
            tab, pane = res["tab"]["tab_id"], res["root_pane"]["pane_id"]
            self.h("tab", "rename", tab, title, check=False)
        else:
            res = self.h("tab", "create", "--workspace", ws, "--cwd", str(cwd), "--label", title, *focus)["result"]
            tab, pane = res["tab"]["tab_id"], res["root_pane"]["pane_id"]
        if not watched:  # nobody else is looking: the window that opens next shows this tab
            self.h("tab", "focus", tab, check=False)
        self.h("pane", "rename", pane, title, check=False)
        try:
            self.type_when_ready(pane, f"bash {shlex.quote(str(script))}")
        except LaunchError:
            self.close(pane)  # the runner falls back to headless: no second agent may start here
            raise
        return pane

    def type_when_ready(self, pane: str, line: str) -> None:
        # The new pane shows its shell a moment after herdr answers; a line typed
        # before the prompt can be lost, so wait for the shell, then check it started.
        started = self.run_dir / "started"
        for _ in range(2):
            for _ in range(20):
                info = self.h("pane", "process-info", "--pane", pane, check=False).get("result", {}).get("process_info", {})
                if info.get("shell_pid") and info.get("foreground_process_group_id") == info.get("shell_pid"):
                    break
                time.sleep(0.5)
            self.h("pane", "run", pane, line)
            for _ in range(30):
                if started.exists():
                    return
                time.sleep(0.5)
        raise LaunchError(f"the agent did not start in herdr pane {pane}")

    def alive(self, handle: str) -> bool:
        return self.ok(*self.base(), "pane", "get", handle)

    def close(self, handle: str) -> None:
        self.ok(*self.base(), "pane", "close", handle)


class Cmux(Launcher):
    """cmux: a workspace per run, named after the recurring. cmux is an app: it has a
    window as soon as it runs, so there is nothing to attach."""
    name = "cmux"
    start_wait = 40.0

    def running(self) -> bool:
        if not shutil.which("cmux", path=self.env.get("PATH")) and platform.system() != "Darwin":
            raise LaunchError("cmux is not on PATH")
        return self.ok("cmux", "ping")

    def default_start(self) -> str:
        return "open -a cmux" if platform.system() == "Darwin" else ""

    def spawn(self, title: str, cwd: Path, script: Path) -> str:
        out = self.sh("cmux", "new-workspace", "--name", title, "--cwd", str(cwd),
                      "--command", f"bash {shlex.quote(str(script))}", "--focus", "false")
        ref = next((w for w in out.split() if w.startswith("workspace:")), "")
        if not ref:
            raise LaunchError(f"cmux new-workspace gave no workspace: {out.strip()[:200]}")
        return ref

    def alive(self, handle: str) -> bool:
        return handle in self.sh("cmux", "workspace", "list", check=False)

    def close(self, handle: str) -> None:
        self.ok("cmux", "workspace", "close", handle)


class Tmux(Launcher):
    """tmux: a window per run in session `launcher_session` (default `agenda`)."""
    name = "tmux"

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.session = self.session or "agenda"

    def running(self) -> bool:
        if not shutil.which("tmux", path=self.env.get("PATH")):
            raise LaunchError("tmux is not on PATH")
        return self.ok("tmux", "has-session", "-t", f"={self.session}")

    def default_start(self) -> str:
        return shlex.join(["tmux", "new-session", "-d", "-s", self.session])

    def attach_command(self) -> list[str]:
        return ["tmux", "attach", "-t", self.session]

    def has_client(self) -> bool:
        return bool(self.sh("tmux", "list-clients", "-t", f"={self.session}", check=False).strip())

    def spawn(self, title: str, cwd: Path, script: Path) -> str:
        return self.sh("tmux", "new-window", "-d", "-t", f"={self.session}:", "-n", title, "-c", str(cwd),
                       "-P", "-F", "#{pane_id}", f"bash {shlex.quote(str(script))}").strip()

    def alive(self, handle: str) -> bool:
        return self.ok("tmux", "display-message", "-p", "-t", handle, "#{pane_id}")

    def close(self, handle: str) -> None:
        self.ok("tmux", "kill-pane", "-t", handle)


class Zellij(Launcher):
    """zellij: a pane per run in session `launcher_session` (default `agenda`)."""
    name = "zellij"

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.session = self.session or "agenda"

    def running(self) -> bool:
        if not shutil.which("zellij", path=self.env.get("PATH")):
            raise LaunchError("zellij is not on PATH")
        out = self.sh("zellij", "list-sessions", "--no-formatting", check=False)
        return any(l.split()[:1] == [self.session] and "EXITED" not in l for l in out.splitlines())

    def default_start(self) -> str:
        return shlex.join(["zellij", "attach", "--create-background", self.session])

    def attach_command(self) -> list[str]:
        return ["zellij", "attach", self.session]

    def has_client(self) -> bool:
        return bool(self.sh("zellij", "--session", self.session, "action", "list-clients", check=False).strip().splitlines()[1:])

    def spawn(self, title: str, cwd: Path, script: Path) -> str:
        out = self.sh("zellij", "--session", self.session, "run", "--name", title, "--cwd", str(cwd),
                      "--", "bash", str(script))
        return next((w for w in out.split() if w.startswith("terminal_")), "")

    def close(self, handle: str) -> None:
        if handle:
            self.ok("zellij", "--session", self.session, "action", "close-pane", "--pane-id", handle)


LAUNCHERS = {"herdr": Herdr, "cmux": Cmux, "tmux": Tmux, "zellij": Zellij}
