# 评测骨架

评测的可信度取决于两件事：**ground truth 是否经人工确认**，以及**匹配规则是否机器可判定**。
本目录两者都做了显式约束。

## 快速开始

```bash
node eval/run_eval.js                 # 自检 + 全部案例
node eval/selftest.js                 # 只跑匹配器自检
node eval/report.js cases/<case>      # 单案例，报告打到 stdout
node eval/run_eval.js --strict        # GT 未确认时以非零码退出（CI 用）
```

骨架阶段的预期行为：**零 finding、零 GT 也要能出完整报告**。
这样引擎每改一版都能立刻看到指标变化，而不是等做完才有数。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 正常 |
| 1 | 自检失败，或存在非法记录，或 `--strict` 下 GT 未确认 |
| 2 | 用法错误 / 找不到案例 |

## 目录

```
eval/
  taxonomy.js      隐患类别定义 —— 评测与引擎的单一事实来源
  matcher.js       匹配器：GT ↔ findings 一对一配对
  selftest.js      匹配器自检（23 条断言）
  report.js        Markdown / JSON 报告生成
  run_eval.js      总入口
  out/             报告产物（已 gitignore）
cases/
  <case>/
    ground_truth.json   人工标注
    topology.json       extract_topology.js 导出
    findings.json       被测引擎输出（可选，缺失视为零结论）
```

## 隐患类别（`taxonomy.js`）

| 类别 | 名称 | 需手册 |
| --- | --- | --- |
| `cross_domain_direct_connect` | 跨电压域直连 | 是 |
| `abs_max_rating_exceeded` | 超绝对最大额定值 | 是 |
| `power_sequence_conflict` | 电源时序冲突 | 是 |
| `cap_dc_bias_derating` | 电容直流偏置裕量不足 | 是 |
| `mos_soa_exceeded` | 开关管安全工作区越限 | 是 |
| `thermal_derating_insufficient` | 热降额不足 | 是 |
| `missing_termination` | 差分/高速总线缺端接 | 否 |
| `decoupling_insufficient` | 去耦不足 | 否 |

严重度：`critical`(4) / `high`(3) / `medium`(2) / `low`(1)，用于加权召回。

**增删类别只改 `taxonomy.js`。** 用未定义的类别不会被静默忽略，而是计入 `invalid`。

## 匹配规则

一条 finding 命中一条 GT，当且仅当：

1. **类别相同**；
2. **位置有交集** —— `components` / `nets` / `pins` 三类任一有共同元素。

三条设计约定：

- **一个 GT 最多被一个 finding 认领。** 重复命中同一 GT 的多余结论计入 `duplicate`，且**算作 FP** —— 防止靠堆砌结论刷召回。
- **定位粒度不同不算漏检。** 只能定位到器件、但 GT 标到引脚的结论仍算命中；粒度单独统计在报告里。
- **位号大小写、空格差异先归一化再比。**

配对用**最大二分图匹配**（Kuhn 增广路），不是贪心 —— 避免"结论顺序影响结果"。

## `status`：依据不足的处理

`status` 字段取值：

| 值 | 参与召回 | 说明 |
| --- | --- | --- |
| `confirmed`（默认） | 是 | 参与匹配，可成为 TP 或 FP |
| `insufficient_evidence` | **否** | 不算命中、也不算误报，单独统计 |

这是本项目的核心要求：**依据不足必须明说，不许猜。**
报告里会单独标出「依据不足但指对了位置」的条数 —— 那说明推理方向对、证据链不全，属于可改进项而非误报。

## 依据可核验性

一条 `confirmed` 结论算"可核验"，必须同时给出：

```json
"evidence": {
  "datasheet": "https://atta.szlcsc.com/.../xxx.pdf",
  "parameter": "VCC max",
  "value": "6V"
}
```

缺任何一项都意味着评审无法复核。`evidenceRate` 就是这条要求的达成率，
它与召回率同等重要 —— 猜对位置但给不出依据的结论，本项目不认可。

## ground_truth.json 格式

```jsonc
{
  "schema": "jlceda-ground-truth/1",
  "caseId": "case2-hazards",
  "role": "recall-benchmark",        // recall-benchmark | false-positive-baseline | regression
  "title": "…",
  "purpose": "…",
  "source": { "origin": "…", "file": "…", "note": "…" },
  "topology": "topology.json",
  "review": {
    "status": "pending_human_review", // pending_human_review | approved
    "reviewedBy": null,
    "reviewedAt": null,
    "warning": "…"
  },
  "hazards": [
    {
      "id": "H1",                            // 必填，报告里引用
      "category": "cross_domain_direct_connect",
      "severity": "critical",
      "components": ["U3"],                  // 三类定位至少给一类
      "pins": ["U3.5"],
      "nets": ["$1N22192"],
      "description": "3.3V 信号直入 1.8V 域引脚"
    }
  ],
  "expected": { "hazardCount": 5, "maxAcceptableFalsePositives": 0, "rationale": "…" },
  "openQuestions": [                        // 待确认疑点，不影响计分
    { "id": "Q1", "topic": "…", "detail": "…", "whyItMatters": "…", "resolution": null }
  ]
}
```

**`review.status` 不为 `approved` 时，报告顶部会打警告，数字只能用于回归对比，不能当正式结论。**
这是刻意的：未经人工确认的 GT 算出来的召回率没有意义。

## findings.json 格式

```jsonc
{
  "schema": "jlceda-findings/1",
  "model": "deepseek-v3",         // 多厂商横向评测用
  "version": "0.1.0",
  "generatedAt": "2026-12-17T10:00:00Z",
  "findings": [
    {
      "category": "cross_domain_direct_connect",
      "severity": "critical",
      "status": "confirmed",       // 或 insufficient_evidence
      "components": ["U3"],
      "pins": ["U3.5"],
      "nets": ["$1N22192"],
      "evidence": {
        "datasheet": "https://…/tl072.pdf",
        "parameter": "Input voltage range",
        "value": "VCC- +0.3V"
      },
      "rationale": "…",
      "suggestion": "…"
    }
  ]
}
```

## 报告指标

| 指标 | 定义 |
| --- | --- |
| 召回率 | TP / GT；GT 为 0 时**无定义** |
| 加权召回 | 按严重度加权，高危漏检代价更高 |
| 精确率 | TP / (TP+FP)；无结论时**无定义** |
| F1 | 精确率与召回率的调和平均 |
| 依据可核验率 | `confirmed` 结论中三项证据齐全的比例 |
| 依据不足条数 | `insufficient_evidence` 的条数，不参与召回 |
| 严重度不一致 | 命中但严重度判错，不影响 TP |
| 非法记录 | category / severity 未知或缺定位，不参与匹配 |

零 GT 时召回率显示「无定义」而非 0% —— 误报基线板上"召回 0%"是错的表述。

## 自检覆盖

`eval/selftest.js` 共 23 条断言，覆盖：匹配规则、计数与指标、依据不足处理、
依据可核验性、加权召回、非法输入、分类拆分。**自检失败时 `run_eval.js` 直接退出，不出报告** ——
评测器本身不可信时，评测结果也没有意义。

## 多厂商横向评测（待实现）

`findings.json` 已预留 `model` / `version` 字段。计划做法：同一 GT、同一引擎版本，
切换 `model` 各跑一次，汇总成召回率与误报数对比表。这是赛事的模型兼容性加分项。
