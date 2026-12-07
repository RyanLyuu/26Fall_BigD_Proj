# 服务器部署

- 安装脚本和 systemd 服务默认使用 `ubuntu` 账号。
- 安装根目录：`/opt/ocean-workbench`。
- 每次上传保存在独立的 `releases/<版本>/` 中；`current` 指向当前版本。
- 前端：Nginx 提供构建后的 `dist`，由 systemd 管理，SSH 断开后仍运行。
- 算法：当前版本目录中的 `.venv`，独立于系统 Python。
- 原始样例和算法输出不在网站根目录内，不通过 Nginx 公开。

## 检查服务

将示例域名替换为已部署站点在 Nginx 中配置的 `server_name`。后续命令使用同一变量。

```bash
OCEAN_WORKBENCH_HOST=workbench.example.org
sudo systemctl status nginx --no-pager
curl -fsS http://127.0.0.1/healthz -H "Host: $OCEAN_WORKBENCH_HOST"
```

## 运行算法和测试

```bash
cd /opt/ocean-workbench/current
.venv/bin/python -B -m unittest discover -s tests/data_processing -v
.venv/bin/python -B -m data_processing.examples.demo_evolution
```

演示算法使用明确标记的合成数据，不代表全球真实数据已准备好。输入要求及真实数据命令见 `data_processing/docs/OCETRAC_EVOLUTION.md`。

## 更新前端

在当前版本目录中执行：

```bash
npm ci
npm run typecheck
npm run build
npm run test:grid
```

首次安装可从版本目录运行 `bash deploy/bootstrap.sh`。正式更新建议上传到新的版本目录，测试后切换 `current`，保留旧版本以便回退。

## 海洋研究助手

Agent 在独立的 systemd 服务中运行。线上工具只读网站已公开的分析缓存，服务监听本机 `127.0.0.1:8010`。以 `ubuntu` 登录后，首次部署先准备发布目录和环境文件：

```bash
sudo install -d -o ubuntu -g ubuntu /opt/ocean-workbench/ocean-agent /opt/ocean-workbench/ocean-agent/releases
sudo mkdir -p /etc/ocean-workbench
sudo touch /etc/ocean-workbench/ocean-agent.env
sudo chown root:root /etc/ocean-workbench/ocean-agent.env
sudo chmod 600 /etc/ocean-workbench/ocean-agent.env
sudoedit /etc/ocean-workbench/ocean-agent.env
```

在上述环境文件中填写 `DEEPSEEK_API_KEY` 和 `OCEAN_AGENT_MODEL=deepseek:deepseek-flash`。该文件由 systemd 加载，密钥不放在版本目录、网页或构建产物中。更换密钥后重启 Agent。

将 `ocean_agent/` 和 `deploy/` 上传到独立的 `/opt/ocean-workbench/ocean-agent/releases/<版本>/`，排除实际 `.env` 和本地虚拟环境。进入版本目录后运行：

```bash
sudo -v
bash deploy/install-ocean-agent.sh "$PWD"
```

脚本构建独立虚拟环境、启动新版本并检查本机健康端点。首次接入网站时，再安装同一版本的 Nginx 配置：

```bash
sudo install -m 644 deploy/nginx.conf /etc/nginx/sites-available/ocean-workbench
sudo nginx -t && sudo systemctl reload nginx
```

发布接入 Agent 的前端构建后，用一条不含实际页面状态的问候验证 Nginx、Agent 和 DeepSeek 已连通（该请求消耗模型额度）：

```bash
curl --fail-with-body --silent --show-error http://127.0.0.1/api/agent/chat \
  -H "Host: $OCEAN_WORKBENCH_HOST" -H 'Content-Type: application/json' \
  --data '{"message":"只回复你好，不要调用任何工具。","context":{}}'
```

Nginx 仅转发 `/api/agent/chat` 和 `/api/agent/frontend-result` 的 POST 请求，两条接口共享限额：每 IP 每分钟 6 次、全站每分钟 30 次，允许短时突发并限制并发。API 对访客开放，调用会消耗配置的 DeepSeek 额度；建议在 DeepSeek 后台监控用量。可通过 `sudo systemctl disable --now ocean-agent.service` 暂停 Agent 调用，站点和分析缓存仍可使用。日志可用 `sudo journalctl -u ocean-agent.service -n 50 --no-pager` 查看；访问量和限流可在 Nginx 日志中查看。Agent 的会话存于单进程内，重启会清空。

## 当前边界与安全

- 前端默认读取服务器真实分析缓存；mock 需要显式切换。每日拉取后自动处理并发布新版本，前端每 30 秒检查小版本索引。缓存接口不是即时大规模计算接口。
- `/healthz` 只检查网站服务，不表示真实数据或分析服务健康。
- 没有域名和证书时仅提供 HTTP；不要在该页面传输敏感数据。
- 对外提供 HTTP 时开放 TCP 80。管理用 SSH 建议使用公钥认证，仅允许管理员访问。
- 当前采用原网格分片处理与共享调度锁，不把全球长历史一次性载入内存。Ocetrac 对象尚未跨空间分片、跨年和月/日窗口拼接，不能把分片对象数量当成全球完整事件数量。近期为短窗探索性阈值，历史样本不足时不判定。

## 独立数据拉取环境

- 拉取版本存放在 `/opt/ocean-workbench/data-sync/releases/`，与网站版本分开，实际生效版本以 `readlink -f /opt/ocean-workbench/data-sync/current` 为准。
- 稳定入口：`/opt/ocean-workbench/data-sync/current`，在验证成功后建立链接并用于 systemd。
- 数据存放在 `/opt/ocean-workbench/data/cmems`。
- 登录凭据只保存在 `ubuntu` 的官方登录文件，权限600，不上传到项目或网站。
- 启用步骤、资源限制与进度含义见 [数据更新说明](../data_processing/docs/DATA_SYNC.md)。
- 日常任务维护近期30天及可用预报、最新两个历史月；`ocean-history-backfill.service` 另行按批次补齐 1993 年起的全部可用历史月，并在批次间优先让出资源给每日更新。
- `config/data-sync.json` 中的 `download_workers` 默认2，使用独立进程并行下载和预处理；主进程串行提交索引，配置为1可退回串行。

```bash
sudo systemctl status ocean-data-sync.service --no-pager
sudo journalctl -u ocean-data-sync.service -n 50 --no-pager
sudo systemctl list-timers ocean-data-sync.timer
```

## 自动处理缓存与全历史回补

配置见 `config/pipeline.json`，详细算法口径、目录结构、恢复流程与已知边界见 [PIPELINE.md](../data_processing/docs/PIPELINE.md)。

```bash
# 首次只处理已下载数据，然后后台继续缺失历史月
sudo systemctl start --no-block ocean-analysis-bootstrap
sudo systemctl enable --now ocean-history-backfill

# 查看已发布缓存及实时任务
curl -fsS http://127.0.0.1/api/analysis/latest.json -H "Host: $OCEAN_WORKBENCH_HOST"
cat /opt/ocean-workbench/analysis-cache/status.json
sudo journalctl -u ocean-history-backfill -u ocean-data-sync -f
```

公开缓存使用独立目录 `/opt/ocean-workbench/analysis-cache`，Nginx 仅提供对外发布的分析产品，原始数据目录继续保持私有。原网格 JSON 和二进制地图包预压缩存储，Nginx 使用 `gzip_static` / `gunzip` 透明提供给客户端。

表层日期地图包在处理作业中由已有分片生成，不需重新下载数据或运行 Ocetrac。Nginx 以不可变资源提供 `/api/analysis/surface/<指纹>-surface-v3.bin` 和对应的按要素强度包 `<指纹>-surface-v3-<要素>.bin`。从项目目录执行 `PYTHONPATH=. .venv/bin/python deploy/publish-surface-maps.py /opt/ocean-workbench/analysis-cache --reserve-gb 8 --all` 可迁移当前发布中的所有有事件表层日期。只有整批二进制包就绪后才切换索引。新版索引不再引用旧整包；旧索引及其资源按原保留策略回收。原分片仍提供悬停数值、详情和读取失败时的回退。
