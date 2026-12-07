# 高温与低氧复合极端概率建模

比较独立假设、经验联合频率、Gaussian Copula 与 t-Copula 对高温低氧联合概率的估计。主实验使用已知分布的生成数据，海洋应用使用 CMEMS 的两日空间配对格点。

## 运行

在项目根目录执行，Python 3.11 及以上。首次运行前，按[三变量预处理示例](../docs/COMPOUND_DETECTION.md#三变量的近期数据)生成 `data/processed/compound_recent_input.nc`。

```bash
python -m venv .venv
source .venv/bin/activate
python -m pip install -r data_processing/experiments/copula-requirements.txt
python -m data_processing.experiments.run_copula_comparison
```

默认完成三种依赖结构、三档训练样本量、四种阈值的 30 次重复。每种结构另生成 100 000 个独立测试样本。实验结果保存到 `output/ocean_copula_experiment/`。

```bash
# 数值计算与参数恢复检验
python -m unittest tests.data_processing.test_copula_models -v

# 在已生成的结果表基础上生成 Word 与 Markdown 报告
python -m data_processing.experiments.build_copula_report

# 快速验证整个流程，结果存入单独目录
python -m data_processing.experiments.run_copula_comparison --repeats 2 --test-size 1000 --output /tmp/copula-smoke
```

## 数据与比较设置

主实验生成相同的正态边际：温度均值 25 °C、标准差 2 °C；溶解氧均值 210 mmol m⁻³、标准差 12 mmol m⁻³。将溶解氧取负，使高温与低氧统一为上尾事件。依赖结构分别为独立、相关参数 0.6 的 Gaussian Copula，以及相关参数 0.6、自由度 4 的 t-Copula。

主实验的边际分布已知，极端阈值对应其总体分位数。两种 Copula 从训练样本的秩估计依赖参数，经验方法计数训练样本的真实阈值越界，独立假设使用两个边际越阈概率的乘积。比较指标为相对已知联合概率的 RMSE、偏差、相对 RMSE、零估计比例，以及独立测试集的 Brier 分数。

同一次重复的 300、1 000 和 3 000 个训练样本互相嵌套。不同重复独立生成训练集。随机种子为 20261118；RMSE 区间通过对重复实验重采样 3 000 次计算。

CMEMS 输入为 `data/processed/compound_recent_input.nc`，包含 PHY_ANFC 温度与 BGC_ANFC 溶解氧。应用固定在 20 m 深度、27°–28°N 与 122°–123°E 的 0.25° 网格。用 2026-09-28 的 25 个格点拟合空间联合分布，在 2026-09-29 的 25 个格点计算等权空间共现比例。温度与溶解氧阈值由训练日的空间分位数确定。

## 结果文件

| 文件 | 内容 |
| --- | --- |
| `复合极端概率建模实验报告.docx` | 实验报告，含模型、设置、对比结果、五幅图与解释 |
| `实验报告.md` | 同一报告的文本与图表引用 |
| `comparison_summary.csv` | 各结构、样本量、阈值、方法的误差与区间 |
| `replicate_results.csv` | 每次重复的联合概率、真值和测试分数 |
| `known_probabilities.csv` | 已知联合概率、相对独立假设的倍数与测试频率 |
| `fitted_parameters.csv` | 相关参数、自由度与渐近尾部依赖系数 |
| `controlled_samples.npz` | 每种结构的完整训练及测试 U、V 样本 |
| `controlled_example.csv` | 每种结构首个重复的 1 000 个物理量配对样本 |
| `cmems_paired_cells.csv` | 带日期、深度、经纬度的温度与溶解氧样本 |
| `cmems_application.csv` | 海洋格点共现估计、物理阈值与次日共现比例 |
| `experiment_settings.json` | 数据生成、模型拟合与积分设置 |
| `figures/` | 五幅结果图 |

CSV 中的 `prediction`、`truth`、`rmse` 等概率数值采用 0 至 1 标度；报告中的概率采用百分数，RMSE 采用百分点。NPZ 键名包含结构、用途与重复编号，列顺序为高温 U、低氧 V。

## 模型

`copula_models.py` 实现秩伪观测、Gaussian 最大伪似然、t-Copula 相关参数与自由度的联合最大伪似然，以及条件分布的一维积分。t-Copula 使用两个自由度初值；概率积分直接计算联合上尾。检验覆盖独立概率恒等式、SciPy 密度与分布函数对照、尾部概率边界、温度与溶解氧方向、参数恢复和缺失值配对。
