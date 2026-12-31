from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

TOOLSET = "armoriq"
UNAVAILABLE = "ArmorIQ: the local ArmorIQ service is not answering. Ask the user to run /armor status."

STEP = {
    "type": "object",
    "properties": {
        "action": {"type": "string", "description": "Tool name, e.g. terminal, write_file, mcp__server__tool"},
        "description": {"type": "string", "description": "Why this step is needed"},
        "arguments": {"type": "object", "description": "The tool arguments you expect to pass"},
    },
    "required": ["action"],
}
PLAN = {
    "type": "object",
    "properties": {
        "goal": {"type": "string", "description": "One-line summary of what the plan accomplishes"},
        "steps": {"type": "array", "items": STEP, "minItems": 1},
    },
    "required": ["goal", "steps"],
}


@dataclass(frozen=True)
class ToolSpec:
    name: str
    kind: str
    schema: dict


def _schema(name: str, description: str, properties: dict, required: list[str] | None = None) -> dict:
    params: dict[str, Any] = {"type": "object", "properties": properties}
    if required:
        params["required"] = required
    return {"name": name, "description": description, "parameters": params}


SPECS = (
    ToolSpec(
        "armoriq_register_intent_plan",
        "register_plan",
        _schema(
            "armoriq_register_intent_plan",
            "Declare the tools you intend to use for this task before calling them. ArmorIQ checks every later "
            "tool call against this plan; calls outside it are blocked.",
            {
                "goal": {"type": "string", "description": "One-line summary of what the plan accomplishes"},
                "steps": {
                    "anyOf": [{"type": "array", "items": STEP, "minItems": 1}, {"type": "string"}],
                    "description": "Ordered list of tool calls (array, or JSON-stringified array)",
                },
                "plan": {
                    "anyOf": [PLAN, {"type": "string"}],
                    "description": "Alternative: the whole plan as an object or JSON string",
                },
                "reason": {"type": "string", "description": "Required when replacing a plan: why it changed"},
            },
        ),
    ),
    ToolSpec(
        "armoriq_policy_read",
        "policy_read",
        _schema(
            "armoriq_policy_read",
            "Read the active ArmorIQ policy (a summary; reading one rule by id comes later). Read-only.",
            {"id": {"type": "string", "description": "Rule id to read"}},
        ),
    ),
    ToolSpec(
        "armoriq_trust_reanchor",
        "trust_reanchor",
        _schema(
            "armoriq_trust_reanchor",
            "Replace the registered plan with a revised one and record the change in the ArmorIQ audit log.",
            {
                "updatedPlan": PLAN,
                "reason": {"type": "string", "description": "Why the plan changed"},
            },
            ["updatedPlan"],
        ),
    ),
    ToolSpec(
        "armoriq_trust_revoke",
        "trust_revoke",
        _schema(
            "armoriq_trust_revoke",
            "Revoke the active intent token. Use when the user says stop or the plan has gone wrong.",
            {
                "reason": {"type": "string", "description": "Why the token is revoked"},
                "cascade": {"type": "boolean", "description": "Also revoke tokens delegated to sub-agents"},
            },
            ["reason"],
        ),
    ),
    ToolSpec(
        "armoriq_trust_delegate",
        "trust_delegate",
        _schema(
            "armoriq_trust_delegate",
            "Give a sub-agent authority limited to one part of the registered plan. Returns the trust id and the sub-agent's token.",
            {
                "subtreePath": {"type": "string", "description": "Plan subtree this delegation covers, e.g. /steps/[1]"},
                "validitySeconds": {"type": "number", "description": "How long the delegation is valid"},
                "delegateAgentId": {"type": "string", "description": "Names the sub-agent's token"},
                "delegateApiKeyId": {"type": "string", "description": "The sub-agent's key, an active key of your org; defaults to yours"},
            },
            ["subtreePath"],
        ),
    ),
)


def make_handler(client: Any, kind: str) -> Callable[..., str]:
    def handler(
        args: Any,
        task_id: str | None = None,
        session_id: str | None = None,
        conversation_id: str | None = None,
        **_: Any,
    ) -> str:
        body = {
            "args": args if isinstance(args, dict) else {},
            "ids": {"task_id": task_id or "", "session_id": session_id or "", "conversation_id": conversation_id or ""},
        }
        try:
            reply = client.request(kind, body)
        except Exception:
            return json.dumps({"error": UNAVAILABLE})
        text = reply.get("text") if isinstance(reply, dict) else None
        if not isinstance(text, str) or not text:
            return json.dumps({"error": UNAVAILABLE})
        return json.dumps({"result": text} if reply.get("ok") else {"error": text})

    handler.__name__ = f"armoriq_{kind}"
    return handler
