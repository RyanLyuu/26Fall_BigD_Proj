# 自动拉取、处理和前端缓存流水线

## 数据流

CMEMS 官方目录检查 → 分块增量下载 → 统一网格/深度/单位 → 原网格异常分类 → Ocetrac 闭运算/开运算 → 有效海水掩膜 → 逐深度水平面积筛选 → 三维对象/时间追踪 → 最终事件格点缓存 → 完整切片索引 → 原子切换 `latest.json` → 前端自动读取。

- 原始标准化快照：`/opt/ocean-workbench/data/cmems`，不对公网开放。
- 处理结果：`/opt/ocean-workbench/analysis-cache/objects/<指纹>/masks.nc`，分别保存原始阈值分类 `raw_classification`、最终事件显示分类 `classification`、有效掩膜和各组合的最终追踪标签，不对公网开放。
- 公开 JSON：`objects/<指纹>/public`，包含 0.25° 最终事件格点、全部保留事件的摘要和详情、时间曲线、日期对应的深度剖面；不再生成粗网格全景缓存。
- 最大的原网格地图 JSON 仅保存 gzip 预压缩副本；Nginx 按浏览器能力直接传压缩内容或解压，前端 URL 不变，避免全历史结果缓存挤满磁盘。
- 版本索引：`public/generations/<版本>.json`；只有各空间分片齐全的时间切片才能入索引。
- 表层地图包：索引中的 `surfaceCore` 指向 `public/surface/<指纹>-surface-v3.bin.gz`。主包保存 0.25° 原网格坐标轴、格点占用位图、事件归属字典、默认着色强度和事件目录。列用小端格式与字节重排编码，无损还原。筛选后才需要的强度单独按 `thetao`、`o2`、`ph` 存在 `<指纹>-surface-v3-<要素>.bin.gz` 中；没有对应格点时不创建该列文件。实测值、阈值和参考波动留在原数值分片，悬停时按需读取。已有的 `surfaceMap`、`surface` 和原分片均可用作回退。
- 当前版本：`public/latest.json`，新结果完整写入后才原子替换。
- 作业状态：私有 `jobs/{process,daily,history}.json`、`status.json`；公开 `/api/analysis/status.json` 仅包含不敏感运行状态。

前端默认读取真实缓存，不再自动把 mock 当作成功结果。未发布、加载失败、参考不足和正常无异常各自有提示；演示数据必须手动切换。每 30 秒检查缓存版本，并在页面重新可见时检查。选择日期、深度或事件会联动地图、摘要、曲线和剖面。导出包括数据来源、缓存版本和限制说明。

## 计算口径与当前边界

1. **空间计算与地图显示均为 0.25°，7 个目标深度。** 前端读取原网格缓存；已删除 2° 聚合显示、按缩放级别切换精度及超过 6 个分片退回粗网格的逻辑。旋转、放大和缩小不更换格点数据。表层地图优先读取整包，旧分片以最多 4 个并行任务加载，不降低空间精度。
   全球经度采用 `[-180°, 180°)`：部分快照同时包含 ±180°，处理时排除重复的 +180° 端点，但不修改原始下载。前端校验经纬度范围；错误数据不会让整个工作台崩溃。
2. 历史月均使用 1993–2022 固定基准期、同月温度 P90 / O₂ P10 / pH P10。每格点同月必须至少有 29 个有限样本，否则为未知；有 30 个有效样本时仍全部参与计算。缺测不补造。
3. 近期日均暂以已下载、非未来日期的同月短窗样本作为探索性参考，至少 10 个有限样本。**不是长期气候阈值，不等同于已验证的海洋热浪或生态缺氧标准。** 未来日期不参与参考分布；过去日期也仍是模式产品，不能冒充现场观测。
4. 分类在同时间、同深度、同格点上判断。所有三变量均有效且阈值可用时，生成三类单要素、三类双要素、三要素的排他空间类别；追踪采用包含式组合，保留其真实掩膜。
5. 最短持续条件为 1 个原始切片，不偷偷加 5 天要求。月数据不插值成日数据。
6. Ocetrac 0.1.7 完整生产链路：调用 `SurfTrack.morphological_operations` 执行逐时间/逐深度闭运算→开运算，再调用 `DeepTrack.filter_area_2d_global_depth` 执行水平面积筛选，随后执行连通对象及时间追踪。默认形态半径 **3 格点**；每一深度的有效水平面积门槛为 `max(100 格点, 所有输入时刻水平对象面积的第 25 百分位)`，分布范围是当前空间分片和计算窗口，不冒充全球统计或普适生态阈值。原有 4 体素条件仅作后续三维对象下限，不能再让竖向几个孤点绕过水平筛选。
   上游形态运算的 wrap 边界以外层 halo 适配：只有完整全球经度才周期连接；纬度和区域两侧不周期连接。输出重新应用有效海水掩膜，陆地和缺测不进入事件。闭运算补入的正常海水格点属于算法事件足迹，不声称其原始值超阈；事件详情保存 `rawExceedanceVoxels` 和 `morphologyAddedVoxels`，追踪元数据记录各阶段格点数量、参数、有效面积门槛。稀疏执行路径与上游时间追踪保持等价，已测试体积加权。
7. **此次上线的是分片计算缓存链路，不是完整全球跨分片事件目录。** 当前追踪局限于下载空间片和时间窗口（历史按自然年，近期至多 45 日），没有跨片、跨年或月/日接续拼接。界面明确标注；不能把分片对象数量当成全球独立事件总数。原有 `tracking/evolution.py` 保留，后续可以在全局边界拼接后扩展事件摘要连接。
8. 地图只从有效的最终追踪标签生成格点，每个格点必须能对应事件编号、摘要和详情；删除每类仅取前 8 个摘要的限制。同格点保留单要素/复合事件的包含式成员关系，颜色优先显示最高阶的已追踪组合；不会把独立清理的单要素直接拼出没有追踪过的复合类别。前端要求 `gridStage=ocetrac_processed_events`，拒绝原始异常缓存或无事件编号格点。曲线和剖面仍使用实际代表格点数据，缺失不连线。
9. **地图颜色深浅来自具体数值，不再用恒为 100% 的水平覆盖占比着色。** 每格点另附 `*-values-v1.json.gz`，保存温度/O₂/pH 实际值、同格点同月同深度阈值、同参考样本的总体标准差和标准化超阈强度。高温为 `max(T−P90,0)/σT`，低氧为 `max(P10−O₂,0)/σO₂`，高酸度为 `max(P10−pH,0)/σpH`；复合类别取其参与要素的上述指标平均值，不直接相加不同物理单位。固定色标为 0、1、≥2，不按视窗/分片/日期重新 min-max 拉伸；≥2 仅颜色饱和，实际值仍保留。形态学补入而未超阈的要素贡献 0，零方差或参考不足为未知灰色，不伪造强度；该指标不是生态损害或统计协同指数。悬停展示实际值、单位、阈值和强度。旧事件对象采用追加版本化数值文件升级，原事件掩膜、事件编号、摘要与原生格点文件保持不变；所有分组补齐后才发布带 `mapValuesVersion=1` 的新索引，每日新增结果自动沿用。

10. **事件三维视图使用 Ocetrac 处理之前的原始超阈格点。** 发布版本的 `rawVolumeVersion=1` 表示所有已索引对象都有相应产品。对象内的 `raw-volume-index-v1.json` 保存实际采样日期、目标深度及各事件整个时段的地理边界（格点中心的西、南、东、北；西大于东表示跨日期线）。同一分片每天只发布一份 `YYYY-MM-DD-raw-volume-v1.json.gz`，原始格点为 `[经度, 纬度, 深度米, 超阈位码]`。它直接来自 `raw_classification` 及 `known`，该日所有水层都在同一帧中。筛选事件类型时使用和 Ocetrac 输入相同的包含式位码条件。窗口内满足条件的点可能来自后来被剔除的斑块或邻近其他事件；只表示该处原始异常，不表示追踪成员关系。历史月份只在真实采样月切换，不虚构逐日结果。

这些阈值、最小对象大小、缓存保留、历史起点等参数集中在 `config/pipeline.json`。修改后输入/配置指纹变化会触发对应缓存重算。对已有对象新增三维视图时，在更新流水线代码后运行一次 `runner --action process`（服务器上为 `ocean-analysis-bootstrap.service`）；它从对象私有的 `masks.nc` 追加版本化旁路文件，不用重新计算已缓存对象的 Ocetrac 标签，不改变旧对象文件与事件编号。所有对象补齐后才切换到含新能力的索引。

## 调度与恢复

- `ocean-analysis-bootstrap.service`：首次处理服务器上已有数据；不重新下载。
- `ocean-data-sync.timer` → `ocean-data-sync.service`：每天北京时间 04:30 起随机延迟 0–15 分钟，检查目录并更新近期数据、最新历史月，随后处理与发布缓存。
- `ocean-history-backfill.service`：从当前可用最新历史月倒序补到 **1993-01**，不是只拉最近两个月。每批 36 个 tile/time 下载任务（正常对应一个全球月），处理新增缓存后释放调度锁，再继续下一批；下载断点由已校验的 manifest 复用。
- 三个作业共用工作流锁；每日更新在批次之间优先。不会让两个大作业同时占满这台 8GB 主机。手动绕过 runner 调旧下载命令仍会被底层数据锁保护，但不推荐。
- 下载失败或磁盘保留空间不足会保留原数据及上一次前端缓存；历史任务每 5 分钟重试。服务随服务器启动恢复，已完成快照不重复下载。
- 内容哈希对象只处理改变的输入。历史基准样本未达门槛时不会因每新增一个不足量样本而反复重算旧结果；达到门槛后自动使相关阈值结果失效、重算。
- 旧版本至少保留 24 小时且至少保留最近 3 个，保护仍持有旧索引的浏览器。回收只删除无引用的分析缓存，不删除 CMEMS 原始快照。

## 运维命令

```bash
# 本地；必须先有 cmems_sync 发布的标准化 manifest/NetCDF
.venv/bin/python -B -m data_processing.pipeline.runner --action process

# 服务器：查看进度
sudo systemctl status ocean-analysis-bootstrap ocean-history-backfill ocean-data-sync
sudo journalctl -u ocean-analysis-bootstrap -u ocean-history-backfill -u ocean-data-sync -f
cat /opt/ocean-workbench/analysis-cache/status.json
cat /opt/ocean-workbench/analysis-cache/jobs/history.json
cat /opt/ocean-workbench/data/cmems/status.json

# 手动触发每日检查 + 处理 + 发布
sudo systemctl start --no-block ocean-data-sync

# 只读逐格点验收：地图范围/类别/事件编号必须与 masks.nc 最终标签一致
.venv/bin/python -B -m data_processing.pipeline.validate \
  --cache-root /opt/ocean-workbench/analysis-cache --date 2026-11-11 --depth 20

# 前端本地开发，/api 代理到已部署服务器
npm run dev -- --host 0.0.0.0

# 测试
.venv/bin/python -B -m unittest discover -s tests/data_processing -q
npm run typecheck
npm run test:grid
npm run build
```

安装脚本 `deploy/install-data-sync.sh` 安装对应单元；首次需要先启动 bootstrap，之后启用 history。Nginx 只暴露处理后专用公开 JSON 路径，不更改原始数据目录访问权限。
