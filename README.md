# 海洋复合极端事件分析

首次运行先执行 `npm ci`，然后运行 `npm run dev` 启动开发网页。分析数据和 AI 研究助手默认使用线上服务；发送问题会消耗线上模型额度。
若要调试 Agent 后端，按 [Agent 启动说明](ocean_agent/README.md#本地启动与验证) 启动本地服务，
再运行 `npm run dev:local-agent`，将助手请求转发到 `127.0.0.1:8010`。

## 数据拉取与每日更新

已提供历史月均、近期日均的官方目录检查、分块下载、预处理、增量刷新和服务器每日定时任务。默认只看下载计划，不实际拉取。安装、CMEMS账号登录、首次补齐及定时任务见 [数据更新说明](data_processing/docs/DATA_SYNC.md)。

```bash
.venv/bin/python -m pip install -r data_processing/requirements-sync.txt
.venv/bin/copernicusmarine login
.venv/bin/python -B -m data_processing.acquisition.cmems_sync
# 确认计划后再实际下载
.venv/bin/python -B -m data_processing.acquisition.cmems_sync --execute
```

## 服务器部署

部署方式、目录及运行命令见 [服务器部署说明](deploy/README.md)。前端使用 Nginx 常驻托管，Python 算法保留为离线模块。

## 后端事件识别

后端已接入 Ocetrac，支持逐月／逐日单要素、双要素和三要素异常，以及历史月均到近期日均的事件追踪。默认不要求连续五天。

```bash
.venv/bin/python -B -m data_processing.examples.demo_evolution
.venv/bin/python -B -m unittest discover -s tests/data_processing -v
```

第一条命令生成明确标记的全球粗网格演示数据及追踪结果。安装、真实数据输入、输出结构和当前计算规模限制见 [Ocetrac 演化模块说明](data_processing/docs/OCETRAC_EVOLUTION.md)。
