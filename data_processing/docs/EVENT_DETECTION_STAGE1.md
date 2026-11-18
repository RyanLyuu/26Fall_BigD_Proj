# 阶段一：单要素事件识别原型

实现入口：`data_processing/detection/event_detection.py`。

单要素入口现已复用 Ocetrac 管线；月／日交接和完整运行示例见 [Ocetrac 演化模块](OCETRAC_EVOLUTION.md)。

该模块对应产品计划第一阶段的“单要素事件识别”。它的输入是已经完成坐标和单位整理的 NetCDF，输出事件掩膜、阈值和事件对象。

## 支持的事件

| 变量 | 方向 | 默认季节阈值 | 事件名称 |
|---|---|---|---|
| `thetao` | 高于阈值 | P90 | 高温事件 |
| `o2` | 低于阈值 | P10 | 低氧事件 |
| `ph` | 低于阈值 | P10 | 高酸度事件 |

也可以使用绝对阈值，例如：

```bash
--threshold-mode absolute --threshold o2=200 --threshold ph=7.95
```

## 频率保护

识别器会根据时间坐标检查日均或月均频率：

- 日频请求要求相邻时间步约为 1 天；
- 月频请求要求相邻时间步约为 27–32 天；
- 频率不匹配的变量会被跳过，并在 `quality.json` 中记录原因；
- 月均历史 pH 不会被复制成日均 pH。

这保证了历史多年 BGC 的月均 pH 只参与月尺度酸化分析，近期 BGC 分析预报的日均 pH 才参与日尺度分析。

## 连续条件

默认逐时间片识别后交给 Ocetrac，不强加五天持续条件。`--min-duration` 默认 1，显式设为大于 1 才启用旧的固定格点连续筛选；`--gap-tolerance` 默认不合并缺口。

## 输出

- `masks.nc`：`*_event_mask` 和 `*_threshold`；
- `events.json`：事件 ID、变量、类型、起止时间、持续时间、面积、体积、深度范围、质心、峰值超阈强度和累计超阈强度；
- `events.geojson`：实际受影响格点的空间足迹并集，保留孔洞；
- `quality.json`：阈值配置、频率检查、有效率、事件数量和跳过原因。

## 当前边界

该单要素入口保持兼容。新增的 `compound_detection.py` 已在共同时间单位、共同网格和共同深度范围上实现：

- 双要素和三要素空间重叠；
- 同时型和持续叠加型复合事件；
- LMF、置信区间和置换检验；

三维逐片追踪与显式分裂合并边已通过 Ocetrac 适配层实现。滞后型、级联型及全球分布式执行仍是后续工作。复合结果的 `source_event_ids` 指向贡献的单要素事件，谱系见 `lineage.json`。使用说明见 [COMPOUND_DETECTION.md](COMPOUND_DETECTION.md)。
