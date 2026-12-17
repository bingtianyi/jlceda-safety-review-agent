# 开发记录

按周记录，补充 commit 历史无法表达的背景与结论。

## 2026-12-17（立项）

### 立项

- 报名赛道：AI Agent 赛道
- 选题：跨手册电气安全裕量审查 Agent（只读分析 + 可选补丁写回 + ERC 复核）
- 仓库：公开仓库，从立项当日起保留连续 commit

### 环境实测结论

客户端路径 `E:/嘉立创eda专业版/lceda-pro/lceda-pro.exe`，版本 `JLCEDA Pro 4.1.128.eafc08c8`，满足官方 v4.1.70+ 要求与 v4.1.118+ 推荐。

实测得到的命令清单：

```
activate / open / stop / doctor
session list | close | abort
mode switch | query
invoke / functions
doc api | external | format
format validate
全局：--search <关键词>、--mcp stdio|http
```

关键发现：

1. **没有独立的 export 命令。** 导出必须通过 `invoke` 调用扩展 API：`SCH_ManufactureData.getNetlistFile` / `getBomFile` / `getSimulationNetlistFile` / `getExportDocumentFile`；网表读写为 `SCH_Netlist.getNetlist` / `setNetlist`。
2. **拓扑数据有现成通道。** `doc api --search netlist` 可查到 `ISCH_SourceNetlistNet`、`ISCH_SourceNetlistNetPin`、`ISCH_SourceNetlistGetNetlistInRegionOptions`，可直接获得「网络 → 连接引脚」结构。
3. **官方自带网表对比。** `SYS_Tool.netlistComparison`，可用于改版后的等价性核验。
4. **`.eprj3` 是解包文本格式。** V3 日志文档，每行由 `{"type","id","ticket"}||{原子数据}|` 组成；增删改均为追加记录，同 `type`+`id` 取 `ticket` 大者，`ticket` 相同取文档头 `client` 小者；删除是把内层数据置空或追加 `DELETE_DOC`。原理图文档坐标单位为 `10 mil`，PCB 文档为 `mil`。
5. **存在离线校验器。** `format validate --file` 无需会话即可校验 `.esch2` / `.epcb2` / `.epan2` 完整记录流的结构、JSON、文档头、必填字段与跨图元引用，并给出文件行号、字段与修复提示；可用 `--fail-on-problem` 作为门禁，`--lenient` 兼容旧版编辑器文件。
6. **CLI 自带 MCP 模式**，见 `--mcp --help`。

### 踩坑清单

| 坑 | 后果 | 对策 |
| --- | --- | --- |
| `invoke` 的 `ok:true` 仅表示代码已执行 | 业务失败被误判为成功 | 在源码内自校验业务结果，不成立即抛出 |
| Windows 命令行长度上限约 32 KB | 超长 `--code` 在进程启动阶段失败，且不返回 JSON | 大脚本一律用 `--code-file` |
| `--timeout` 默认 60 000 ms，超时后代码不中断 | 迟到结果被丢弃，编辑器内仍在执行 | 单次 invoke 只做一件事，长任务拆分 |
| `.eprj3` 与编辑器双向同步 | 保存即落盘、改盘即重载，无安全网 | 用 git 做快照与回滚 |
| PowerShell 无法捕获该程序 stdout | 赋值或重定向得到空 | 用 Git Bash，或管道 / `Start-Process -RedirectStandardOutput` |

### 工具链

GitHub 连接器可读但无写权限（`create_repository` 与 `contents` 写入均返回 403 Resource not accessible by integration），因此改为本地 `git` + `gh` 推送。

### 待办

- 确认参赛话题的唯一官方写法
- 跑通最小闭环：`open --headless` → `invoke --code-file` 读网表 → 与导出网表交叉校验
- 准备 3 个测试工程
- 先搭评测骨架（ground truth + 召回率/误报统计），再写推理逻辑
- 验证 `.eprj3` 在干净目录中可打开，不依赖本机绝对路径或本地库
