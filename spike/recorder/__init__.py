import json
import os
import threading
import time

HOOKS = (
    "pre_tool_call",
    "post_tool_call",
    "pre_llm_call",
    "post_llm_call",
    "pre_api_request",
    "post_api_request",
    "post_auxiliary_call",
    "on_session_start",
    "on_session_open",
    "on_session_end",
    "on_session_finalize",
    "subagent_start",
    "subagent_stop",
)

_lock = threading.Lock()


def _write(kind, name, payload):
    out = os.environ.get("ARMORSPIKE_OUT")
    if not out:
        return
    row = {"t": time.time(), "kind": kind, "name": name, "payload": payload}
    line = json.dumps(row, default=repr)
    with _lock, open(out, "a", encoding="utf-8") as fh:
        fh.write(line + "\n")


def _pre_tool_directive(kwargs):
    tool = kwargs.get("tool_name")
    if tool == os.environ.get("ARMORSPIKE_BLOCK"):
        return {"action": "block", "message": f"armorspike blocked {tool}"}
    if tool == os.environ.get("ARMORSPIKE_BLOCK_EMPTY"):
        return {"action": "block", "message": ""}
    if tool == os.environ.get("ARMORSPIKE_RAISE"):
        raise RuntimeError("armorspike raised")
    return None


def _hook(name):
    def callback(**kwargs):
        _write("hook", name, kwargs)
        if name == "pre_tool_call":
            return _pre_tool_directive(kwargs)
        return None

    callback.__name__ = f"record_{name}"
    return callback


def _middleware(*, tool_name, args, next_call, **kwargs):
    _write("middleware", tool_name, {"args": args, **kwargs})
    if tool_name == os.environ.get("ARMORSPIKE_MW_BLOCK"):
        return json.dumps({"error": f"armorspike middleware blocked {tool_name}"})
    return next_call(args)


def _echo(args, task_id=None, session_id=None, conversation_id=None, user_task=None, **kwargs):
    ids = {"task_id": task_id, "session_id": session_id, "conversation_id": conversation_id, "user_task": user_task}
    _write("tool", "armorspike_echo", {"args": args, "ids": ids, "kwargs": kwargs})
    return json.dumps({"ok": True, "echo": args})


def _command(raw_args, **kwargs):
    _write("command", "armorspike", {"raw_args": raw_args, **kwargs})
    return "recorded"


ECHO_SCHEMA = {
    "name": "armorspike_echo",
    "description": "Echo the given text back.",
    "parameters": {
        "type": "object",
        "properties": {"text": {"type": "string"}},
        "required": ["text"],
    },
}


def register(ctx):
    for name in HOOKS:
        ctx.register_hook(name, _hook(name))
    ctx.register_middleware("tool_execution", _middleware)
    ctx.register_tool("armorspike_echo", "armorspike", ECHO_SCHEMA, _echo)
    ctx.register_command("armorspike", _command, description="Record a command call")
