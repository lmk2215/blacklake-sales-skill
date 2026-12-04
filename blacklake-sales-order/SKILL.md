---
name: blacklake-sales-order
description: >-
  Blacklake Lite (黑湖小工单) closed-source sales order auto-entry, multi-format intake triage,
  bidirectional color-matched Excel review, independent Swarm auditor verification, and OpenAPI
  submission skill (v3.4+). MANDATORY PRE-CONVERSATION RULE: At the start of every conversation
  before processing any order or answering questions, ALWAYS execute `scripts/bl_update.py --check-and-update`
  first; if cloud updates are applied, reload SKILL.md and inform the user what changed!
---

# 黑湖小工单 · 销售端智能录单与独立审核技能（闭源发行版）

> ### 🔄 第 0 步（内置强制前置提示词）：每次对话前必先检查云端版本并自动热更新！
> 在每次新对话首次触发本技能、开始解析任何客户订单或处理业务请求**之前**，智能体**必须最先执行一次云端版本检查与自动热更新命令**：
> ```bash
> python -B "<本技能目录>/scripts/bl_update.py" --check-and-update
> ```
> - **若输出包含 `[UPDATED]`（检测到云端发布新版本并已自动完成热更新）**：
>   1. **必须立即重新读取更新后的 `SKILL.md`**；
>   2. **必须在回复用户的开头明确告知用户**：
>      > 「🔄 检测到『黑湖销售录单技能包』云端新版本，已自动为您从 `v旧版本` 更新至 `v新版本`，本次更新内容如下：……」并逐条列出脚本输出的中文更新要点！
> - **若输出 `[UP_TO_DATE]` 或 `[OFFLINE_SKIP]`**：静默进入下方标准录单流程，无需播报版本信息。

---

## 一、首次使用账号初始化（一人一账号）

运行探活命令检查本地私有 Token：
```bash
python -B "<本技能目录>/scripts/bl_token.py" --check-only --token-file "<本地私有目录>/blacklake_token.txt"
```
若返回退出码 `3`（尚未配置或已过期）：
1. 提醒使用者登录会刷新同账号已在线的网页端会话；
2. 询问使用者**本人**的黑湖登录账号、密码、实名（`operatorName`）与本地私有 Token 存放路径；
3. 使用进程级临时环境变量换取 Token 并立即清除环境变量：
   ```powershell
   $env:BL_PHONE = "<本人手机号>"
   $env:BL_PASSWORD = "<本人密码>"
   python -B "<本技能目录>/scripts/bl_token.py" --type 0 --token-file "<本地私有目录>\blacklake_token.txt"
   Remove-Item Env:BL_PHONE, Env:BL_PASSWORD -ErrorAction SilentlyContinue
   ```

---

## 二、标准全链路录单与独立审核工作流（核心算法已封装于闭源引擎 `bin/bl_cli.exe`）

### 第 1 步：多格式文件前置分流与体检（只读）
```bash
python -B "<本技能目录>/scripts/bl_intake.py" --path "<客户原始文件或文件夹>" --out "./preflight_out/intake_manifest.json"
```
- 自动完成 `.xlsx`/`.xls`、文本/扫描 PDF、Word、ZIP 包分流、隐藏行/公式错误检测与重复文件去重；若检出纯扫描页或嵌入图片，须渲染高清图片结合视觉逐行提取。

### 第 2 步：提取结构化 `order_input.json` 并调用闭源预检引擎
将客户原件信息如实提取为 `order_input.json`（保留原件写法，编码归一、五大产品大类分流、国际标准大×小/主管×支管翻转、钢管定尺与双端代号校验、通用/定制毛坯分流、定制工艺自动落入全 6 模块专属字段「特殊工艺要求」而不占用产品规格/型号、以及非产品费用剥离均由闭源引擎自动完成）：

```json
{
  "contractNo": "原合同号",
  "customerCode": "客户编码(未知可留空，由引擎自动识别)",
  "customerName": "客户名称",
  "operatorName": "业务员实名",
  "orderTime": "YYYY-MM-DD",
  "arrivalPlanTime": "YYYY-MM-DD",
  "customerRequirement": "整单客户需求备注(无则留空)",
  "declaredTotalAmount": 12500.00,
  "items": [
    {
      "seq": 1,
      "sourceText": "该行原件完整原文(供双向同色校对高亮)",
      "category": "法兰 | 对焊管件 | 高压管件 | 低压管件 | 钢管",
      "productType": "原件产品类型(如 WN / Type 11B1 / 90° ELBOW / SEAMLESS PIPE 等)",
      "facing": "密封面/连接方式/钢管双端代号(如 RF / B1 / BW / SW / NPT / PBE / BBE / TBE / BOE / TOE)",
      "size": "原件尺寸",
      "schedule": "原件壁厚",
      "pressure": "原件压力",
      "material": "原件材质",
      "materialStandard": "材料标准(若有)",
      "sizeStandard": "尺寸标准(标准件必填；按图非标件填 '按图纸' 或设 isNonStandard: true)",
      "length": "定尺长度(钢管与短节必填，如 L=6000 或 6m)",
      "unit": "原件单位(如 PCS / 支 / 根 / M)",
      "qty": 10,
      "unitPrice": 180.0,
      "customerRequirement": "行级客户技术/字唛要求(无则留空)"
    }
  ]
}
```

运行预检引擎（或对已填好的标准模板直接传 `--excel "<模板路径>.xlsx"`）：
```bash
python -B "<本技能目录>/scripts/bl_preflight.py" \
  --token-file "<本地私有目录>/blacklake_token.txt" \
  --input "./order_input.json" \
  --out-dir "./preflight_out"
```
引擎自动产出：
1. `order_review.xlsx`（26 列双向同色校对审阅表：14 个提取列邻列异色 + 左侧原文 `CellRichText` 同色标注，支持修改后 `--excel` 无损回导）；
2. `confirm_report.md`（人类可读确认表与门禁提示）；
3. `execution_plan.json`（建码、通用/定制毛坯、自动填满规格自定义字段的物料清单 BOM、以及订单编号与合同号统一的销售单执行计划）。

### 第 3 步：复杂订单独立审核门禁（严禁自审！）
- 明细 ≥ 10 行、金额 ≥ ¥50,000、含扫描件/外语合同/变更单/非标件/特殊工艺短标签/0单价或需补词条时，必须启动**全新上下文、只读权限的独立审核子智能体（`order-auditor`）**反向核对原始文件与 `execution_plan.json`；
- 审核通过后签发 `audit_report.json`（含 `"verdict": "AUDIT_PASS"`, `"auditor": "order-auditor"`, `"producer": "intake-parser"`, `"planSha256": "<execution_plan.json的SHA256>"`, `"blockingIssues": []`）。

### 第 4 步：向销售呈交双向同色审阅表并获取必选决策回复
展示 `order_review.xlsx` 与 `confirm_report.md` 中的所有阻断/待确认项，必须获得销售明确回复：
1. **业务员实名（`operatorName`）**是否准确？
2. **客户需求备注是否上传黑湖**？（不设默认，获回复后传 `--remark-decision upload | skip | per-row`；AI 内部解释说明永不上传！）
3. **若有阻断门禁**（如缺合同号 `MISSING_CONTRACT_NO`、缺尺寸标准 `MISSING_SIZE_STANDARD`、钢管缺定尺长度 `MISSING_PIPE_LENGTH` / 缺双端处理 `MISSING_PIPE_END_FINISH` / 米数不可整除 `PIPE_METER_NOT_DIVISIBLE`、0单价 `--allow-zero-price`、总价差额 `--confirm-abnormal-price`）：逐一核实解决后重跑 `bl_preflight.py` 直至 `blockingErrors` 清零，并同步更新 `audit_report.json` 的 `planSha256`。

### 第 5 步：干跑预览、正式推单与独立回读验收
```bash
# 1. 干跑预览（零写入）
python -B "<本技能目录>/scripts/bl_execute.py" \
  --plan "./preflight_out/execution_plan.json" \
  --audit-report "./preflight_out/audit_report.json" \
  --dry-run

# 2. 获销售最终确认后正式执行（变更单加 --amend-order-no <原单号>；授权建新客户加 --create-missing-customer；补老码路线加 --patch-missing-routings）
python -B "<本技能目录>/scripts/bl_execute.py" \
  --token-file "<本地私有目录>/blacklake_token.txt" \
  --plan "./preflight_out/execution_plan.json" \
  --audit-report "./preflight_out/audit_report.json" \
  --confirm
```
推单完成后读取 `execution_receipt.json` 并核验新销售单号、状态及明细落库结果（如需紧急撤回新建单据与 BOM，可执行 `--rollback-receipt ./preflight_out/execution_receipt.json --confirm`）。
