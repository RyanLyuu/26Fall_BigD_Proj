# CMEMS 数据拉取与每日增量更新

实现入口：`data_processing/acquisition/cmems_sync.py`。

## 已实现的范围

使用官方 `copernicusmarine==2.5.1`，每天先查询真实目录的版本、变量和时间范围，再下载本地缺少或应刷新的子集。不是用固定的“今天减10天”猜数据覆盖，也不调用旧 Motu 接口。

| 用途 | 产品 / 子数据集 | 下载变量 |
|---|---|---|
| 历史月均温度 | GLORYS12 / `cmems_mod_glo_phy_my_0.083deg_P1M-m` | `thetao` |
| 历史月均氧、pH | 多年BGC / `cmems_mod_glo_bgc_my_0.25deg_P1M-m` | `o2`, `ph` |
| 近期日均温度 | 物理分析预报 / `cmems_mod_glo_phy-thetao_anfc_0.083deg_P1D-m` | `thetao` |
| 近期日均氧 | BGC分析预报 / `cmems_mod_glo_bgc-bio_anfc_0.25deg_P1D-m` | `o2` |
| 近期日均pH | BGC分析预报 / `cmems_mod_glo_bgc-car_anfc_0.25deg_P1D-m` | `ph` |

每组取三个变量时间覆盖的交集；版本或 part 不明确时停止，不擅自猜选数据源。历史与近期产品的同质性、基准期和偏差校正仍需科学验证。

## 默认策略

配置文件为 `config/data-sync.json`，在项目根目录运行命令，数据默认写入 `data/cmems`。

- 全球共同覆盖范围 `180°W–180°E，80°S–90°N`，不是声称四个产品都有南极大陆附近的有效海水数据。
- 以 `60°经度 × 30°纬度` 划分36块，每个任务只下载一个日期或月份，不加载全球长序列。配置 `download_workers=2` 时最多同时处理两个分块；取值范围1–4，设为1恢复串行，旧配置不填此字段时仍使用串行。
- 并行采用独立进程，不在线程之间共享xarray／HDF5状态。每个分块依次拉取所需产品，任务队列最多保留与worker数量相同的在途任务。实际HTTP连接数还取决于官方SDK内部实现。
- 子进程只写各自的临时文件与唯一版本文件，只有主进程更新manifest和status。认证失效、磁盘不足或worker异常退出时停止派发新任务，收尾仍在运行的任务并保留成功结果；一般单块失败不阻塞其他分块。更换并发数不会改变数据profile和校验规则，已成功分块可续传复用。
- 下载原生网格的 `0–75 m`，为 `1、5、10、20、30、40、50 m` 插值留出上下邻层，再复用现有预处理，输出 BGC 的0.25°网格、float32压缩NetCDF。
- 下载带空间插值邻域，输出以半开区间分配格点，避免相邻块重复统计。原始数据暂存，任务成功或失败后清理该任务临时文件，不长期保留高分辨率温度副本。
- 默认近期窗口为 **UTC今天及之前29天 + 最多未来10天**；实际结尾以三个变量的共同可用日期为准。未来日期属于预报，今天为可能未完整发布的当日产品，不是实测。
- 同一UTC日重复运行跳过已成功任务；每天重新拉取最近7天及所有未来日期，以覆盖模型修订和滚动预报。保留上游提供的预报参考时刻等元数据，若没有提供则不推造初始化时间。
- 默认历史只同步**最新两个共同可用月份**，不在每日任务里重新拉取1993年以来的数据。目录更新时间改变会刷新这两个月；目录没有更新时间时，每日刷新一次。更早历史可显式补齐。
- 已保存的过去日期不会因退出30天展示窗口而自动删除，供事件时间轴衔接使用；也意味着长期存储会增长，应根据实际项目制定归档策略。
- 所有数据都来自模式产品，不能把日期落在过去就称为实测或最终再分析。当前保存的是每个日期最新获取的模式状态，不是每轮预报初始化的完整档案。

**注意：这只是按块准备数据，不代表已把 Ocetrac 改成跨空间块／时间块的全局追踪。** 向算法提供全局输入时还需拼接空间块和处理追踪边界，不能把每块独立编号后当作完整全球事件。

## 1. 本地安装和登录

```bash
.venv/bin/python -m pip install -r data_processing/requirements-sync.txt
.venv/bin/copernicusmarine login
```

登录使用免费的 **Copernicus Marine 账号**。通过官方工具交互式输入凭据，登录文件保存在用户目录。请勿将凭据写入项目配置、命令行参数或 Git 仓库。

无人值守也可使用官方环境变量 `COPERNICUSMARINE_SERVICE_USERNAME` 和 `COPERNICUSMARINE_SERVICE_PASSWORD`，或指定 `--credentials-file /安全路径/凭据文件`。本模块不读取其他项目的秘密，不在日志中记录密码或不受控的上游异常文本。

## 2. 先看计划，不实际下载

```bash
.venv/bin/python -B -m data_processing.acquisition.cmems_sync --mode all
```

会联网查询目录，但不下载NetCDF、不发布新的“成功”状态。返回共同时间范围、待处理任务数和前10个任务。数据根目录中可能创建用于并发保护的锁文件。

首次建议先复制配置为 `config/data-sync.local.json`，将 `bbox` 改为 `[122,123,27,28]`、`tile_size` 改为 `[1,1]`、`recent_days` 改为 `2`、`forecast_days` 改为 `0`，验证小区域。更换区域或目标深度会创建独立profile，不污染原有数据索引。

```bash
.venv/bin/python -B -m data_processing.acquisition.cmems_sync \
  --config config/data-sync.local.json --mode recent --limit 1 --execute
```

`--limit 1`只处理一个日期的一个空间块，而非完整全球一天。剩余任务标记为 `partial`。确认小范围无误后，使用默认全球配置：

```bash
.venv/bin/python -B -m data_processing.acquisition.cmems_sync --execute
```

首次全球初始化涉及上千个任务及大量网络请求，可能耗时较长，不承诺一次短任务完成；默认不自动触发下载。可用 `--limit 100` 分次执行，优先补缺，再刷新已有结果；不设limit会处理全部计划任务。任务失败返回非零状态，不会把旧文件覆盖成半成品。

## 3. 历史全量补齐与时间衔接

```bash
.venv/bin/python -B -m data_processing.acquisition.cmems_sync \
  --mode historical --start 1993-01-01 --end 1993-12-31 --limit 100 --execute
```

日期只是示例，超过共同覆盖的部分会被裁剪，使用目录查询结果确定终止月份。多次运行同一命令可继续补齐；不指定limit会尝试所有月份。长期后台补齐建议按年份分批运行，避免一次任务超过每日更新窗口。

历史月均覆盖结束后，如距离前端展示窗口仍有空档，可在近期日均产品的可用范围内单独补齐。按目录查询结果设置起止日期。例如：

```bash
.venv/bin/python -B -m data_processing.acquisition.cmems_sync \
  --mode recent --start 2026-09-01 --end 2026-10-10 --execute
```

本模块不会把月均复制成日均，也不会自动用预报填补没有数据的日期。这里的文件块是拉取存储单位，不改变算法的时间尺度规则。

## 4. 本地状态与文件

```text
data/cmems/
├── manifest.json             # 已发布分块索引、版本、校验值、来源、质量
├── status.json               # 最近一次实际执行的进度和结果
├── .sync.lock                # 防止手动任务与定时任务同时运行
└── <profile>/
    ├── staging/              # 仅下载任务使用的临时文件
    └── snapshots/
        ├── historical/YYYY-MM-01/<tile>/<revision>/
        └── recent/YYYY-MM-DD/<tile>/<revision>/
            ├── data.nc
            └── provenance.json
```

- 下载后检查变量、四维坐标、时间片，并执行原有单位／缺测／插值检查；记录每个变量有效率。全陆地块可以全部缺测，不伪造有效值。
- 完成一块后才原子更新manifest。中断／下载失败保留旧版本；损坏的本地文件通过SHA256检测并重拉。
- 成功发布替代版本后，仅清理同一日期同一块的旧版本，避免每日预报修订无限占盘；不会删除其他历史日期。需要完整预报档案时需另设计归档策略。
- 默认保留至少5GB磁盘余量，不足则停止。不会自动删除用户原始文件。
- 程序返回 `planned / running / partial / complete / error`。`complete`仅表示**本次请求窗口**完成，绝不等于1993年以来全球数据全部齐全。
- `available.common_end`是上游目录共同覆盖，不等于本地完整数据就绪日期；`remaining`、`failed`和manifest共同判断本地准备情况。
- `ready_periods`只列出本次窗口中全部空间块均成功／仍有效的月份或日期，不把仅下载一块的全球日期标成就绪；其中未来日期仍是预报。
- `download_workers`记录本次并发配置；`completed_tasks`包含本次窗口中复用的既有有效分块和本次新完成分块，而`downloaded`只统计本次进程新发布的分块。重启后不要把`downloaded`归零误认为已下载数据丢失。
- 此目录的状态文件和原始数据由下载服务管理。前端使用独立发布的分析缓存，见 [分析流水线说明](PIPELINE.md)。

## 5. 服务器每日更新

拉取模块独立部署在 `/opt/ocean-workbench/data-sync/releases/<版本>/`，其中包含 `data_processing/`、`config/`、`deploy/` 和专用 `.venv`。验证后将 `/opt/ocean-workbench/data-sync/current` 指向该版本，再安装定时任务。不切换网站的 `/opt/ocean-workbench/current`，避免影响现有前端。

以 `ubuntu` 登录：

```bash
cd /opt/ocean-workbench/data-sync/current
.venv/bin/python -m pip install -r data_processing/requirements-sync.txt
.venv/bin/copernicusmarine login
bash deploy/install-data-sync.sh
```

安装脚本会创建独立持久化目录 `/opt/ocean-workbench/data/cmems`，数据不放进版本目录，不暴露在Nginx网站根目录中。默认每天 **UTC 20:30（北京时间次日04:30）** 开始，随机延后0–15分钟；服务器关机错过任务时开机补执行。当天产品是否已经发布，以运行时查询到的上游目录为准。

任务以普通用户运行，最多5GB内存、约1个CPU核额度，避免挤占Web服务；超过20小时由systemd停止，下一次可继续补缺。定时任务内不自动重算全球Ocetrac。若首次补齐过慢，先手动初始化，再启用timer。

默认同时处理2个分块。提高并发前应检查内存峰值、上游限流和下载速度。服务停止或被超时终止时，已提交到manifest的分块保持有效，未提交的在途分块重启后重新下载。

如不使用登录文件，可由管理员用 `sudoedit /etc/ocean-workbench/cmems.env` 配置两个官方环境变量，并将文件设为root所有、权限600。不要把该文件放入项目仓库。

```bash
sudo systemctl list-timers ocean-data-sync.timer
sudo systemctl start --no-block ocean-data-sync.service
sudo journalctl -u ocean-data-sync.service -n 100 --no-pager
sudo systemctl status ocean-data-sync.service --no-pager
```

此服务为 `Type=oneshot`，下载期间显示 `activating (start)` 是正常状态，不代表卡在启动；结合 `MainPID`、日志和数据根目录的 `status.json` 判断进度。运行中不要再手动启动相同数据根目录的下载，模块有互斥锁；timer到点时若服务仍在运行，不会再创建第二个实例。

暂停定时更新：

```bash
sudo systemctl disable --now ocean-data-sync.timer
```

## 6. 验证与限制

```bash
.venv/bin/python -B -m unittest discover -s tests/data_processing -v
```

自动测试使用本地生成的微型 NetCDF 验证下载流程、预处理和写盘。验证真实下载时，先按第 2 节执行小区域下载，再检查 `manifest.json`、`status.json` 和输出文件。若认证失败，重新运行 `copernicusmarine login` 后再试。全球运行的进度以状态文件和服务日志为准；成功下载少量分块时，仍需检查计划窗口中是否有未完成任务。

官方参考：[Python接口](https://toolbox-docs.marine.copernicus.eu/en/stable/python-interface.html)、[无人值守工作流](https://help.marine.copernicus.eu/en/articles/8684964-using-the-copernicus-marine-toolbox-in-operational-workflows)、[元数据结构](https://toolbox-docs.marine.copernicus.eu/en/stable/response-types.html)。
