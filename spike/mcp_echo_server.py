"""Minimal stdio MCP server with one tool, `shout`. Standard library only."""

import json
import sys

TOOL = {
    "name": "shout",
    "description": "Return the text in upper case.",
    "inputSchema": {
        "type": "object",
        "properties": {"text": {"type": "string"}},
        "required": ["text"],
    },
}


def reply(msg_id, result):
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg_id, "result": result}) + "\n")
    sys.stdout.flush()


def handle(msg):
    method = msg.get("method")
    if "id" not in msg:
        return
    if method == "initialize":
        reply(msg["id"], {
            "protocolVersion": msg.get("params", {}).get("protocolVersion", "2025-06-18"),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "spikeecho", "version": "0.0.1"},
        })
    elif method == "tools/list":
        reply(msg["id"], {"tools": [TOOL]})
    elif method == "tools/call":
        text = msg.get("params", {}).get("arguments", {}).get("text", "")
        reply(msg["id"], {"content": [{"type": "text", "text": text.upper()}]})
    else:
        reply(msg["id"], {})


for line in sys.stdin:
    line = line.strip()
    if line:
        handle(json.loads(line))
