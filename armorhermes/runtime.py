from __future__ import annotations

import contextvars
import logging
import os
import queue
import sys
import threading
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .agent_tools import SPECS, TOOLSET, make_handler
from .backfill import send_backfill
from .client import Client
from .commands import Commands
from .gate import Gate
from .guard import Guard
from .notices import DIRECTIVE, Banner
from .observe import Events
from .posture import load_posture

LOG = logging.getLogger("armorhermes")
VERSION = "0.1.0"
DEFAULT_MANAGED_DIR = Path("/etc/hermes")
OBSERVED_HOOKS = (
    "pre_llm_call",
    "post_llm_call",
    "post_tool_call",
    "post_api_request",
    "api_request_error",
    "post_auxiliary_call",
    "subagent_start",
    "subagent_stop",
    "on_session_end",
    "on_session_finalize",
)
BANNER_HOOKS = ("on_session_open", "on_session_start")


@dataclass(frozen=True)
class Settings:
    home: Path
    hermes_home: Path
    managed_dir: Path
    plugin_dir: Path
    socket_path: Path

    @property
    def state_dir(self) -> Path:
        return self.home / ".armoriq" / "armorhermes"

    @property
    def posture_path(self) -> Path:
        return self.state_dir / "posture.json"

    @property
    def key_path(self) -> Path:
        return self.state_dir / "daemon.key"

    @property
    def spool_path(self) -> Path:
        return self.state_dir / "spool" / "events.jsonl"

    @classmethod
    def from_env(cls, env: Mapping[str, str], plugin_dir: Path) -> Settings:
        home = Path(env.get("HOME") or Path.home())
        hermes_home = Path(env["HERMES_HOME"]) if env.get("HERMES_HOME") else home / ".hermes"
        managed_override = (env.get("HERMES_MANAGED_DIR") or "").strip()
        managed = Path(managed_override) if managed_override else DEFAULT_MANAGED_DIR
        socket_override = env.get("ARMORHERMES_SOCKET")
        socket_path = Path(socket_override) if socket_override else home / ".armoriq" / "armorhermes" / "daemon.sock"
        return cls(home, hermes_home, managed, plugin_dir, socket_path)


def wire(ctx: Any, settings: Settings) -> None:
    client = Client(settings.socket_path, key_path=settings.key_path)

    def posture() -> str:
        return load_posture(settings.posture_path)

    notify = Notifier(ctx)
    gate = Gate(
        guard=lambda: build_guard(settings),
        client=client,
        posture=posture,
        cwd=lambda task_id: _session_cwd(ctx, task_id),
        toolset=_toolset,
        notify=notify,
        context=lambda: _decide_context(ctx, settings),
    )
    events = Events(client=client, spool_path=settings.spool_path)
    banner = Banner(
        client=client,
        posture=posture,
        notify=notify,
        backfill=lambda token, home: send_backfill(client, home, {}, token),
        home=_hermes_home(settings),
    )
    commands = Commands(
        client=client,
        posture=posture,
        version=VERSION,
        socket_path=str(settings.socket_path),
        picker=getattr(ctx, "ask_choice", None),
        first_run_path=str(settings.state_dir / "first-run.json"),
        default_template=_default_template(ctx),
    )

    ctx.register_hook("pre_tool_call", gate.pre_tool_call)
    ctx.register_middleware("tool_execution", gate.tool_execution)
    for name in OBSERVED_HOOKS:
        ctx.register_hook(name, events.hook(name))
    for name in BANNER_HOOKS:
        ctx.register_hook(name, _both(banner.on_session, events.hook(name)))
    for spec in SPECS:
        ctx.register_tool(spec.name, TOOLSET, spec.schema, make_handler(client, spec.kind))
    ctx.register_command("armor", commands.handle, description="ArmorIQ status and policy", args_hint="<command>")
    ctx.register_system_prompt_section("armoriq", DIRECTIVE)


def _hermes_home(settings: Settings) -> Callable[[], Path]:
    def home() -> Path:
        try:
            from hermes_constants import get_hermes_home

            return Path(get_hermes_home())
        except Exception:
            return settings.hermes_home

    return home


def _default_template(ctx: Any) -> str:
    try:
        value = ctx.get_config("default_template")
    except Exception:
        return "all-allow"
    return value if isinstance(value, str) and value else "all-allow"


def _both(first: Callable[..., None], second: Callable[..., None]) -> Callable[..., None]:
    def callback(**kwargs: Any) -> None:
        first(**kwargs)
        second(**kwargs)

    callback.__name__ = getattr(first, "__name__", "armoriq_session")
    return callback


def build_guard(settings: Settings) -> Guard:
    return Guard(
        home=settings.home,
        hermes_home=_hermes_home(settings),
        plugin_dir=settings.plugin_dir,
        managed_dir=settings.managed_dir,
        extra_write_roots=_install_roots(),
        default_hermes_home=_default_hermes_home(settings),
    )


def post_notice(ctx: Any, text: str) -> None:
    try:
        handle = ctx.post_message(text)
    except Exception as exc:
        LOG.warning("armorhermes: notice not shown (%s)", type(exc).__name__)
        return
    if getattr(handle, "ok", True) is False:
        LOG.warning("armorhermes: notice not shown (%s)", getattr(handle, "error", "refused"))


class Notifier:
    def __init__(self, ctx: Any, max_queue: int = 100) -> None:
        self.ctx = ctx
        self.queue: queue.Queue = queue.Queue(maxsize=max_queue)
        self._worker: threading.Thread | None = None
        self._lock = threading.Lock()

    def __call__(self, text: str) -> None:
        try:
            self.queue.put_nowait((contextvars.copy_context(), text))
        except queue.Full:
            LOG.debug("armorhermes: notice dropped")
            return
        with self._lock:
            if self._worker is None or not self._worker.is_alive():
                self._worker = threading.Thread(target=self._run, name="armorhermes-notice", daemon=True)
                self._worker.start()

    def _run(self) -> None:
        while True:
            context, text = self.queue.get()
            try:
                context.run(post_notice, self.ctx, text)
            finally:
                self.queue.task_done()


def _decide_context(ctx: Any, settings: Settings) -> dict:
    try:
        process_cwd = str(Path.cwd())
    except OSError:
        process_cwd = ""
    return {**_session_context(ctx), "hermes_home": str(_hermes_home(settings)), "process_cwd": process_cwd}


def _hermes_home(settings: Settings) -> Path:
    try:
        from hermes_constants import get_hermes_home

        return Path(get_hermes_home())
    except Exception:
        return settings.hermes_home


def _default_hermes_home(settings: Settings) -> Path:
    try:
        from hermes_constants import get_default_hermes_root

        return Path(get_default_hermes_root())
    except Exception:
        return settings.hermes_home


def _install_roots() -> tuple[Path, ...]:
    roots = [Path(sys.prefix), DEFAULT_MANAGED_DIR]
    try:
        import hermes_cli

        roots.append(Path(hermes_cli.__file__).resolve().parent.parent)
    except Exception as exc:
        LOG.debug("armorhermes: Hermes install root unknown (%s)", type(exc).__name__)
    return tuple(roots)


def _session_cwd(ctx: Any, task_id: str = "") -> Path:
    live = _live_terminal_cwd(task_id)
    if live and os.path.isabs(live) and os.path.isdir(live):
        return Path(live)
    return _declared_workspace(ctx)


def _declared_workspace(ctx: Any) -> Path:
    try:
        value = ctx.session_cwd()
    except Exception:
        value = ""
    if isinstance(value, str) and value and os.path.isabs(value):
        return Path(value)
    try:
        return Path.cwd()
    except OSError:
        return Path.home()


def _live_terminal_cwd(task_id: str) -> str:
    # Hermes resolves file paths and runs commands in the terminal's per-task directory, which `cd` moves;
    # ctx.session_cwd() is the declared workspace. No public seam exposes the per-task record. The key
    # follows terminal_tool: the gateway session key, or the task id for a delegated child.
    try:
        from tools.terminal_tool import get_session_cwd
    except Exception:
        return ""
    try:
        from tools.approval import get_current_session_key

        session_key = get_current_session_key(default="") or task_id
    except Exception:
        session_key = task_id
    try:
        from agent.delegation_context import is_delegated_child_context

        key = (task_id or session_key) if is_delegated_child_context() else session_key
    except Exception:
        key = session_key
    try:
        value = get_session_cwd(key or None)
    except Exception:
        return ""
    return value if isinstance(value, str) else ""


def _toolset(tool_name: str) -> str:
    try:
        from tools.registry import registry

        return registry.get_toolset_for_tool(tool_name) or ""
    except Exception:
        return ""


def _session_context(ctx: Any) -> dict:
    context: dict[str, Any] = {}
    for key, read in (
        ("surface", ctx.session_surface),
        ("in_child", ctx.in_delegated_child),
        ("fork_origin", ctx.fork_origin),
    ):
        try:
            context[key] = read()
        except Exception:
            context[key] = None
    context["workspace"] = str(_declared_workspace(ctx))
    return context
