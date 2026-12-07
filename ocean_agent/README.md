# 海洋研究 Agent

这个子目录独立于现有页面和离线计算模块。用 Pydantic AI 接收用户问题、调用后端工具并决定是否请求页面操作；用 FastAPI 接收消息与页面回执。TypeScript 桥接层负责与页面交互。

| 文件 | 职责 |
| --- | --- |
| `contracts.py` | 页面快照、事件引用、操作回执和工具返回值 |
| `tools.py`、`published_tools.py` | 后端工具契约，以及读取公开缓存和项目方法文档的实现 |
| `model.py` | 注册工具，向模型提供页面上下文，约束模型输出 |
| `workflow.py` | 管理会话，暂停等待页面操作并根据回执恢复 |
| `api.py` | 提供消息和回执接口 |
| `frontend/contracts.ts`、`frontend/workflow.ts` | 浏览器协议、前端工具适配接口及执行流程 |

## 一轮对话

1. 浏览器通过 `AnalysisHost.getAnalysisContext()` 获取当前页面快照，通过 `POST /api/agent/chat` 传给后端。这个快照就是 `get_analysis_context` 的结果。
2. Agent 可查询数据覆盖、搜索事件、读取详情、曲线和剖面、比较指标。若无需改变页面，接口直接返回 `kind: "final"`。
3. 若模型请求更新地图或图表，接口返回 `kind: "frontend_action"` 和动作 ID。浏览器通过 `AnalysisHost.applyAnalysisView()` 校验并执行 `update_analysis_view`，报告实际应用状态或拒绝原因。
4. 浏览器通过 `POST /api/agent/frontend-result` 交回会话 ID、动作 ID 和回执，Agent 再生成最终回答。每轮最多一个页面操作，可以在同一个操作里更新多个字段。

浏览器保留响应中的 `session_id` 用于下一轮。回执发送失败时，可用 `FrontendAcknowledgmentError.receipt` 调用 `transport.completeFrontendAction()` 重试，避免再次操作页面。后端允许在下一轮开始前重发相同回执。

## 本地启动与验证

从仓库根目录运行。建议为 Agent 单独建环境（Python 3.11+）：

```sh
python -m venv .venv/ocean-agent
source .venv/ocean-agent/bin/activate
python -m pip install -r ocean_agent/requirements.txt
(umask 077; cp -n ocean_agent/.env.example ocean_agent/.env)
# 仅在 ocean_agent/.env 中填入 DEEPSEEK_API_KEY，按需设置 OCEAN_AGENT_CACHE_ROOT。
python -m uvicorn ocean_agent.api:app --host 127.0.0.1 --port 8010
```

启动后可在 `http://127.0.0.1:8010/docs` 查看接口。若要在开发网页中使用这个本地服务，另开一个终端运行 `npm run dev:local-agent`。普通的 `npm run dev` 使用已部署的 Agent。未配置模型时，本地对话接口会返回 503。下面的测试使用本地脚本模型走完后端调用和浏览器回执，无需凭据：

```sh
python -m pip install -r ocean_agent/requirements-test.txt
python -m unittest discover -s ocean_agent/tests -v
node_modules/.bin/tsc --noEmit --strict --target ES2020 --module ESNext \
  --moduleResolution Bundler --lib ES2020,DOM ocean_agent/frontend/workflow.ts
```

## 平台接入与能力边界

- **前端**：助手窗口通过 `src/lib/agentAnalysisHost.ts` 读取和操作当前页面。默认开发模式通过 Vite 转发到线上，再由 Nginx 转发到线上 Agent；仅 `npm run dev:local-agent` 将 `/api/agent` 转发到本机。事件定位会校验数据版本和分片，页面只切换到已发布的表层切片。
- **后端**：默认读取本地 `data/analysis-cache`，线上工具只读取网站已公开的缓存。完整轨迹和谱系、自由区域统计及 Agent 文件导出暂未开放。方法文档不注册为线上工具；本地部署可在确认文档可交给模型处理后设置 `OCEAN_AGENT_ENABLE_LOCAL_DOCS=1`。
- **模型**：使用 DeepSeek 时，提交的问题、相关页面状态以及公开分析工具的查询结果会用于生成回答。

会话在单进程内存中保存，闲置一小时后过期，重启会清空。服务器配置见 [部署说明](../deploy/README.md#海洋研究助手)。

每个处理阶段最多调用模型 32 次、调用后端工具 96 次，累计输入和输出上限为 200 万 tokens。累计用量包含每次请求重复发送的历史消息和工具结果，不等同于模型的单次上下文长度。DeepSeek 单次输出上限为 16,384 tokens。收到页面回执后若达到阶段上限，仍会显示浏览器确认的操作结果。
