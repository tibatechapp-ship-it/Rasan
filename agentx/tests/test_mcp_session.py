import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import unittest

from rasan_agentx.tools.mcp_bridge import McpBridge
from rasan_agentx.tools.mcp_session import (InMemoryLink, McpClientSession,
                                            McpServerSession,
                                            McpSessionError)
from rasan_agentx.tools.registry import ToolRegistry


def _server(call_fn=None):
    tools = [
        {"name": "add", "description": "جمع عددين",
         "inputSchema": {"type": "object",
                         "properties": {"a": {"type": "integer"},
                                        "b": {"type": "integer"}},
                         "required": ["a", "b"]}},
        {"name": "boom", "description": "أداة تفشل دائماً",
         "inputSchema": {"type": "object", "properties": {}}},
    ]
    def default_call(name, args):
        if name == "boom":
            raise RuntimeError("انفجار متعمد")
        return str(args["a"] + args["b"])
    return McpServerSession(tools, call_fn or default_call,
                            server_name="srv-1")


class TestServerProtocol(unittest.TestCase):
    def test_initialize_handshake(self):
        srv = _server()
        resp = srv.handle_request(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize",
             "params": {"protocolVersion": "2024-11-05"}})
        self.assertEqual(resp["result"]["protocolVersion"], "2024-11-05")
        self.assertEqual(resp["result"]["serverInfo"]["name"], "srv-1")
        self.assertEqual(srv.state, "initialized")

    def test_version_mismatch_declared(self):
        srv = _server()
        resp = srv.handle_request(
            {"jsonrpc": "2.0", "id": 1, "method": "initialize",
             "params": {"protocolVersion": "1999-01-01"}})
        self.assertEqual(resp["error"]["code"], -32602)
        self.assertIn("2024-11-05", resp["error"]["message"])
        self.assertEqual(srv.state, "new")   # لم تُفتح الجلسة

    def test_tools_list_requires_initialize(self):
        srv = _server()
        resp = srv.handle_request({"jsonrpc": "2.0", "id": 1,
                                   "method": "tools/list"})
        self.assertEqual(resp["error"]["code"], -32002)
        self.assertIn("initialize", resp["error"]["message"])

    def test_tools_list_after_init(self):
        srv = _server()
        srv.handle_request({"jsonrpc": "2.0", "id": 1,
                            "method": "initialize",
                            "params": {"protocolVersion": "2024-11-05"}})
        resp = srv.handle_request({"jsonrpc": "2.0", "id": 2,
                                   "method": "tools/list"})
        names = [t["name"] for t in resp["result"]["tools"]]
        self.assertEqual(names, ["add", "boom"])
        self.assertIn("inputSchema", resp["result"]["tools"][0])

    def test_tool_call_success(self):
        srv = _server()
        srv.handle_request({"jsonrpc": "2.0", "id": 1,
                            "method": "initialize",
                            "params": {"protocolVersion": "2024-11-05"}})
        resp = srv.handle_request(
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
             "params": {"name": "add", "arguments": {"a": 2, "b": 3}}})
        self.assertFalse(resp["result"]["isError"])
        self.assertEqual(resp["result"]["content"][0]["text"], "5")

    def test_tool_failure_is_result_not_protocol_error(self):
        srv = _server()
        srv.handle_request({"jsonrpc": "2.0", "id": 1,
                            "method": "initialize",
                            "params": {"protocolVersion": "2024-11-05"}})
        resp = srv.handle_request(
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
             "params": {"name": "boom", "arguments": {}}})
        self.assertTrue(resp["result"]["isError"])
        self.assertIn("انفجار", resp["result"]["content"][0]["text"])
        self.assertNotIn("error", resp)

    def test_unknown_tool_declared_with_catalog(self):
        srv = _server()
        srv.handle_request({"jsonrpc": "2.0", "id": 1,
                            "method": "initialize",
                            "params": {"protocolVersion": "2024-11-05"}})
        resp = srv.handle_request(
            {"jsonrpc": "2.0", "id": 2, "method": "tools/call",
             "params": {"name": "ghost", "arguments": {}}})
        self.assertEqual(resp["error"]["code"], -32602)
        self.assertIn("ghost", resp["error"]["message"])

    def test_malformed_request_rejected(self):
        resp = _server().handle_request({"method": "tools/list"})
        self.assertEqual(resp["error"]["code"], -32600)

    def test_unknown_method_declared(self):
        srv = _server()
        srv.handle_request({"jsonrpc": "2.0", "id": 1,
                            "method": "initialize",
                            "params": {"protocolVersion": "2024-11-05"}})
        resp = srv.handle_request({"jsonrpc": "2.0", "id": 2,
                                   "method": "resources/read"})
        self.assertEqual(resp["error"]["code"], -32601)

    def test_closed_session_rejects_all(self):
        srv = _server()
        srv.close()
        resp = srv.handle_request({"jsonrpc": "2.0", "id": 1,
                                   "method": "initialize",
                                   "params": {"protocolVersion":
                                              "2024-11-05"}})
        self.assertEqual(resp["error"]["code"], -32002)


class TestClientLifecycle(unittest.TestCase):
    def test_client_full_lifecycle(self):
        link = InMemoryLink(_server())
        client = McpClientSession(link)
        self.assertFalse(client.closed)
        client.initialize()
        tools = client.list_tools()
        self.assertEqual(len(tools), 2)
        out = client.call_tool("add", {"a": 10, "b": 32})
        self.assertFalse(out["isError"])
        self.assertEqual(out["content"][0]["text"], "42")
        client.close()
        self.assertTrue(client.closed)
        with self.assertRaises(McpSessionError):
            client.call_tool("add", {"a": 1, "b": 1})

    def test_client_requires_initialize_first(self):
        client = McpClientSession(InMemoryLink(_server()))
        with self.assertRaises(McpSessionError) as ctx:
            client.list_tools()
        self.assertIn("initialize", str(ctx.exception))


class TestBridgeIntegration(unittest.TestCase):
    def test_load_session_imports_and_executes(self):
        reg = ToolRegistry()
        bridge = McpBridge(reg, server="srv-1")
        client = McpClientSession(InMemoryLink(_server()))
        imported = bridge.load_session(client)
        self.assertEqual(imported, ["mcp_add", "mcp_boom"])
        self.assertTrue(bridge.connected)
        obs = reg.run("mcp_add", {"a": 20, "b": 22})
        self.assertTrue(obs.ok)
        self.assertEqual(obs.result["result"], "42")
        # أداة الخادم الفاشلة: خطأ الأداة يصلح المسار لا يهدم
        obs2 = reg.run("mcp_boom", {})
        self.assertFalse(obs2.ok)
        self.assertIn("انفجار", obs2.error)

    def test_schema_validation_inherited(self):
        reg = ToolRegistry()
        bridge = McpBridge(reg)
        bridge.load_session(McpClientSession(InMemoryLink(_server())))
        obs = reg.run("mcp_add", {"a": 2})   # b مفقود — مطلوب بالمخطط
        self.assertFalse(obs.ok)
        self.assertIn("المدخلات مرفوضة", obs.error)
        obs2 = reg.run("mcp_add", {"a": "ليس رقماً", "b": 2})
        self.assertFalse(obs2.ok)

    def test_double_connection_rejected(self):
        reg = ToolRegistry()
        bridge = McpBridge(reg)
        bridge.load_session(McpClientSession(InMemoryLink(_server())))
        with self.assertRaises(ValueError) as ctx:
            bridge.load_session(McpClientSession(InMemoryLink(_server())))
        self.assertIn("متصل أصلاً", str(ctx.exception))

    def test_disconnect_closes_and_declares(self):
        reg = ToolRegistry()
        bridge = McpBridge(reg)
        client = McpClientSession(InMemoryLink(_server()))
        bridge.load_session(client)
        bridge.disconnect()
        self.assertFalse(bridge.connected)
        self.assertTrue(client.closed)
        obs = reg.run("mcp_add", {"a": 1, "b": 2})
        self.assertFalse(obs.ok)
        self.assertIn("مغلقة", obs.error)


if __name__ == "__main__":
    unittest.main(verbosity=2)
