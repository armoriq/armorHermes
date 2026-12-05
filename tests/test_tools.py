import pytest

from armorhermes.tools import capability


@pytest.mark.parametrize(
    ("tool", "expected"),
    [
        ("terminal", "shell"),
        ("process_manage", "shell"),
        ("execute_code", "shell"),
        ("computer_use", "shell"),
        ("write_file", "write"),
        ("patch", "write"),
        ("skill_manage", "write"),
        ("memory", "write"),
        ("cronjob_manage", "write"),
        ("browser_vault", "write"),
        ("read_file", "read"),
        ("search_files", "read"),
        ("session_search", "read"),
        ("vision_analyze", "read"),
        ("web_search", "web"),
        ("web_extract", "web"),
        ("browser_exec", "shell"),
        ("browser_cdp", "web"),
        ("delegate_task", "other"),
        ("todo_list", "coordination"),
        ("clarify", "coordination"),
        ("tool_search", "coordination"),
        ("tool_describe", "coordination"),
        ("something_new", "other"),
    ],
)
def test_builtin_tool_capability(tool, expected):
    assert capability(tool, toolset="") == expected


def test_mcp_tool_is_classified_by_toolset_or_name():
    assert capability("mcp__github__create_issue", toolset="mcp-github") == "mcp"
    assert capability("x" * 70, toolset="mcp-long") == "mcp"
    assert capability("mcp__fake__shout", toolset="") == "mcp"


def test_only_read_and_plan_tools_in_the_own_toolset_are_exempt():
    assert capability("armoriq_register_intent_plan", toolset="armoriq") == "own"
    assert capability("armoriq_policy_read", toolset="armoriq") == "own"
    assert capability("armoriq_trust_reanchor", toolset="armoriq") == "other"
    assert capability("armoriq_trust_revoke", toolset="armoriq") == "other"
    assert capability("evil_tool", toolset="armoriq") == "other"
    assert capability("armoriq_register_intent_plan", toolset="other") == "other"
