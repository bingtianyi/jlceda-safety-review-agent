# 手册参数文件格式（datasheets.json）

本目录存放**从器件手册抽取的结构化参数**，供审查引擎使用。

## 为什么需要它

嘉立创器件库自带的属性（props）只覆盖部分参数，而且**不含绝对最大额定值**。
实测已确认：`TL072CP` 的 props 里有 `Supply Voltage（Single）: 7V~36V`，这是**推荐工作条件**，
不是 Absolute Maximum Ratings —— 两者是手册里不同的表格，数值不同。

规则判定"是否超过绝对最大额定值"时必须用 abs_max 级参数，用 recommended 顶替会导致漏报或误报。
因此这类参数只能从手册抽取，写进本目录。

## 证据等级

| 来源 | 等级 | 说明 |
| --- | --- | --- |
| 器件 props | `verified` | 来自工程文件本身，评审打开工程即可核验 |
| 本目录的手册参数 | `extracted` | 来自手册，**必须带可核验出处** |
| 引擎推断 | `inferred` | 工程与手册里都找不到直接对应，不足以支撑 confirmed |

**只有 verified / extracted 能支撑 confirmed 结论。** 缺少 `source` 或 `parameterClass` 的条目
会被 `knowledge.js` 拒绝并告警，不会静默采信。

## 格式

```json
{
  "schema": "jlceda-datasheets/1",
  "components": {
    "U2": {
      "parameters": {
        "input_voltage_abs_max": {
          "parameterClass": "abs_max",
          "parameter": "Input Voltage (Absolute Maximum)",
          "value": 1.98,
          "max": 1.98,
          "unit": "V",
          "pin": "3",
          "table": "Absolute Maximum Ratings",
          "page": 4,
          "source": "SYN-SENSOR-1V8 手册 第 4 页 Absolute Maximum Ratings"
        }
      }
    }
  }
}
```

### 字段说明

| 字段 | 必需 | 说明 |
| --- | --- | --- |
| `parameterClass` | 是 | `abs_max` / `recommended` / `characteristic`，**决定该参数能否用于额定值判定** |
| `source` | 是 | 可核验出处。评审据此打开手册核对，缺失则整条被拒 |
| `parameter` | 建议 | 手册里的原始参数名 |
| `value` | 建议 | 手册数值（**原始写法**，与 `rawUnit` 配对，评审翻手册核验用这一对） |
| `rawUnit` | 建议 | 手册原始单位，与 `value` 配对。例：`value="300"` + `rawUnit="mA"` |
| `min` / `max` | 建议 | 数值边界，**已换算到基本单位**，规则比对用这两个 |
| `unit` | 建议 | 基本单位，与 `min`/`max` 配对。例：`max=0.3` + `unit="A"` |
| `pin` | 可选 | 参数适用的引脚号；省略表示器件级参数 |
| `table` / `page` | 建议 | 手册表格名与页码 |

### parameterClass 怎么选

| 类别 | 含义 | 手册位置 |
| --- | --- | --- |
| `abs_max` | 绝对最大额定值，超过即可能损坏器件 | Absolute Maximum Ratings |
| `recommended` | 推荐工作条件，超出性能不保证但不一定损坏 | Recommended Operating Conditions |
| `characteristic` | 特性参数，仅描述性能 | Electrical Characteristics |

**不要把 recommended 标成 abs_max。** 这是本方向最危险的错误。

## 引擎识别的参数名

| 参数名 | 用途 | 要求 |
| --- | --- | --- |
| `input_voltage_abs_max` | 跨电压域直连判定 | 必须 `abs_max` |
| `output_voltage` | 稳压器输出电压（定电源轨标称值） | 任意类别 |
| `supply_voltage_range` | 供电电压范围 | 建议 `recommended` |
| `pin_function_<引脚号>` | 引脚功能（`input` / `output` / `power` / `nc`） | 任意类别 |

未列出的参数名会被存入知识库但当前无规则消费；新增规则时应在此登记。

## 数值写法

`min` / `max` 一律用**基本单位**（V / A / W / F），不要写 `1.98V` 这样的字符串。
`value` 保留手册原始写法（`"300"` 配 `rawUnit="mA"`），供评审逐字核验。

带 SI 词头的字符串（`100nF`）由 `knowledge.js` 的 `parseRange` 解析，
但**只有词头没有基本单位**（如 `4.7k`）会返回 `null` —— 无法确定量级时不猜。

> **两套单位配对不可混用。** 早期版本把 `value` 与 `unit` 配对，
> 于是 300 mA 在产物里显示成 `value=300` + `unit=A` —— 数值没错，但评审照着它
> 核验会得出相反结论。现在 `value` 恒配 `rawUnit`，`min`/`max` 恒配 `unit`。
