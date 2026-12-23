# dsh-blacklake-sales（黑湖销售录单工作流 DSH 专属特化插件）

专为 **DeepSeek Harness (`dsh` / `DeepSeek-V4.1-Flash`)** 定制的闭源录单加速与防呆插件包。针对轻量级模型在多步工具调用中易发散、易粘连字段及易同会话自审的问题，将黑湖销售录单收敛为 **4 个强约束宿主级原生工具**：

1. `blacklake_extract_contract`：一步完成云端热更新检查、多格式文件体检（`.xlsx` / `.xls` / `.pdf` / `.docx` / `.zip`）与全表/全页逐行精确原文提取（自动标注纯扫描件/图片人工复核边界）；
2. `blacklake_run_preflight`：接收结构化订单 JSON，前置清洗字段偏差并驱动闭源引擎 `bl_cli.exe` 免账号生成 28 列双向同色 `order_review.xlsx`（支持原表「序号」「PI号」按需录入，有则传、无则跳过）、`confirm_report.md` 与 `execution_plan.json`；
3. `blacklake_independent_audit`：在主会话之外由插件宿主物理隔离重读原件、验算 `planSha256`、核查金额闭合与错码特征并签发防伪 `audit_report.json`；
4. `blacklake_upload_order`：上传阶段专属门禁（本地解析全程免账号；仅在正式上传时核验黑湖 Token 并在缺账号时提示向用户索要）。

---

## 🚀 其他设备一键安装方法

### 方式一：发一句话让同事的 `dsh` 自动下载并安装（推荐）

将以下提示词发给使用 `dsh` 的同事，直接粘贴到 `dsh` 聊天框即可全自动部署：

```text
请从 https://github.com/lmk2215/blacklake-sales-skill 克隆或下载最新发行包到本地临时目录，然后运行仓库内的 powershell -ExecutionPolicy Bypass -File "./dsh-plugin/dsh-blacklake-sales/scripts/install-dsh-plugin.ps1" 完成「黑湖销售录单闭源技能 + dsh-blacklake-sales 特化插件」的一键安装，装完告诉我重启一次 DeepSeek Harness 即可生效。
```

### 方式二：双击或终端执行 PowerShell 一键安装（支持无全局 Node 环境）

解压分发包后，在 PowerShell 中运行：

```powershell
# 一键安装技能与插件，并自动重启 DSH 桌面客户端使其立即生效：
powershell -ExecutionPolicy Bypass -File ".\dsh-plugin\dsh-blacklake-sales\scripts\install-dsh-plugin.ps1" -RestartDesktop

# 如需卸载：
powershell -ExecutionPolicy Bypass -File ".\dsh-plugin\dsh-blacklake-sales\scripts\install-dsh-plugin.ps1" -Uninstall -RestartDesktop
```

### 方式三：标准 `.tgz` 插件包导入

发行包 `dsh-plugin/dsh-blacklake-sales-1.4.3.tgz` 为标准 npm tarball，可直接通过 DSH `plugin_manager` 的 `install_bundle` 指定本地 `.tgz` 路径安装（同时将 `blacklake-sales-order/` 复制至 `%USERPROFILE%\.dsh\skills\blacklake-sales-order\`）。
