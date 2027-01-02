---
name: blacklake-sales-order
description: >-
  Blacklake Lite (黑湖小工单) closed-source sales order auto-entry, zero-account local contract parsing,
  multi-format intake triage, bidirectional color-matched Excel review, independent Swarm auditor
  verification, and OpenAPI submission skill (v3.5+). Supports 100% offline/tokenless local parsing via
  `bl_preflight.py` (account credentials are ONLY requested at the final upload stage!). MANDATORY
  PRE-CONVERSATION RULE: At the start of every conversation before processing any order or answering
  questions, ALWAYS execute `scripts/bl_update.py --check-and-update` first; if cloud updates are applied,
  reload SKILL.md and inform the user what changed!
---

# 黑湖小工单 · 销售端智能录单与独立审核技能（闭源发行版 v3.5+）

> ### 🛡️ 第 0 步（内置强制前置门禁）：运行环境三态识别、DSH 插件缺失自检拉取与云端热更新！
> #### 1️⃣ 宿主环境三态自动分流铁律（必须严格执行！）
> - **🟢 环境 A：Google Antigravity（反重力平台）**
>   - **判定**：当前智能体宿主为 Antigravity（进程树/环境变量含 `ANTIGRAVITY_AGENT`）。
>   - **动作**：每次新对话首次触发前执行 `python -B "<本技能目录>/scripts/bl_update.py" --check-and-update`，随后直接运行下方标准工作流（技能目录位于 `%USERPROFILE%\.gemini\config\skills\blacklake-sales-order\`，无需安装 `dsh` 插件）。
> - **🔵 环境 B：DeepSeek Harness（`dsh` 客户端 / CLI · 已适配 `DSH 0.3.0+` 与 `DeepSeek-V4-Pro` / `DeepSeek-V4.1-Flash`）**
>   - **判定**：当前智能体宿主为 DeepSeek Harness（系统身份含 `DeepSeek Harness` 或运行于 `.dsh` 环境）。
>   - **动作（必须先检查当前工具列表是否存在原生插件工具！）**：
>     1. **✅ 若工具列表已存在 `blacklake_extract_contract` 与 `blacklake_run_preflight`**：**直接走插件两步极速工作流**（`blacklake_extract_contract` 内部已内置静默云端热更新与自适应思考档位控制，`blacklake_run_preflight` 内部会自动落盘 `order_input.json` 并一步完成宿主独立审核），**无需再开终端跑 `bl_update.py` 或底层脚本、严禁调用 `todo_write` 或手工 `write order_input.json`**！
>     2. **🔧 若工具列表缺失上述原生插件工具（插件未装、损坏、版本落后或被其他装机套件卸载）**：**必须立即执行内置插件检测与远端自动拉取补装命令**：
>        ```bash
>        python -B "<本技能目录>/scripts/bl_update.py" --check-and-update --ensure-plugin
>        ```
>        该命令会自动做三层健康检测（插件核心文件、最低版本号、以及 `desktop`/`web`/`acp` 全部 Profile 的挂载与软链状态），**即使本地无插件源文件也会直接从 GitHub 远端仓库拉取下载最新 `dsh-blacklake-sales` 插件并一键安装修复**；完成后必须立即暂停并告知使用者**重启一次 DeepSeek Harness 客户端**以激活原生工具（重启前严禁绕过插件裸跑底层脚本）！
> - **🔴 环境 C：其他未适配智能体环境（如 Cursor、Trae、Windsurf、Cline、通用套壳客户端等）**
>   - **判定**：既非 Antigravity，也非 DeepSeek Harness (`dsh`)（`bl_update.py` / `bl_preflight.py` 会返回退出码 `9` 及 `[ENV_UNSUPPORTED]`）。
>   - **动作**：**⛔ 立即终止安装与执行！严禁继续解析或手搓推导编码！** 并原样警告使用者：
>     > 「⛔ **运行环境不适配（已终止执行）**：当前智能体平台未通过『黑湖销售录单技能包』的工程适配与防呆认证（仅支持 **Antigravity 反重力** 与装载专属插件的 **DeepSeek Harness / `dsh`**）。工业订单建码涉及严格的密封面解耦、通用/定制毛坯分流与独立审核，强行在未适配环境下使用会导致规格识别错误、错配生产毛坯或漏审隐患。请切换至 Antigravity 或 DeepSeek Harness (`dsh`) 客户端使用！」
>
> #### 2️⃣ 云端热更新播报规则
> - **若 `bl_update.py`（或 `blacklake_extract_contract`）输出包含 `[UPDATED]`**：**必须立即重新读取更新后的 `SKILL.md`**，并在回复开头告知用户：「🔄 检测到『黑湖销售录单技能包』云端新版本，已自动从 `v旧版本` 更新至 `v新版本`，更新内容如下：……」
> - **⛔ 若输出 `[DSH_RESTART_REQUIRED]` 或 `[DSH_PLUGIN_RESTORED]`**：说明 `dsh-blacklake-sales` 插件刚完成更新/修复，DeepSeek Harness 尚未重启以加载新版插件。**在完成重启之前必须立即拒绝执行本次订单解析/录单请求**，明确告知用户完全退出并重新启动 DeepSeek Harness 客户端后再重新发送需求（重启前严禁尝试绕过插件执行任何底层脚本）！
> - **若输出 `[UP_TO_DATE]` 或 `[OFFLINE_SKIP]`**：静默进入正常录单流程，无需播报版本信息。

---

## ⚡ 极速零往返铁律（防止 3 分钟摸索参数与 6 分钟翻源码！）

1. **严禁**对闭源 5 行转发壳 `scripts/bl_*.py` 执行 `read_file`、`grep`、`batch_search` 或试探读取源码（闭源壳内仅含 5 行转发语句，绝无参数文档！所有高频参数直接查下方速查表即可）；
2. **合并前置命令、严禁翻旧项目文件夹**：将「云端查更新 (`bl_update.py`) + 探活 (`bl_token.py`) + 提取/干跑 (`bl_intake.py` / `bl_preflight.py`)」合并为单条复合 Shell 命令执行以压缩往返延迟；缺业务员/客户编码时由 `bl_preflight.py --require-online` 0.2s 在线反查同客户历史订单，**严禁遍历或翻读历史旧项目文件夹**；
3. **严禁**另开命令调用 `Get-FileHash` / `sha256sum` 重算哈希（`bl_preflight.py` 与 `bl_fast_audit.py` 控制台已直出 64 位 `PLAN_SHA256` 与 `SPEC_SEMANTIC_SHA256`）；
4. **严禁**对常规标准单跳过 `bl_fast_audit.py` 直接拉起默认重思考子智能体；仅当 `bl_fast_audit.py` 返回 `RC=20 [LLM_AUDITOR_REQUIRED]` 时才拉起 `Model="flash"` 独立审核子智能体且**硬性禁止翻读任何 `.py` 源码**！

### 高频 CLI 参数精确速查表（直接复制使用，零试错！）
| 脚本 | 核心高频参数 | 用途说明 |
| :--- | :--- | :--- |
| `bl_intake.py` | `--path <路径> --compact --out <manifest.json>` | 异构原件紧凑提取与按需转图 |
| `bl_intake.py` | `--auto-draft-order <draft_order_input.json>` | 规整表格 `<=0.5s` 确定性直出草稿 |
| `bl_preflight.py` | `--input <json> \| --excel <xlsx> --out-dir <dir>` | 离线本地解析（免账号）或回导审阅表 |
| `bl_preflight.py` | `--require-online --token-file <tok> [--refresh-meta-cache]` | 上传前现网查重、客户与 6 模块词典核验 |
| `bl_preflight.py` | `--remark-decision upload\|skip\|per-row` | 客户需求备注上传策略（必填，不设默认） |
| `bl_preflight.py` | `--allow-zero-price` / `--confirm-abnormal-price` | 0 单价特批 / 总价差额或折扣核实放行 |
| `bl_preflight.py` | `--confirm-rmb-converted` / `--confirm-dual-standard` | 外币折算确认 / 双尺寸标准选定确认 |
| `bl_fast_audit.py` | `--plan <plan.json> [--intake-manifest <m>] [--compact-txt <c>] --out-report <audit.json>` | **0.1s 确定性独立代码审计**（`RC=0` 直通，`RC=20` 升 Flash） |
| `bl_execute.py` | `--plan <p> --audit-report <a> --dry-run \| --confirm --token-file <tok>` | 干跑预览或拓扑分层并发推单 |
| `bl_execute.py` | `--amend-order-no <单号> / --create-missing-customer / --patch-missing-routings / --rollback-receipt <r>` | 变更原单 / 建新客 / 补路线 / 回滚 |

---

## 一、核心鉴权边界铁律：本地解析全程免账号，仅在最终上传时索要账号！

> **🔓 免账号本地解析铁律（极其重要！）**：
> 1. **解析与出表阶段（下方第 1 ~ 4 步）完全不需要黑湖账号或 `blacklake_token.txt`！**
> 2. 当使用者未提供黑湖账号、或本地没有 `blacklake_token.txt` 时，**严禁中断流程、严禁在解析阶段提前向使用者索要黑湖账号、更严禁绕开闭源引擎自行手搓推导编码！**
> 3. 直接不传 `--token-file`（或传 `--offline`）调用 `scripts/bl_preflight.py`，闭源引擎 `bin/bl_cli.exe` 会自动以 **`OFFLINE_LOCAL`（免账号离线本地解析模式）** 完整运行全部内置编码、通用/定制毛坯分流、BOM 规格明细与双向同色校对规则，原汁原味产出 28 列 `order_review.xlsx`、`confirm_report.md` 与 `execution_plan.json`！
> 4. **只有在第 5 步（使用者明确确认需要将订单正式上传至黑湖系统）且本地尚无有效 Token 时，才向使用者索要黑湖账号登录**，并在上传前自动补跑一次 `--require-online` 联网查重复核！

---

## 二、标准全链路解析、审阅与上传工作流（核心算法已封装于闭源引擎 `bin/bl_cli.exe`）

### 第 1 步：多格式异构合同前置分流、全息紧凑原文与按需转图（免账号 · 本地只读）
```bash
python -B "<本技能目录>/scripts/bl_intake.py" --path "<客户原始文件或文件夹>" --compact --out "./preflight_out/intake_manifest.json"
```
- **按需轻量原则**：若输入已是填好的标准审阅表/标准模板 Excel，可直接跳至第 2 步运行 `bl_preflight.py --excel "<模板>.xlsx"` 零额外开销直出；对于异构客户原件（多表脏 Excel、PDF、扫描件、Word、ZIP），`--compact` 会一步输出剥离空白尾列的紧凑原文（落盘 `./preflight_out/intake_compact.txt` 并预警 `1×N` 跨列换行失配），对规整表格合同还可附加 `--auto-draft-order "./preflight_out/draft_order_input.json"` 实现 `<=0.5s` 确定性直出草稿（含人工核对重点高亮标注），且**仅当检出纯扫描 PDF 页或 `=DISPIMG()` 嵌图时**才自动导出 `./preflight_out/_vision_assets/*.png` 供 `read_file` 多模态直读（避免导出常规表格的装饰抬头 Logo）。

### 第 2 步：提取结构化 `order_input.json` 并调用闭源预检引擎（免账号可直接运行！）
将客户原件信息如实提取为 `order_input.json`（保留原件写法；编码归一、六大产品大类分流、材质标准如 `SB-160` 自动剥离不入码、圆棒成品按支 `PCS` 录入并 1:1 关联外购 `KG` 带长度棒料毛坯与密度理重 BOM、国际标准大×小/主管×支管翻转、钢管定尺与双端代号校验、通用/定制毛坯分流、定制工艺自动落入全 6 模块专属字段「特殊工艺要求」及「外径」「长度」单行文本字段、**按图完全定制品统一命名为 `非标{大类} {合同号}-{序号}` 并自动免填材质等其他规格数据**、以及非产品费用剥离均由闭源引擎自动完成）：

> **📌 纯按图完全定制产品 vs 标准修改件边界铁律**：
> - **纯定制产品（非某个标准产品修改得来，无 ASME/EN/GB/HG 等标准依据）**：只需填 `category`（大类）、`"isNonStandard": true`（或 `"sizeStandard": "按图纸"`）、`qty`、`unitPrice`（及客户备注），**材质、产品类型、密封面、尺寸、壁厚、压力等其他规格数据全部不用填**；引擎自动统一命名为 **`非标{大类} {合同号}-{序号}`**（毛坯为 `非标{大类} {合同号}-{序号}-MT`），并清空其余规格字段、绝不触发 6 模块缺词条报错。
> - **基于某个标准修改的产品（如 `ASME B16.5` / `EN 1092-1` 法兰改盘厚、改孔数、改钝边、改接管外径）**：不属于纯非标定制品，正常填写该标准与各项规格，由引擎自动按标准建码并附加短标签（如 `T=12`、`4H`、`钝边1mm以内`）。

```json
{
  "contractNo": "原合同号",
  "customerCode": "客户编码(未知可留空，由引擎自动识别)",
  "customerName": "客户名称",
  "operatorName": "业务员实名(未知可在离线解析时暂留空，上传前确认)",
  "orderTime": "YYYY-MM-DD",
  "arrivalPlanTime": "YYYY-MM-DD",
  "customerRequirement": "整单客户需求备注(无则留空)",
  "declaredTotalAmount": 12500.00,
  "items": [
    {
      "seq": 1,
      "itemSeq": "原合同「序号」列原值(有该列且有值则原样传字符串如 '8' 或 '1'；无序号列或该行为空则留空 '' 自动跳过，严禁将行号编入 itemSeq！)",
      "piNo": "原合同「PI号/PI序号」列原值(有该列且有值则原样传字符串如 '8' 或 'PI-01'；无该列或该行为空则留空 '' 自动跳过！)",
      "sourceText": "该行原件完整原文(供双向同色校对高亮)",
      "category": "法兰 | 对焊管件 | 高压管件 | 低压管件 | 钢管 | 圆棒",
      "productType": "原件产品类型(如 WN / Type 11B1 / 90° ELBOW / SEAMLESS PIPE；纯按图完全定制品留空)",
      "facing": "密封面/连接方式/钢管双端代号(如 RF / B1 / RTJ / ENF / BW / SW / NPT / PBE / BBE / TBE / BOE / TOE；纯定制品留空)",
      "size": "原件尺寸(纯按图完全定制品留空)",
      "schedule": "原件壁厚(纯按图完全定制品留空)",
      "pressure": "原件压力(如 150# / PN16 / TABLE E；澳英标 AS 2129 / BS 10 的 TABLE D/E/F/H 属压力等级，禁入产品类型/型号或尺寸标准；纯按图完全定制品留空)",
      "material": "原件材质(标准件必填；纯按图完全定制品不用填)",
      "materialStandard": "材料标准(若有；纯定制品留空)",
      "sizeStandard": "尺寸标准(法兰/管件/钢管标准件必填；圆棒无需尺寸标准；纯按图完全定制品填 '按图纸')",
      "length": "定尺长度(圆棒、钢管与短节必填，如 L=2500 或 6m；纯定制品留空)",
      "unit": "原件单位(如 PCS / 支 / 根 / M；圆棒成品统一按支 PCS 录入)",
      "qty": 10,
      "unitPrice": 180.0,
      "customerRequirement": "行级客户技术/字唛要求(无则留空)"
    }
  ]
}
```

直接运行闭源预检引擎（**无账号/无 Token 时直接运行下方免账号命令，引擎自动以 `OFFLINE_LOCAL` 模式完整出表；若本地已知存在有效 Token，可附加 `--token-file "<路径>/blacklake_token.txt"` 同步联网查重**）：
```bash
# 免账号本地解析（无需 blacklake_token.txt，对已填好的标准模板也可直接传 --excel "<模板>.xlsx"）：
python -B "<本技能目录>/scripts/bl_preflight.py" \
  --input "./order_input.json" \
  --out-dir "./preflight_out"
```
引擎自动产出（并在控制台直出 `PLAN_SHA256` 与 `SPEC_SEMANTIC_SHA256`，无需单独调 `Get-FileHash`）：
1. `order_review.xlsx`（28 列双向同色校对审阅表 + Sheet 2 顶部「⚡ 人工 10 秒速审摘要卡片」：含按需录入的「序号」「PI号」共 16 个提取列邻列异色 + 左侧原文 `CellRichText` 同色标注，支持修改后 `--excel` 无损回导）；
2. `confirm_report.md`（顶部附「⚡ 人工 10 秒速审摘要卡片」6 维风险雷达的人类可读确认表与门禁提示）；
3. `execution_plan.json`（建码、通用/定制毛坯、自动填满规格自定义字段的物料清单 BOM、按需写入销售明细的「合同序号」/「PI号」自定义栏目、以及订单编号与合同号统一的销售单执行计划）。

### 第 3 步：双轨极速独立审核门禁（0.1s 确定性代码审计优先 · 高风险才升 `Model="flash"` · 严禁自审！）
1. **轨道 A（优先必跑 · 0.1 秒零大模型等待）**：生成 `execution_plan.json` 后，立即运行确定性独立代码审计器：
   ```bash
   python -B "<本技能目录>/scripts/bl_fast_audit.py" \
     --plan "./preflight_out/execution_plan.json" \
     --intake-manifest "./preflight_out/intake_manifest.json" \
     --compact-txt "./preflight_out/intake_compact.txt" \
     --out-report "./preflight_out/audit_report.json"
   ```
   - **返回 `RC=0 ([FAST_AUDIT_PASS])`**：常规纯电子结构化标准单（无论金额是否超过 ¥50,000）已完成 100% 确定性机械硬核验并签发带 HMAC 绑定签名的 `audit_report.json`，**严禁再拉起审核子智能体**，直接进入第 4 步呈交确认或推单！
2. **轨道 B（高风险自动升级 · 仅当返回 `RC=20 [LLM_AUDITOR_REQUIRED]` 时触发）**：
   - 当订单命中任意高风险因子（明细 `≥ 10` 行、含扫描件/图片/`=DISPIMG()`、外语合同、非标纯按图定制品、特殊工艺短标签/定制壁厚、0 单价/总价偏差/外币折算、变更原单或需补词条/新建客户）时，`bl_fast_audit.py` 会拒绝自动放行并输出 `<=40` 行浓缩风险核查清单；
   - 此时调用 `invoke_subagent` 启动全新上下文、只读权限的独立审核子智能体，并**严格遵守三条铁律**：
     1) **必须显式传 `Model="flash"`**（严禁继承默认重思考模型耗时数分钟！）；
     2) **Prompt 中硬性禁止翻读任何 `.py` 源码文件**；
     3) 将 `bl_fast_audit.py` 输出的风险核查清单直接贴入 Prompt，要求子智能体**单轮并发 `read_file`** 读取 `intake_compact.txt`（及按需 `_vision_assets/*.png`）与 `execution_plan.json`，在 **20 秒内**签发 `audit_report.json`（含 `"verdict": "AUDIT_PASS"`, `"auditor": "order-auditor"`, `"producer": "intake-parser"`, `"planSha256": "<PLAN_SHA256>"`, `"specSemanticSha256": "<SPEC_SEMANTIC_SHA256>"`, `"blockingIssues": []`；若离线已审单在上传前联网复核时语义 100% 未变且零新增门禁，`bl_execute.py` 基于 `specSemanticSha256` 免二次重审直通）。

### 第 4 步：向销售呈交双向同色审阅表并确认意图
展示 `order_review.xlsx` 与 `confirm_report.md`（若使用者仅需本地解析出表、暂不上传黑湖，交付审阅表并解答核对问题即可，**无需索要黑湖账号**）。**若原表序号列不连贯（非 `1~n` 连续自然数，存在跳号/缺失），引擎会输出非阻断的 `SEQ_DISCONTINUITY_NOTICE` 提醒，务必明确告知使用者知晓，并继续按表格内行顺序顺延上传、不受干扰。**若准备推进上传黑湖，须获得销售明确回复：
1. **业务员实名（`operatorName`）**是否准确？
2. **客户需求备注是否上传黑湖**？（不设默认，获回复后传 `--remark-decision upload | skip | per-row`；AI 内部解释说明永不上传！）
3. **若有合同本身阻断门禁**（如缺合同号 `MISSING_CONTRACT_NO`、缺尺寸标准 `MISSING_SIZE_STANDARD`、钢管缺定尺长度 `MISSING_PIPE_LENGTH` / 缺双端处理 `MISSING_PIPE_END_FINISH` / 米数不可整除 `PIPE_METER_NOT_DIVISIBLE`、0单价 `--allow-zero-price`、总价差额 `--confirm-abnormal-price`）：逐一核实解决。

### 第 5 步：正式上传黑湖阶段 —— 账号鉴权、联网查重复核与正式推单（仅在上传时索要账号！）
当使用者确认**要将订单上传至黑湖系统**时，按以下顺序执行上传门禁：

#### 5.1 检查/获取本人黑湖账号 Token（一人一账号，仅在上传前触发）
先只读探活检查本地是否已有存活 Token：
```bash
python -B "<本技能目录>/scripts/bl_token.py" --check-only --token-file "<本地私有目录>/blacklake_token.txt"
```
若返回非 `0`（尚未配置或已过期 `401`），**在此时向使用者索要账号**：
1. 提醒使用者登录会刷新同账号已在线的网页端会话；
2. 询问使用者**本人**的黑湖登录账号、密码、实名（`operatorName`）与本地私有 Token 存放路径；
3. 使用进程级临时环境变量换取 Token 并立即清除环境变量：
   ```powershell
   $env:BL_PHONE = "<本人手机号>"
   $env:BL_PASSWORD = "<本人密码>"
   python -B "<本技能目录>/scripts/bl_token.py" --type 0 --token-file "<本地私有目录>\blacklake_token.txt"
   Remove-Item Env:BL_PHONE, Env:BL_PASSWORD -ErrorAction SilentlyContinue
   ```

#### 5.2 联网现网查重复核（若前序为 `OFFLINE_LOCAL` 离线计划，上传前必跑一次 `--require-online`！）
执行器会自动拦截未经现网查重的 `OFFLINE_LOCAL` 离线计划直接盲推。获取有效 Token 后，用 `--require-online` 重跑一次在线预检，自动完成现网客户编码匹配、老产品/毛坯/BOM 查重复用与全 6 模块下拉词典核验（直至 `blockingErrors` 清零；若复杂单 `planSha256` 更新则同步刷新 `audit_report.json`）：
```bash
python -B "<本技能目录>/scripts/bl_preflight.py" \
  --require-online \
  --token-file "<本地私有目录>/blacklake_token.txt" \
  --input "./order_input.json" \
  --out-dir "./preflight_out"
```

#### 5.3 干跑预览、正式推单与独立回读验收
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
