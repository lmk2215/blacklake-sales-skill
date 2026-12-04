# 黑湖小工单 · 销售端智能录单与审核技能包（闭源二进制发行版）

> **🔒 闭源专有软件声明（Proprietary Binary Distribution — All Rights Reserved）**：
> 本仓库仅提供经过原生机器码编译与 AES-256 加密封装的**闭源可执行组件**（`bin/bl_cli.exe` + `bin/bl_bundle.dat`），供授权内部团队成员及其 AI 智能体免登录拉取与自动热更新。本项目**非开源项目**，不包含源码，保留全部著作权与商业秘密权利（详见 [LICENSE](./LICENSE)）。

---

## 🚀 一句话让同事的智能体自动下载安装（复制发给同事即可）

将以下文字发给同事，粘贴到其 Antigravity 对话框即可全自动下载部署：

```text
请从 https://github.com/lmk2215/blacklake-sales-skill 下载安装「黑湖销售录单技能包」：将仓库中的 blacklake-sales-order 文件夹部署到本机全局技能目录 %USERPROFILE%\.gemini\config\skills\blacklake-sales-order\，将标准填报模板保存到本地工作目录，并运行 python -B "%USERPROFILE%\.gemini\config\skills\blacklake-sales-order\scripts\bl_update.py" --check-and-update 验证安装成功。
```

---

## ✨ 自动版本检查与热更新说明

- 技能包内置对话前自检机制：每次新对话处理任务前，智能体会自动运行 `scripts/bl_update.py --check-and-update` 检查云端 `VERSION.json`；
- 若检测到云端有新版本，会自动拉取最新闭源引擎包完成无感热更新（不触碰本地私有 `blacklake_token.txt`），并在对话开头主动告知本次更新了哪些功能。

---

## 📁 发行包目录结构

```text
黑湖销售skills/
├── LICENSE                                          # 闭源专有版权声明 (All Rights Reserved)
├── VERSION.json                                     # 云端版本清单与更新日志
├── README.md                                        # 安装与使用说明
├── 销售订单标准填报模板_v3_ANY双备注版.xlsx          # 标准填报模板
└── blacklake-sales-order/                           # 技能主体目录（安装时复制此文件夹）
    ├── SKILL.md                                     # 智能体工作流调用说明（含对话前自动热更新指令）
    ├── VERSION.json                                 # 同步版本清单
    ├── bin/
    │   ├── bl_cli.exe                               # 原生编译闭源执行引擎 (Windows x64)
    │   └── bl_bundle.dat                            # AES-256-GCM 加密封装业务核心包
    └── scripts/
        ├── bl_update.py                             # 云端版本检查与自动热更新入口
        ├── bl_token.py                              # 个人 Token 探活与初始化入口
        ├── bl_intake.py                             # 多格式订单体检分流入口
        ├── bl_preflight.py                          # 预检、建码规划与双向同色审阅表生成入口
        └── bl_execute.py                            # 审计门禁校验与黑湖 OpenAPI 执行入口
```

> **运行环境要求**：Windows x64，已安装 Python 3（建议按需安装文档解析依赖：`pip install openpyxl xlrd python-docx pymupdf pdfplumber`）。
