# jlceda-safety-review-agent

基于嘉立创EDA CLI 的跨手册电气安全裕量审查 Agent。

> 参赛话题：`#嘉立创EDA AI生态热身赛` `#嘉立创EDA CLI API AI硬件开发工具生态热身赛`

## 这是什么

面向首板投板前的电气安全审查环节。现有 ERC 只能检查语法与连接性错误，查不出需要跨器件知识才能发现的隐患；本项目把工程的实际连接关系与器件手册中的额定值、降额曲线、安全工作区数据做联合推理，输出可逐条核验的审查报告。

**当前状态：进行中。** 已实现拓扑提取、评测骨架与第一类隐患（跨电压域直连）的完整闭环；
其余隐患类别、手册参数自动抽取、多模型横向评测尚未实现。详见「现有限制」与 `docs/devlog.md`。

## 核心设计：证据等级

本项目与通用大模型问答的根本差异是**结论必须绑定到可核验的证据**。证据分四级：

| 等级 | 含义 | 能否支撑 confirmed |
| --- | --- | --- |
| `verified` | 来自工程文件本身（网络名、引脚名、器件属性） | 是 |
| `extracted` | 来自器件手册，必须带页码/表格名 | 是 |
| `inferred` | 引擎推断（从型号猜功能、拿常见值补数字） | **否** |
| `unknown` | 取不到，是证据缺口而非证据 | **否** |

**只有 verified / extracted 能支撑 confirmed 结论。** 证据不足时输出 `insufficient_evidence`，
不猜、不用推测填补。这是评审逐条核验时最容易被验证的一点。

另外，`abs_max`（绝对最大额定值）与 `recommended`（推荐工作条件）严格区分、不得互相顶替 ——
混淆这两者会直接导致漏报或误报。实测已确认器件库属性里的 `Supply Voltage` 是推荐工作条件。

## 目标用户与场景

硬件工程师在原理图定稿、打样投板之前做最后一道安全审查，替代目前靠人工翻器件手册逐项核对的做法。

## 计划能力

1. **工程拓扑提取**：读取器件清单、引脚定义与网络连接，构建电源树与信号电压域图。
2. **手册参数抽取**：从器件 PDF 手册抽取绝对最大额定值、推荐工作条件、电容 DC-Bias 降额曲线、MOS 安全工作区边界与热阻参数。
3. **跨手册联合推理**：判定跨电压域直连、电源树时序冲突、电容直流偏置裕量不足、MOS 安全工作区越限、热降额不足、差分总线缺端接等隐患；每条结论给出涉事器件与网络、依据的手册条款与参数值、风险等级及修改建议。
4. **修复补丁与 Dry-Run 复核**：生成补丁后先输出 diff 预览，确认后写回工程并重跑 ERC；写回前后用 git 做快照，可回滚。
5. **多模型横向评测**：同一作品版本、同一组基准，切换模型厂商运行，输出召回率与误报数对比表。

## 环境要求

| 项目 | 要求 |
| --- | --- |
| 嘉立创EDA 专业版桌面客户端 | v4.1.70+（推荐 v4.1.118+）；浏览器版不支持 CLI |
| 实测验证版本 | JLCEDA Pro 4.1.128.eafc08c8 |
| 脚本运行环境 | Bash（Git Bash / WSL）或 Windows PowerShell |

## 安装步骤

审查与评测**纯离线运行，只需 Node.js**（实测 v22），不依赖嘉立创EDA 客户端：

```bash
git clone https://github.com/bingtianyi/jlceda-safety-review-agent.git
cd jlceda-safety-review-agent
# 无需 npm install —— 引擎与评测器只用 Node 内置模块
```

只有**重新导出拓扑**时才需要嘉立创EDA 专业版（见下文「从 EDA 导出拓扑」）。

## 运行命令

```bash
# 1. 匹配器自检（23 条断言，不过则不出报告）
node eval/selftest.js

# 2. 引擎负向测试（15 条断言，验证分数会随规则破坏而下降）
node eval/negtest.js

# 3. 审查一个案例
node src/engine/review.js cases/case2-synthetic-cross-domain --out tmp/findings.json

# 4. 评测（findings + ground truth → 召回率/误报报告）
node eval/report.js cases/case2-synthetic-cross-domain --findings tmp/findings.json --out tmp/report

# 5. 一键跑全部案例
node eval/run_eval.js
```

### 从 EDA 导出拓扑

需要嘉立创EDA 专业版已启动且 CLI 可桥接（`lceda-pro doctor` 显示 `connected: true`）：

```bash
EXE="/path/to/lceda-pro/lceda-pro.exe"
"$EXE" open --path <工程.eprj2>          # 返回 session id
"$EXE" invoke --session <id> \
  --code-file scripts/extract_topology.js \
  --args '{"outPath":"<绝对路径>/topology.json"}'
```

**前置条件**：必须先激活图页（`openDocument` → `waitForDocumentReady` → `waitForAllDocsConsistent`），
否则 `getNetlistFile` 会**静默返回 undefined**。`extract_topology.js` 已内置该流程。

## 测试案例

| 案例 | 来源 | 用途 | 实测结果 |
| --- | --- | --- | --- |
| case1 | 官方示例工程_快速入门（波形变换电路） | 误报基线 | 0 结论 / 0 误报；16 个网络中无跨器件信号连接 |
| case2 | **合成拓扑**（`scripts/make_synthetic_case.js` 生成） | 召回基准 | 召回 100%、精确 100%、依据可核验 100% |

**case2 是合成案例，不是真实工程**，器件型号 `SYN-*` 为虚构。它存在的唯一目的是验证规则逻辑 ——
因为 case1 实测不存在跨电压域连接，只能测误报、测不了召回。
真实隐患板需自行绘制，尚未完成（见「现有限制」）。

### 负向测试为什么必要

case2 的 ground truth 与引擎规则由同一人构造，100% 召回存在「自己考自己」的风险。
`eval/negtest.js` 故意破坏规则的五个关键环节，验证评测分数确实下降：

| 破坏方式 | 期望 | 实测 |
| --- | --- | --- |
| 删除手册参数 | 不得输出 confirmed，应报依据不足 | 通过 |
| 把输入上限放宽到 5.5V | 不再报隐患 | 通过 |
| 把 `3V3` 轨改名为 `VCC` | 电压未知，不得输出 confirmed | 通过 |
| 清空引脚名 | 方向未知，不得输出 confirmed | 通过 |
| 让两器件同域 | 不应报跨域隐患 | 通过 |

15 条断言全过，说明评测链路在真正判定，而不是「引擎输出什么都说对」。

## 目录结构

```
src/engine/   审查引擎
  evidence.js         证据等级模型
  rails.js            电源轨与电压域推断
  knowledge.js        器件知识库（区分 abs_max / recommended）
  rules/              隐患规则（当前 1 类）
  review.js           主流程与 CLI
src/topology/ 离线拓扑分析
eval/         评测器：匹配器 / 报告 / 自检 / 负向测试
cases/        测试案例（topology.json + ground_truth.json + datasheets.json）
datasheets/   手册参数格式说明
scripts/      EDA 交互脚本（探测 / 导出 / 拓扑提取 / 合成案例生成）
docs/         API 地图、目标验收表、开发记录
```

## 现有限制

如实列出未完成项：

- **只实现了 1 类隐患**（跨电压域直连）。taxonomy 里其余 7 类（超绝对最大额定值、电源时序冲突、
  电容 DC-Bias、SOA、热降额、缺端接、去耦不足）尚未实现。
- **手册参数自动抽取未实现。** 当前 `datasheets.json` 需人工填写；case2 的手册参数是构造值。
  从 `atta.szlcsc.com` 的 PDF 自动抽取是「跨手册」能力的关键缺口。
- **未接入大模型。** 当前引擎是确定性规则，尚未做多厂商横向评测。
- **case2 是合成拓扑**，真实隐患板需自行绘制（不使用任何非公开资料）。
- **修复补丁与 Dry-Run 写回未实现**，当前引擎只读、不写回工程。
- `ONLINE` 模式下工程不落盘为 `.eprj3`，测试工程以导出的 `topology.json` 形式入库。

## 已知的环境坑（实测）

- `invoke` 返回的 `ok:true` 只表示代码已执行，业务结果必须在源码内自行校验并在不成立时抛出。
- Windows 命令行长度上限约 32 KB，超长 `--code` 会在进程启动阶段失败且不返回 JSON，大脚本须改用 `--code-file`。
- `invoke --timeout` 默认 60 000 ms，超时后代码不会被中断，迟到结果会被丢弃。
- `.eprj3` 与编辑器双向同步：编辑器保存立即落盘，直接改磁盘文件编辑器会自动重载。
- PowerShell 无法直接捕获该程序的 stdout，需使用管道或 `Start-Process -RedirectStandardOutput`。

## 许可证

本项目以 [Apache License 2.0](LICENSE) 开源，Copyright 2026 bingtianyi。
