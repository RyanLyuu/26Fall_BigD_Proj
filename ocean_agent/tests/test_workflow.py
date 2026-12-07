"""Exercise the API, tool registry, and browser handshake without model credentials."""

import unittest

from httpx import ASGITransport, AsyncClient
from pydantic_ai.exceptions import ModelHTTPError
from pydantic_ai.messages import ModelResponse, TextPart, ToolCallPart, ToolReturnPart, UserPromptPart
from pydantic_ai.models.function import FunctionModel
from pydantic_ai.usage import RequestUsage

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

    async def test_usage_limit_on_receipt_still_completes_the_turn(self):
        """An over-budget receipt reply reports only the observed outcome and can be replayed."""
        calls = 0

        async def script(messages, info):
            nonlocal calls
            calls += 1
            if calls == 1:
                return ModelResponse(parts=[
                    ToolCallPart("update_analysis_view", {"params": {"depth": 20, "chart_type": "depth"}}),
                ])
            if calls == 2:
                self.assertTrue(info.allow_text_output)
                self.assertNotIn("update_analysis_view", {tool.name for tool in info.output_tools})
                return ModelResponse(
                    parts=[TextPart("已完成全部操作。")],
                    usage=RequestUsage(input_tokens=2_000_001, output_tokens=20),
                )
            history = [part.content for message in messages for part in message.parts if isinstance(part, TextPart)]
            self.assertTrue(any("页面仅应用了部分操作" in message for message in history))
            self.assertNotIn("已完成全部操作。", history)
            return ModelResponse(parts=[ToolCallPart("answer", {"answer": "收到，下轮可以继续。"})])

        transport = ASGITransport(app=create_app(AgentWorkflow(PydanticModelRunner(FunctionModel(script)))))
        async with AsyncClient(transport=transport, base_url="http://agent.test") as client:
            chat = {"message": "切换到 20 米并打开深度图", "context": {"depth": 5}}
            started = await client.post("/api/agent/chat", json=chat)
            self.assertEqual(started.status_code, 200, started.text)
            action = started.json()
            session = action["session_id"]
            receipt = {
                "session_id": session, "action_id": action["action"]["id"],
                "result": {
                    "status": "partial", "actual_state": {"depth": 5, "chart_type": "depth"},
                    "unapplied": {"depth": "该水层暂无数据"},
                },
            }
            finished = await client.post("/api/agent/frontend-result", json=receipt)
            self.assertEqual(finished.status_code, 200, finished.text)
            answer = finished.json()["answer"]
            self.assertIn("页面仅应用了部分操作", answer)
            self.assertIn("未应用深度：该水层暂无数据", answer)
            self.assertNotIn("已完成全部操作", answer)
            repeated = await client.post("/api/agent/frontend-result", json=receipt)
            self.assertEqual(repeated.json(), finished.json())
            self.assertEqual(calls, 2)
            next_turn = await client.post("/api/agent/chat", json={**chat, "session_id": session})
            self.assertEqual(next_turn.status_code, 200, next_turn.text)
            self.assertEqual(calls, 3)

    async def test_receipt_accepts_plain_model_text(self):
        """The model can describe a confirmed page change using ordinary text."""
        async def script(messages, info):
            if info.allow_text_output:
                # Prior analysis and conversation make the receipt prompt
                # larger than the old cumulative limit by themselves.
                return ModelResponse(
                    parts=[TextPart("已打开深度图。")],
                    usage=RequestUsage(input_tokens=42_000, output_tokens=20),
                )
            return ModelResponse(parts=[ToolCallPart("update_analysis_view", {"params": {"chart_type": "depth"}})])

        transport = ASGITransport(app=create_app(AgentWorkflow(PydanticModelRunner(FunctionModel(script)))))
        async with AsyncClient(transport=transport, base_url="http://agent.test") as client:
            reply = (await client.post("/api/agent/chat", json={"message": "打开深度图", "context": {}})).json()
            finished = await client.post("/api/agent/frontend-result", json={
                "session_id": reply["session_id"], "action_id": reply["action"]["id"],
                "result": {"status": "applied", "actual_state": {"chart_type": "depth"}},
            })
            self.assertEqual(finished.status_code, 200, finished.text)
            self.assertEqual(finished.json()["answer"], "已打开深度图。")

    async def test_multi_event_research_can_finish_beyond_previous_limits(self):
        """A multi-event comparison can use more than six requests and ten lookups."""
        refs = [{"event_id": f"event-{index}", "shard_id": "shard", "data_revision": "r1"} for index in range(3)]
        profiles = [("get_depth_profile", {"event_ref": ref, "date": "2026-11-25"}) for ref in refs]
        series = [("get_event_timeseries", {"event_ref": ref}) for ref in refs]
        batches = [
            [("get_data_coverage", {})],
            [("search_events", {"variables": ["thetao"], "time_mode": "recent"})],
            [("get_event_details", {"event_ref": ref}) for ref in refs],
            profiles[:2], series[:2], [profiles[2], series[2]],
            [("compare_events", {"event_refs": refs})],
        ]
        calls = 0

        async def script(messages, info):
            nonlocal calls
            calls += 1
            if calls <= len(batches):
                return ModelResponse(
                    parts=[ToolCallPart(name, {"params": params}) for name, params in batches[calls - 1]],
                    usage=RequestUsage(input_tokens=8_000, output_tokens=80),
                )
            returns = [part for message in messages for part in message.parts if isinstance(part, ToolReturnPart)]
            self.assertEqual(len(returns), 12)
            self.assertEqual(returns[-1].tool_name, "compare_events")
            return ModelResponse(parts=[ToolCallPart("answer", {"answer": "已汇总三个事件的可用结果。"})])

        transport = ASGITransport(app=create_app(AgentWorkflow(PydanticModelRunner(FunctionModel(script)))))
        async with AsyncClient(transport=transport, base_url="http://agent.test") as client:
            response = await client.post("/api/agent/chat", json={"message": "比较近期三个高温事件", "context": {}})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["answer"], "已汇总三个事件的可用结果。")
            self.assertEqual(calls, 8)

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
