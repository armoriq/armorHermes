import json

import pytest

from armorhermes.agent_tools import SPECS, TOOLSET, make_handler
from armorhermes.client import DaemonUnavailable


class FakeClient:
    def __init__(self, reply=None, error=None):
        self.reply = reply
        self.error = error
        self.calls = []

    def request(self, kind, body):
        self.calls.append((kind, body))
        if self.error:
            raise self.error
        return self.reply


def test_every_tool_is_namespaced_and_has_a_schema():
    names = [spec.name for spec in SPECS]
    assert names == [
        "armoriq_register_intent_plan",
        "armoriq_policy_read",
        "armoriq_trust_reanchor",
        "armoriq_trust_revoke",
        "armoriq_trust_delegate",
    ]
    for spec in SPECS:
        assert spec.schema["name"] == spec.name
        assert spec.schema["parameters"]["type"] == "object"
        assert spec.schema["description"]
    assert TOOLSET == "armoriq"


def test_plan_schema_accepts_goal_steps_or_plan():
    schema = SPECS[0].schema["parameters"]
    assert set(schema["properties"]) == {"goal", "steps", "plan", "reason"}
    step = schema["properties"]["steps"]["anyOf"][0]["items"]
    assert step["required"] == ["action", "arguments"]
    for form in ('{"free": null}', '{"deferred": "step 1"}'):
        assert form in SPECS[0].schema["description"] and form in step["properties"]["arguments"]["description"]


def test_delegate_schema_takes_a_subtree_and_names_the_child_not_its_public_key():
    schema = SPECS[-1].schema["parameters"]
    assert set(schema["properties"]) == {"subtreePath", "validitySeconds", "delegateAgentId", "delegateApiKeyId"}
    assert schema["required"] == ["subtreePath"]
    assert "token" in SPECS[-1].schema["description"]


def test_handler_forwards_args_and_ids():
    client = FakeClient({"ok": True, "text": "Plan registered."})
    handler = make_handler(client, "register_plan")
    out = handler({"goal": "g", "steps": [{"action": "terminal"}]}, task_id="t", session_id="s", conversation_id="c")
    assert json.loads(out) == {"result": "Plan registered."}
    kind, body = client.calls[0]
    assert kind == "register_plan"
    assert body["args"] == {"goal": "g", "steps": [{"action": "terminal"}]}
    assert body["ids"] == {"task_id": "t", "session_id": "s", "conversation_id": "c"}


def test_daemon_refusal_becomes_an_error():
    handler = make_handler(FakeClient({"ok": False, "text": "Plan rejected: no steps"}), "register_plan")
    assert json.loads(handler({})) == {"error": "Plan rejected: no steps"}


@pytest.mark.parametrize("client", [FakeClient(error=DaemonUnavailable("down")), FakeClient(error=RuntimeError("x"))])
def test_unavailable_daemon_becomes_an_error(client):
    out = json.loads(make_handler(client, "policy_read")({}))
    assert out["error"].startswith("ArmorIQ")


def test_reply_without_text_becomes_an_error():
    out = json.loads(make_handler(FakeClient({"ok": True}), "policy_read")({}))
    assert out["error"].startswith("ArmorIQ")


def test_non_dict_args_are_sent_as_empty():
    client = FakeClient({"ok": True, "text": "ok"})
    make_handler(client, "policy_read")("oops")
    assert client.calls[0][1]["args"] == {}
