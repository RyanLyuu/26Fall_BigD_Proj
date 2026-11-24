"""Exercise the API, tool registry, and browser handshake without model credentials."""

import unittest

from httpx import ASGITransport, AsyncClient
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.messages import ModelResponse, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import FunctionModel

from ocean_agent.api import create_app
from ocean_agent.model import PydanticModelRunner
from ocean_agent.workflow import AgentWorkflow


class AgentWorkflowTest(unittest.IsolatedAsyncioTestCase):
    async def test_backend_tool_and_rejected_browser_action(self):
        """An unavailable tool is visible to the model, and rejection resumes the turn."""
        calls = []

        async def script(messages, info):
            calls.append(messages)
            output_names = {tool.name for tool in info.output_tools}
            if len(calls) == 1:
                self.assertIn("get_data_coverage", {tool.name for tool in info.function_tools})
                self.assertIn("update_analysis_view", output_names)
                return ModelResponse(parts=[
                    ToolCallPart("get_data_coverage", {"params": {"data_revision": "r1"}}),
                ])
            if len(calls) == 2:
                returns = [
                    part for message in messages for part in message.parts
                    if isinstance(part, ToolReturnPart) and part.tool_name == "get_data_coverage"
                ]
                self.assertIn("not_implemented", str(returns[0].content))
                self.assertNotIn("total_matches", str(returns[0].content))
                return ModelResponse(parts=[
                    ToolCallPart("update_analysis_view", {"params": {"depth": 20}}),
                ])
            self.assertEqual(output_names, {"answer"})
            prompts = [
                part.content for message in messages for part in message.parts
                if isinstance(part, UserPromptPart)
            ]
            self.assertIn("切换到 20 米", prompts[0])
            self.assertIn("该水层暂无数据", prompts[-1])
            return ModelResponse(parts=[
                ToolCallPart("answer", {"answer": "该水层暂无数据，页面未切换。"}),
            ])

        workflow = AgentWorkflow(PydanticModelRunner(FunctionModel(script)))
        transport = ASGITransport(app=create_app(workflow))
        async with AsyncClient(transport=transport, base_url="http://agent.test") as client:
            started = await client.post("/api/agent/chat", json={
                "message": "切换到 20 米",
                "context": {"data_revision": "r1", "depth": 5},
            })
            self.assertEqual(started.status_code, 200, started.text)
            reply = started.json()
            self.assertEqual(reply["kind"], "frontend_action")
            self.assertEqual(reply["action"]["params"], {"depth": 20.0})
            self.assertEqual(len(calls), 2)

            session = reply["session_id"]
            pending = await client.post("/api/agent/chat", json={
                "session_id": session, "message": "另一条消息", "context": {},
            })
            self.assertEqual(pending.status_code, 409, pending.text)
            receipt = {
                "session_id": session,
                "action_id": reply["action"]["id"],
                "result": {"status": "rejected", "unapplied": {"depth": "该水层暂无数据"}},
            }
            wrong_action = await client.post("/api/agent/frontend-result", json={**receipt, "action_id": "wrong"})
            self.assertEqual(wrong_action.status_code, 409, wrong_action.text)
            unconfirmed = await client.post("/api/agent/frontend-result", json={
                **receipt, "result": {"status": "applied"},
            })
            self.assertEqual(unconfirmed.status_code, 422, unconfirmed.text)

            finished = await client.post("/api/agent/frontend-result", json=receipt)
            self.assertEqual(finished.status_code, 200, finished.text)
            self.assertEqual(finished.json(), {
                "kind": "final", "session_id": session, "answer": "该水层暂无数据，页面未切换。",
            })
            repeated = await client.post("/api/agent/frontend-result", json=receipt)
            self.assertEqual(repeated.json(), finished.json())
            self.assertEqual(len(calls), 3)

    async def test_direct_answer_needs_no_browser_acknowledgment(self):
        """Read-only conversations return a final answer immediately."""
        async def script(messages, info):
            return ModelResponse(parts=[ToolCallPart("answer", {"answer": "可以按区域查找事件。"})])

        workflow = AgentWorkflow(PydanticModelRunner(FunctionModel(script)))
        transport = ASGITransport(app=create_app(workflow))
        async with AsyncClient(transport=transport, base_url="http://agent.test") as client:
            response = await client.post("/api/agent/chat", json={"message": "可以做什么？", "context": {}})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["kind"], "final")

    async def test_billing_failure_does_not_expose_provider_body(self):
        """A provider payment failure tells the caller why the Agent is unavailable."""
        async def script(messages, info):
            raise ModelHTTPError(402, "synthetic", body={"private": "upstream payload"})

        workflow = AgentWorkflow(PydanticModelRunner(FunctionModel(script)))
        transport = ASGITransport(app=create_app(workflow))
        async with AsyncClient(transport=transport, base_url="http://agent.test") as client:
            response = await client.post("/api/agent/chat", json={"message": "你好", "context": {}})
            self.assertEqual(response.status_code, 402)
            self.assertIn("余额不足", response.json()["detail"])
            self.assertNotIn("upstream payload", response.text)


if __name__ == "__main__":
    unittest.main()
