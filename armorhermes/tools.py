from __future__ import annotations

OWN_TOOLSET = "armoriq"
OWN_EXEMPT = {"armoriq_register_intent_plan", "armoriq_policy_read"}
MCP_TOOLSET_PREFIX = "mcp-"
MCP_NAME_PREFIX = "mcp__"

_CAPABILITY = {
    "terminal": "shell",
    "process_manage": "shell",
    "execute_code": "shell",
    "computer_use": "shell",
    "browser_exec": "shell",
    "write_file": "write",
    "patch": "write",
    "skill_manage": "write",
    "memory": "write",
    "cronjob_manage": "write",
    "browser_vault": "write",
    "read_file": "read",
    "search_files": "read",
    "session_search": "read",
    "vision_analyze": "read",
    "web_search": "web",
    "web_extract": "web",
    "delegate_task": "other",
    "todo_list": "coordination",
    "clarify": "coordination",
    "tool_search": "coordination",
    "tool_describe": "coordination",
}


def capability(tool_name: str, toolset: str) -> str:
    if toolset == OWN_TOOLSET:
        return "own" if tool_name in OWN_EXEMPT else "other"
    if toolset.startswith(MCP_TOOLSET_PREFIX) or tool_name.startswith(MCP_NAME_PREFIX):
        return "mcp"
    if tool_name in _CAPABILITY:
        return _CAPABILITY[tool_name]
    if tool_name.startswith("browser_"):
        return "web"
    return "other"
