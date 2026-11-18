"""Build the experiment report from computed result tables.

Use the document workspace's bundled Python runtime for this authoring step.
The numerical experiment is run separately by run_copula_comparison.py.
"""
from __future__ import annotations

import argparse
import csv
import json
from pathlib import Path
from statistics import median

from docx import Document
from docx.enum.table import WD_TABLE_ALIGNMENT, WD_CELL_VERTICAL_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor


ROOT = Path(__file__).resolve().parents[2]
MODEL_NAMES = {"Independence": "独立假设", "Empirical": "经验频率",
               "Gaussian": "Gaussian Copula", "StudentT": "t-Copula"}
SCENARIO_NAMES = {"independent": "独立结构", "gaussian": "Gaussian 依赖", "student": "t 型尾部依赖"}
MODELS = list(MODEL_NAMES)


def read_rows(path):
    with path.open(encoding="utf-8", newline="") as handle:
        return list(csv.DictReader(handle))


def percent(value, digits=3):
    return f"{100*float(value):.{digits}f}%"


def math_run(text):
    node = OxmlElement("m:r")
    run_pr = OxmlElement("m:rPr")
    plain = OxmlElement("m:sty")
    plain.set(qn("m:val"), "p")
    run_pr.append(plain)
    node.append(run_pr)
    t = OxmlElement("m:t")
    t.text = text
    t.set(qn("xml:space"), "preserve")
    node.append(t)
    return node


def script(base, lower=None, upper=None):
    tag = "m:sSubSup" if lower is not None and upper is not None else ("m:sSub" if lower is not None else "m:sSup")
    node = OxmlElement(tag)
    element = OxmlElement("m:e")
    element.append(math_run(base))
    node.append(element)
    for name, text in [("m:sub", lower), ("m:sup", upper)]:
        if text is not None:
            child = OxmlElement(name)
            child.append(math_run(text))
            node.append(child)
    return node


class Report:
    def __init__(self):
        self.doc = Document()
        self.md = []
        section = self.doc.sections[0]
        section.page_width, section.page_height = Inches(8.5), Inches(11)
        section.top_margin, section.bottom_margin = Inches(.62), Inches(.58)
        section.left_margin, section.right_margin = Inches(.78), Inches(.78)
        section.footer_distance = Inches(.23)
        for name in ["Normal", "Title", "Subtitle", "Heading 1", "Heading 2", "Caption"]:
            style = self.doc.styles[name]
            style.font.name = "Calibri"
            style._element.get_or_add_rPr().rFonts.set(qn("w:eastAsia"), "Noto Sans CJK SC")
            for key in ["asciiTheme","hAnsiTheme","eastAsiaTheme","cstheme"]:
                style._element.rPr.rFonts.attrib.pop(qn("w:"+key), None)
            style.font.color.rgb = RGBColor(0,0,0)
            for key in ["w:color"]:
                color = style._element.find("w:rPr/"+key, style._element.nsmap)
                if color is not None:
                    for attr in ["w:themeColor", "w:themeTint", "w:themeShade"]:
                        color.attrib.pop(qn(attr), None)
            style.paragraph_format.space_before = Pt(0)
            snap = OxmlElement("w:snapToGrid")
            snap.set(qn("w:val"),"0")
            style._element.get_or_add_pPr().append(snap)
        for border in self.doc.styles._element.xpath(".//w:pBdr"):
            border.getparent().remove(border)
        grid = section._sectPr.find(qn("w:docGrid"))
        if grid is not None:
            section._sectPr.remove(grid)
        normal = self.doc.styles["Normal"]
        normal.font.size = Pt(11)
        normal.paragraph_format.line_spacing = Pt(16)
        normal.paragraph_format.space_after = Pt(5)
        self.doc.styles["Title"].font.size = Pt(21)
        self.doc.styles["Title"].font.bold = True
        self.doc.styles["Title"].paragraph_format.space_after = Pt(4)
        self.doc.styles["Subtitle"].font.size = Pt(12)
        self.doc.styles["Subtitle"].font.italic = False
        self.doc.styles["Subtitle"].paragraph_format.line_spacing = Pt(17)
        self.doc.styles["Subtitle"].paragraph_format.space_after = Pt(8)
        for name, size in [("Heading 1",14), ("Heading 2",12)]:
            style = self.doc.styles[name]
            style.font.size = Pt(size)
            style.font.bold = True
            style.paragraph_format.line_spacing = Pt(19)
            style.paragraph_format.space_before = Pt(9)
            style.paragraph_format.space_after = Pt(6)
            style.paragraph_format.keep_with_next = True
        self.doc.styles["Caption"].font.size = Pt(9)
        self.doc.styles["Caption"].font.italic = False
        self.doc.styles["Caption"].font.bold = False
        self.doc.styles["Caption"].paragraph_format.line_spacing = Pt(12)
        self.doc.styles["Caption"].paragraph_format.space_before = Pt(2)
        self.doc.styles["Caption"].paragraph_format.space_after = Pt(7)
        footer = section.footer.paragraphs[0]
        footer.alignment = WD_ALIGN_PARAGRAPH.CENTER
        field = OxmlElement("w:fldSimple")
        field.set(qn("w:instr"), "PAGE")
        footer._p.append(field)
        self.doc.core_properties.title = "高温与低氧复合极端概率建模实验报告"
        self.doc.core_properties.subject = "Gaussian Copula 与 t-Copula 的联合概率估计比较"
        self.doc.core_properties.author = ""
        self.doc.core_properties.last_modified_by = ""
        self.doc.core_properties.comments = ""

    def title(self, title, subtitle):
        self.doc.add_paragraph(title, "Title")
        self.doc.add_paragraph(subtitle, "Subtitle")
        self.md.extend(["# "+title, subtitle, ""])

    def heading(self, text, level=1):
        self.doc.add_paragraph(text, "Heading "+str(level))
        self.md.extend(["#"*(level+1)+" "+text, ""])

    def paragraph(self, text, bold_prefix=None):
        p = self.doc.add_paragraph()
        if bold_prefix and text.startswith(bold_prefix):
            p.add_run(bold_prefix).bold = True
            p.add_run(text[len(bold_prefix):])
        else:
            p.add_run(text)
        self.md.extend([text, ""])
        return p

    def equation(self, elements, latex):
        p = self.doc.add_paragraph()
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p.paragraph_format.space_after = Pt(7)
        p.paragraph_format.space_before = Pt(2)
        math = OxmlElement("m:oMath")
        for element in elements:
            math.append(math_run(element) if isinstance(element,str) else element)
        p._p.append(math)
        self.md.extend(["$$", latex, "$$", ""])

    def table(self, headers, rows, widths):
        table = self.doc.add_table(rows=1, cols=len(headers))
        table.alignment = WD_TABLE_ALIGNMENT.CENTER
        table.autofit = False
        for col, width in zip(table.columns, widths):
            col.width = Inches(width)
        for row_index, values in enumerate([headers]+rows):
            cells = table.rows[0].cells if row_index == 0 else table.add_row().cells
            for j, (cell, value) in enumerate(zip(cells, values)):
                cell.width = Inches(widths[j])
                cell.vertical_alignment = WD_CELL_VERTICAL_ALIGNMENT.CENTER
                tc_pr = cell._tc.get_or_add_tcPr()
                margins = OxmlElement("w:tcMar")
                for side, twips in [("top",55),("bottom",55),("left",85),("right",85)]:
                    edge = OxmlElement("w:"+side)
                    edge.set(qn("w:w"),str(twips))
                    edge.set(qn("w:type"),"dxa")
                    margins.append(edge)
                tc_pr.append(margins)
                borders = OxmlElement("w:tcBorders")
                for side in ["top","bottom","left","right"]:
                    edge = OxmlElement("w:"+side)
                    for key, val in [("val","single"),("sz","4"),("color","D9D9D9")]:
                        edge.set(qn("w:"+key),val)
                    borders.append(edge)
                tc_pr.append(borders)
                if row_index == 0:
                    shading = OxmlElement("w:shd")
                    shading.set(qn("w:fill"),"E8EDF3")
                    tc_pr.append(shading)
                p = cell.paragraphs[0]
                p.alignment = WD_ALIGN_PARAGRAPH.LEFT if j == 0 else WD_ALIGN_PARAGRAPH.CENTER
                p.paragraph_format.space_after = Pt(0)
                p.paragraph_format.line_spacing = Pt(12.8)
                run = p.add_run(str(value))
                run.font.size = Pt(9.5)
                run.bold = row_index == 0
            tr_pr = table.rows[row_index]._tr.get_or_add_trPr()
            no_split = OxmlElement("w:cantSplit")
            tr_pr.append(no_split)
            if row_index == 0:
                tr_pr.append(OxmlElement("w:tblHeader"))
        gap = self.doc.add_paragraph()
        gap.paragraph_format.line_spacing = Pt(2)
        gap.paragraph_format.space_after = Pt(3)
        gap.add_run().font.size = Pt(1)
        self.md.append("| "+" | ".join(headers)+" |")
        self.md.append("| "+" | ".join(["---"]*len(headers))+" |")
        self.md.extend("| "+" | ".join(str(v) for v in row)+" |" for row in rows)
        self.md.append("")

    def figure(self, path, caption):
        p = self.doc.add_paragraph()
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        p.paragraph_format.line_spacing = 1.0
        p.paragraph_format.keep_with_next = True
        p.paragraph_format.space_after = Pt(0)
        p.add_run().add_picture(str(path), width=Inches(6.82))
        p = self.doc.add_paragraph(caption, "Caption")
        p.alignment = WD_ALIGN_PARAGRAPH.CENTER
        self.md.extend([f"![{caption}](figures/{path.name})", ""])

    def new_page(self):
        self.doc.add_page_break()

    def save(self, out):
        self.doc.save(out/"复合极端概率建模实验报告.docx")
        (out/"实验报告.md").write_text("\n".join(self.md),encoding="utf-8")


def build(out: Path):
    settings = json.loads((out/"experiment_settings.json").read_text())
    summary = read_rows(out/"comparison_summary.csv")
    truth = read_rows(out/"known_probabilities.csv")
    params = read_rows(out/"fitted_parameters.csv")
    application = read_rows(out/"cmems_application.csv")

    def metric(scenario, model, n=1000, q=.99):
        return next(row for row in summary if row["scenario"] == scenario and row["model"] == model
                    and int(row["n_train"]) == n and abs(float(row["q"])-q)<1e-9)

    def truth_at(scenario,q):
        return float(next(row["joint_probability"] for row in truth if row["scenario"] == scenario and abs(float(row["q"])-q)<1e-9))

    def app(model,q):
        return next(row for row in application if row["model"] == model and abs(float(row["q"])-q)<1e-9)

    g = metric("student","Gaussian")
    t = metric("student","StudentT")
    e = metric("student","Empirical")
    gain_g = 100*(1-float(t["rmse"])/float(g["rmse"]))
    gain_e = 100*(1-float(t["rmse"])/float(e["rmse"]))
    reps = int(t["repetitions"])
    fitted = [row for row in params if row["scenario"] == "student" and row["model"] == "StudentT" and int(row["n_train"]) == 1000]
    median_rho = median(float(row["rho"]) for row in fitted)
    median_df = median(float(row["df"]) for row in fitted)
    report = Report()
    report.title("高温与低氧复合极端概率建模", "Gaussian Copula 与 t-Copula 对比实验")
    report.heading("1 研究背景与实验目的")
    report.paragraph("海洋高温与低氧同时发生时，生物要同时承受热胁迫和缺氧压力，因此需要估计这两种极端条件共同出现的概率 [3]。"
                     "项目原先分别为温度和溶解氧设定阈值，用两者同时越阈的样本比例估计共现概率，再用 LMF 衡量该比例是独立情况下的多少倍。")
    report.paragraph("阈值越严格，能数到的共现样本就越少，直接计数得到的概率也更容易随样本波动。"
                     "如果直接把高温和低氧各自的发生概率相乘，又会漏掉两者之间的依赖，因此实验引入 Copula 来估计这种依赖。")
    report.paragraph("本实验选用 Gaussian Copula 和 t-Copula，两者都用所有配对样本推算共现概率。Gaussian Copula 用相关参数描述依赖，"
                     "t-Copula 还能刻画两者在最极端情况下仍倾向于同时出现的现象，即尾部依赖。实验以经验频率和独立假设为基线，"
                     "比较不同依赖结构、样本量和阈值下四种方法的估计误差。")

    report.heading("2 实验问题与数据设计")
    report.paragraph("高温对应温度超过上分位阈值，低氧对应溶解氧低于下分位阈值。为用同一个分位阈值 q 表达这两个条件，"
                     "先将溶解氧取负，再把两个变量转换到分位数尺度，记作 U＝Fₜ(T)、V＝F₋ₒ(−O)。此时两者都超过 q 就是共现。")
    report.equation([script("p", "q"), " = P(U > q, V > q) = 1 − 2q + C(q, q)"],
                    r"p_q=P(U>q,V>q)=1-2q+C(q,q)")
    report.paragraph("为了单独观察依赖结构如何影响共现概率，主实验让两个变量各自的分布保持一致，只改变它们的依赖关系。"
                     "温度服从均值 25 °C、标准差 2 °C 的正态分布，溶解氧服从均值 210 mmol m⁻³、"
                     "标准差 12 mmol m⁻³ 的正态分布。各次观测独立抽取。")
    report.table(["实验设置","取值"], [
        ["依赖结构", "独立；Gaussian ρ＝0.6；t 型 ρ＝0.6、ν＝4"],
        ["训练样本数", "300、1 000、3 000"],
        ["边际分位阈值 q", "0.90、0.95、0.975、0.99"],
        ["重复与测试样本", f"{reps} 次训练重复；每种结构 {settings['held_out_size_per_scenario']:,} 个独立测试样本"],
        ["随机种子", str(settings['seed'])],
    ], [1.48,5.35])
    report.figure(out/"figures/01_dependence_samples.png",
                  "图 1  三种依赖结构各显示 1 000 个样本，红点为 q＝0.95 的高温低氧共现。")

    report.new_page()
    report.heading("3 模型与概率评估")
    report.paragraph("独立假设将两个边际越阈概率相乘。在主实验的已知边际下，联合概率为 (1−q)²。"
                     "经验联合频率使用训练样本中同时越阈的样本数除以训练样本总数。", "独立假设")
    report.paragraph("Gaussian Copula 用二维正态分布连接两个边际，由相关参数 ρ 描述依赖。Φ 为标准正态分布函数，"
                     "Φρ 为相关参数为 ρ 的二维标准正态分布函数。", "Gaussian Copula")
    report.equation([script("C","G"), "(u, v) = ", script("Φ","ρ"), "(", script("Φ",upper="−1"),
                     "(u), ",script("Φ",upper="−1"),"(v))"],
                    r"C_G(u,v)=\Phi_\rho\bigl(\Phi^{-1}(u),\Phi^{-1}(v)\bigr)")
    report.paragraph("t-Copula 用二维 t 分布连接边际，同时估计相关参数 ρ 和自由度 ν。两个变量共享同一随机尺度，"
                     "所以更容易一起取到极端值；自由度越大，这种尾部聚集越弱，模型也越接近 Gaussian Copula [1]。", "t-Copula")
    report.equation([script("C","t"),"(u, v) = ",script("t","ν, ρ"),"(",script("t","ν","−1"),
                     "(u), ",script("t","ν","−1"),"(v))"],
                    r"C_t(u,v)=t_{\nu,\rho}\bigl(t_\nu^{-1}(u),t_\nu^{-1}(v)\bigr)")
    report.paragraph("两种 Copula 均以训练样本的秩构造伪观测值 (rank−0.5)/n，再最大化 Copula 对数似然。"
                     "Gaussian 估计 ρ；t-Copula 联合估计 ρ、ν，自由度范围为 2.01 至 200，使用 ν＝4 和 30 两个初值，"
                     "保留似然较大的收敛解。测试样本独立于训练样本。")
    report.paragraph("模拟数据的依赖结构已知，因此可对条件分布做一维积分，得到用于比较的真实概率（绝对误差容限 10⁻¹¹）。"
                     f"用 {reps} 次估计值相对真值的均方根误差（RMSE）衡量精度；为比较不同阈值下的误差，再将 RMSE 除以真值。"
                     "图中的 95% RMSE 区间由 3 000 次重采样得到。独立测试集另用 Brier 分数衡量预测概率与实际共现结果的差异。"
                     "联合密度与概率积分采用 SciPy 多元 t 分布的密度及分布函数校验 [2]。")
    report.paragraph("每次重复先生成 3 000 个训练样本，再分别取前 300、1 000 和 3 000 个样本拟合，"
                     "使同次重复的样本量比较使用嵌套训练集。四种方法共享相同阈值与测试集。")
    report.table(["q","独立结构","Gaussian 依赖","t 型尾部依赖"], [
        [f"{q:g}",percent(truth_at("independent",q),4),percent(truth_at("gaussian",q),4),percent(truth_at("student",q),4)]
        for q in [.9,.95,.975,.99]
    ], [.62,1.83,2.13,2.25])
    report.paragraph("表 1 给出不同阈值的真实联合概率。q 从 0.90 提高到 0.99 时，t 型共现概率相对独立假设的倍数"
                     f"从 {truth_at('student',.9)/.01:.2f} 增至 {truth_at('student',.99)/.0001:.2f}，"
                     "说明单个变量各自罕见时，依赖结构对共同发生概率的影响更大。")

    report.new_page()
    report.heading("4 联合概率估计结果")
    report.paragraph("先看阈值最严格的情况：当 q＝0.99、训练样本数为 1 000 时，图 2 显示四种方法的平均估计值及其标准差，"
                     "表 2 比较各方法的 RMSE。")
    report.figure(out/"figures/02_joint_probability.png",
                  "图 2  q＝0.99 的联合概率估计。柱高为重复均值，误差线为标准差，虚线为真值。")
    report.table(["依赖结构","独立假设","经验频率","Gaussian","t-Copula"], [
        [SCENARIO_NAMES[s]]+[f"{100*float(metric(s,m)['rmse']):.4f}" for m in MODELS]
        for s in SCENARIO_NAMES
    ], [1.75,1.18,1.18,1.34,1.38])
    report.paragraph("表 2  联合概率 RMSE，单位为百分点。")
    ind_gaussian = metric("independent","Gaussian")
    ind_student = metric("independent","StudentT")
    report.paragraph("两个变量独立且边际概率已知时，两者相乘就能得到真实联合概率 0.0100%。"
                     f"两种 Copula 仍需从样本估计相关参数，RMSE 分别为 {100*float(ind_gaussian['rmse']):.4f} 和 "
                     f"{100*float(ind_student['rmse']):.4f} 个百分点。样本量降到 300 时，"
                     f"有 {100*float(metric('independent','Empirical',300)['zero_fraction']):.1f}% 的重复一次共现也没观测到，经验频率因而为零。")
    gaussian_g = metric("gaussian","Gaussian")
    gaussian_e = metric("gaussian","Empirical")
    report.paragraph(f"Gaussian 场景的真实概率为 {percent(truth_at('gaussian',.99),4)}。"
                     "Gaussian Copula 的依赖结构与模拟数据一致，可以用全部配对样本推算尾部共现概率，"
                     f"因此 RMSE 为 {100*float(gaussian_g['rmse']):.4f} 个百分点，低于直接统计越阈样本的经验频率"
                     f"（{100*float(gaussian_e['rmse']):.4f} 个百分点）。")
    report.paragraph(f"数据呈 t 型尾部依赖时，Gaussian Copula 的平均估计只有 {percent(g['prediction_mean'],4)}，"
                     f"低于真值 {percent(truth_at('student',.99),4)}。t-Copula 能描述尾部聚集，"
                     f"拟合所得 ρ 和 ν 的中位数分别为 {median_rho:.3f} 和 {median_df:.2f}，接近模拟设定。"
                     f"它的平均估计达到 {percent(t['prediction_mean'],4)}，RMSE 比 Gaussian Copula 低 {gain_g:.1f}%，"
                     f"比经验频率低 {gain_e:.1f}%。")
    report.paragraph(f"在该场景的独立测试集上，Gaussian Copula 与 t-Copula 的平均 Brier 分数分别为 "
                     f"{float(g['brier_mean']):.6f} 和 {float(t['brier_mean']):.6f}。"
                     "罕见事件的 Brier 分数主要由事件发生率决定，概率估计差异在联合概率 RMSE 中更清楚。")

    report.new_page()
    report.heading("5 样本量与极端阈值的影响")
    report.figure(out/"figures/03_sample_size_rmse.png",
                  "图 3  q＝0.99 时的样本量敏感性。阴影为 RMSE 的 95% 重采样区间。")
    e_small = metric("student","Empirical",300)
    e_large = metric("student","Empirical",3000)
    g_small = metric("student","Gaussian",300)
    g_large = metric("student","Gaussian",3000)
    report.paragraph(f"t 型场景中，训练样本从 300 增至 3 000 时，经验频率的 RMSE 从 "
                     f"{100*float(e_small['rmse']):.4f} 降至 {100*float(e_large['rmse']):.4f} 个百分点。"
                     f"Gaussian Copula 的 RMSE 从 {100*float(g_small['rmse']):.4f} 变为 "
                     f"{100*float(g_large['rmse']):.4f} 个百分点；增加样本主要减少参数波动，"
                     "模型对 t 型尾部共现的低估仍然存在。")
    report.figure(out/"figures/04_tail_comparison.png",
                  "图 4  左图为真实条件共现概率，右图为 t 型场景 n＝1 000 的相对 RMSE。")
    report.paragraph("图 4 左侧给出高温已越阈时低氧也越阈的条件概率，由联合概率除以高温越阈的概率得到。"
                     "当 q 趋近 1，ρ＝0.6、ν＝4 的 t-Copula 给出的条件概率趋近 0.3144；"
                     "非完全相关的 Gaussian Copula 则趋近于零 [1]。这解释了图中阈值越高，两种结构的条件概率差距越大的现象。")
    report.paragraph(f"在 t 型场景中，q＝0.99 时 Gaussian Copula 的相对 RMSE 为 "
                     f"{100*float(g['rmse'])/float(g['truth']):.1f}%，t-Copula 为 "
                     f"{100*float(t['rmse'])/float(t['truth']):.1f}%。"
                     "模型选择应同时比较常规阈值与罕见阈值下的概率误差。")

    report.new_page()
    report.heading("6 CMEMS 海洋格点应用")
    a80, a90 = app("Empirical",.8), app("Empirical",.9)
    report.paragraph("海洋应用使用 CMEMS PHY_ANFC 温度与 BGC_ANFC 溶解氧的配对样本，"
                     "区域为 27°–28°N、122°–123°E，网格间距为 0.25°，固定深度为 20 m。"
                     "2026 年 9 月 28 日的 25 个格点用于拟合空间联合分布，9 月 29 日同域格点用于计算次日空间共现比例。"
                     "低氧定义为溶解氧低于空间下分位数。")
    report.paragraph(f"q＝0.80 时，训练日温度阈值为 {float(a80['temperature_threshold_c']):.3f} °C，"
                     f"溶解氧阈值为 {float(a80['oxygen_threshold_mmol_m3']):.3f} mmol m⁻³。"
                     f"次日共有 {a80['test_joint_count']} 个格点同时越阈，占 {percent(a80['test_joint_fraction'],1)}。")
    report.figure(out/"figures/05_cmems_application.png",
                  "图 5  20 m 格点的温度与溶解氧配对分布，以及 q＝0.80 时的空间共现估计。")
    report.table(["方法或观测","q＝0.80","q＝0.90"],
                 [[MODEL_NAMES[m],percent(app(m,.8)["prediction"],2),percent(app(m,.9)["prediction"],2)] for m in MODELS]
                 +[["次日格点共现比例",percent(a80["test_joint_fraction"],2),percent(a90["test_joint_fraction"],2)]],
                 [2.83,2,2])
    realg = app("Gaussian",.8)
    report.paragraph(f"训练日温度较高的格点往往溶解氧较低，温度与负溶解氧拟合出的 Gaussian 相关参数为 {float(realg['rho']):.3f}。"
                     f"因此在 q＝0.80 时，两种 Copula 给出的空间共现比例都超过独立假设的 {percent(app('Independence',.8)['prediction'],2)}。"
                     "拿次日同域格点作比较时，两个阈值下的经验频率都更接近实际共现比例。")
    report.heading("7 结论")
    report.paragraph("在模拟的 t 型场景中，增加样本能降低经验频率的误差，却没有消除 Gaussian Copula 对共现概率的低估。"
                     "因此，是否引入 t-Copula 应看它能否改善目标阈值下的共现概率估计：它在模拟的 t 型场景中误差最小，"
                     "本次 CMEMS 格点对比中则是经验频率更接近次日共现比例。")
    report.heading("参考文献")
    for text in [
        "[1] Demarta S, McNeil A J. The t Copula and Related Copulas. International Statistical Review, 2005, 73(1): 111–129. doi:10.1111/j.1751-5823.2005.tb00254.x.",
        "[2] SciPy. scipy.stats.multivariate_t. https://docs.scipy.org/doc/scipy/reference/generated/scipy.stats.multivariate_t.html",
        "[3] Gruber N, Boyd P W, Frölicher T L, Vogt M. Biogeochemical extremes and compound events in the ocean. Nature, 2021, 600: 395–407.",
    ]:
        p = report.paragraph(text)
        p.paragraph_format.line_spacing = 1.05
        p.paragraph_format.space_after = Pt(4)
        for run in p.runs:
            run.font.size = Pt(8.8)
    report.save(out)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output",type=Path,default=ROOT/"output/ocean_copula_experiment")
    args = parser.parse_args()
    build(args.output)


if __name__ == "__main__":
    main()
