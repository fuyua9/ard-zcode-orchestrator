---
name: antigravity-command-hmcode
description: 通过纯本地 Unix Socket API（~/.hmcode/.zcode/local-ctl.sock，0-AX / 0 浏览器 / 锁屏 24h 可用 / 实时同屏）操控 /Applications/hmcode.app 执行 Dynamic Workflow 与多模型任务。模型清单、异构判据与禁令以 ~/.zcode/skills/zcode-model-routing/SKILL.md 为唯一真源；内置工作日北京时间 14:00–18:00 高峰路由（禁 BigModel 个人套餐 → 免费池够用走 hmcode，不够撑主任务时切 Antigravity/Gemini 接管并按需分流零散子任务）与非高峰原策略（禁 Gemini）。
---

# Antigravity Command hmcode（纯本地 API · 0-AX · 锁屏无阻）

> **统一总控入口**：日常派单建议优先走统一总控 **[antigravity-remote-dispatch](../antigravity-remote-dispatch/SKILL.md)**（自动按 `WorkBuddy -> hmcode` 故障切换，`zcode` 已禁用；需要续跑老 `sess_*` 或 Dynamic Workflow 时会自动切到本后端）。
>
> **核心定位（2026-12-14 起成为纯 API 主力工作流入口）**：官方 `ZCode.app` 取消 1.5x 额度后，整体切换到 `/Applications/hmcode.app` 通过本机专属 Unix Socket（`~/.hmcode/.zcode/local-ctl.sock`，`0600`）直接调宿主的 `desktop-continuous` V4 管道：
> - **0-AX / 0 浏览器 / 0 云端 Relay / 0 JWT**：Mac 锁屏 24 小时永不中断；
> - **实时同屏流式展示**：请求直接进入活着的 `hmcode.app` Electron Host 进程，`hmcode.app` 界面实时流式渲染输出与工作流节点；
> - **共享 SQLite 零迁移**：与 `~/.zcode/cli/db/db.sqlite` 共享底层数据库，所有既有会话直接可见、直接续跑。

```bash
HM=$HOME/.agents/skills/antigravity-command-hmcode/scripts/hmcode_ctl.mjs
E1=$HOME/.agents/skills/antigravity-command-zcode/scripts/e1_verify.mjs
```

---

## 一、唯一真源与分时段路由规则（北京时间 `Asia/Shanghai`, UTC+8）

> **模型轮换、免费池清单、异构判据、暂隐通道（如本月暂隐百炼）与永久禁用清单的唯一真源**统一见 **`~/.zcode/skills/zcode-model-routing/SKILL.md`**（本文件不重复维护长清单，避免多份 skill 打架）。

`hmcode_ctl.mjs` 执行层按当前北京时间强制落实两套策略（以 `node "$HM" policy` 实输出为准）：

### 1. 工作日（周一至周五）北京时间 **14:00 – 18:00**（`PEAK_WORKDAY_14_18` 高峰期）
- **硬禁 `BigModel Individual Coding Plan`（`account:bigmodel-individual-coding-plan/*`）**；
- **能力匹配 + 混合分流（不必等免费池 100% 全挂）**：
  1. **免费池够用时（按 L1→L2→L3 额度过期优先级分层 + 层内容量加权 SWRR；无额/鉴权失效池暂停踢出）**：`hmcode_ctl.mjs` 通过 `~/.hmcode/.zcode/hmcode-pool-scheduler.json` 维护活跃池与暂停池——**L1（5h 临期：`a0abb28d/deepseek-v4.1-flash$high` 当 `opencodeGoPlan=on` 且非 2× 时段；原 MiniMax `ffdd1465/DeepSeek-Flash` 已于 2026-12-19 移除）→ L2（日清/2×：OpenRouter 双 Key `openrouter-provider-2`/`openrouter-provider-1` 交替 `nvidia/nemotron-3-ultra-550b-a55b:free` → `nvidia/nemotron-3.5-super-vl:free` → `recursive/flint-v1.1:free`；2× 时段 DS4.1）→ L3（不限量零额：`opencode-responses/subq-savant-1.4-free$enabled`）**；遇 `2056`/配额耗尽自动暂停 30 分钟、`401/2049` 鉴权失效暂停 2 小时、429 暂停 3 分钟，或执行 `sync-preflight` 按实时 L0 预检一键暂停无额池/恢复有额池；
  2. **免费池全挂，或仅剩零散/弱/单家族模型不够撑起当前主任务时**：**不要硬塞给 `hmcode`**，直接由 **Antigravity（Gemini）接管主任务与整体编排**（复杂扇出/多阶段任务直接用 Antigravity 原生 `run_workflow`），仅把**零散轻量任务/独立复核子任务**继续分流给 `hmcode` 存活的免费模型，或按需传 `--allow-peak-gemini-fallback` 走 `hmcode` 内 Gemini 兜底。

### 2. 其他所有时段（工作日 `<14:00` 或 `>=18:00`，以及周六、周日全天）（`OFF_PEAK_NORMAL`）
- **Start Plan 优先且按模型独立计量**：账号有当日 `Start Plan` 时先烧它；`GLM-5.4` 与 `GLM-5.3-Flash` 余额**各自独立**，5.4 用完而 5.3-Flash 还有就继续用 5.3-Flash（梯队按实时 `billing/balance` 逐模型取，不要只看某一个模型）；
- **`BigModel Individual` 只用 `GLM-5.4`**：个人套餐额度**所有模型共享**，用 5.3-Flash 省不了额度，梯队里不挂 5.3-Flash（唯一例外：上下文 `>450k` 时 5.4 装不下，强制 1M `GLM-5.3-Flash`）；
- **各池按 L1→L2→L3 过期优先级 + 层内容量加权 SWRR 轮转**：权重来自本机历史 `db.sqlite` 实测并发/错误率（缓存 `~/.hmcode/.zcode/ard-capacity-profile.json` v4，**15 分钟** TTL 自动重标定且跨 2× 窗口立即刷新；哪个池限流/额度错/401，权重自动降或暂停踢出）；
- **非高峰时段严格禁止任何 Gemini（硬拦 `exit 2`）**；永久黑名单（个人 `GLM-5.3` / `minimax-m4` / `bigmodel-api/*`）全天候硬拦 `exit 2`（细则均以 `zcode-model-routing/SKILL.md` 为准）。

---

## 二、常用命令速查（全部 0-AX / 锁屏可用）

```bash
# 1. 状态、当前时段策略与 Provider 同步
node "$HM" ping                                    # 检查/自动拉起 /Applications/hmcode.app local-ctl.sock
node "$HM" policy                                  # 查看当前北京时间窗口 (PEAK vs OFF_PEAK)、当前活跃均分池与已暂停无额池
node "$HM" sync-preflight                          # 跑实时 L0 预检：一键暂停所有无额度池、自动恢复重置后的有额池
node "$HM" pool-status                             # 查看游标、累计分发次数与当前已暂停池（恢复用 pool-resume [关键词|all]）
node "$HM" providers                               # 只读列出 hmcode 已同步的非敏感 Provider 与模型清单
node "$HM" sync-providers --apply                  # 从 ~/.zcode/v2 同步新增第三方 Provider（如 opencode-responses）

# 2. 建任务、发消息、看快照（均实时同屏流式显示在 hmcode.app）
node "$HM" create --prompt-file <f> --tier core    # 自动前缀 /workflow + 开启 dynamicWorkflowEnabled + 按时段自动路由
node "$HM" send <sessionId> --prompt-file <f> --tier core [--workflow]  # 原 ZCode 老会话无缝续发（共享 SQLite；未开工作流可加 --workflow）
node "$HM" snapshot <sessionId>                    # 实时 V4 快照（phase / pendingInteractions / queue / workflowRuns）

# 3. 0-AX 审批、问答、0-token 续跑 DWF、清队、看护与独立 E1 验收
node "$HM" approve <sessionId>                     # 0-AX 放行 CreateWorkflow / 权限卡（本会话内始终允许）
node "$HM" answer <sessionId> --text-file <f>      # 0-AX 回答 AskUserQuestion
node "$HM" resume-dwf <sessionId> --run <dwfrun>   # 0-token 直接续跑中断的 Dynamic Workflow
node "$HM" cancel-dwf <sessionId> --run <dwfrun>   # 取消运行中的 DWF
node "$HM" delete-queue <sessionId> --queue-item <id>
node "$HM" watch <sessionId> --after-seq <N> --stall-sec 360 --out <f> --timeout 5400
node "$E1" --session <sessionId> --worktree <dir> [--base <sha>]        # 交付后 1 次独立 E1 验收磁盘 git diff/测试/DWF

# 4. 双账号切换、守卫、换号后续跑与红队自检（换号细节/正误对照唯一真源见 hmcode-ops §3.1.2）
node "$HM" switch-account --to auto|account1|account2 [--resume-active] [--no-resume]  # 换号 + 强制 verify-entitlement.py；成功后默认自动续跑被打断会话
node "$HM" account-guard [--apply]                 # 0 token 判定：无 Start Plan + 当前账号耗尽 + 备用账号有额 + 距上次>30min 才换；--apply 才真换并续跑，同时重选模型续跑「额度错误卡住」的会话
node "$HM" resume-interrupted [--since-min 60] [--max 4] [--dry-run]   # 只续真被打断的会话（分批；先 --dry-run 看数量；每批间隔几分钟，负载 <250）
node "$HM" self-test                               # 19 项全套红队自检（含加权 SWRR / 冷却 / 工作日 14-18 边界 / 周末 / Gemini 门禁 / 百炼暂隐 / 0-AX / Start Plan 逐模型 / 换号与审批自检）
```

- **Path 1：DWF 并行委派 DevEco + WorkBuddy（0 hmcode worker token）**：
  - 模板 `templates/dwf-delegate-deveco-workbuddy.dwf.ts`：`phase("并行委派 DevEco 与 WorkBuddy")` + `Promise.all` 直接 `world.run("node", ...)` 调 `deveco_ctl.mjs run` 与 `workbuddy_ctl.mjs run`；
  - 固定护栏：`timeoutMs = (timeoutSec + 120) * 1000`、`output: { tail: 16_384 }`、显式 `--cwd`/`--out`，按 `exitCode` 正常返回值判成败，`files.read` 回读汇总 `report(...)`；
  - 校验模板：`node scripts/dwf_delegate_runner.mjs verify-template`（`compileWorkflowScript` 零 diagnostics）；
  - 生成/投递：`node scripts/dwf_delegate_runner.mjs build-prompt --cwd <dir> --out-dir <dir> --leg-deveco "<任务>" --leg-workbuddy "<任务>"`，或 `launch`（`hmcode_ctl.mjs create --workspace <cwd> --tier light --prompt-file <tmp>`，`--dry-run` 仅打印）。

---

## 三、高峰期 `run_workflow` 混合编排与无缝迁移避坑（红队固化）

### 1. 高峰期（工作日 14:00–18:00）什么时候切 Antigravity 原生 `run_workflow`？
- **留在 `hmcode`**：免费池健康且足以覆盖当前任务（单/中量改动、有独立免费异构红队）。
- **切 Antigravity（Gemini）主干 + `hmcode` 分流零散轻活**：当免费池全挂，或仅剩零散/单家族/算力不足的模型、总控判断当前复杂/跨文件主任务交不了 `hmcode` 时，**直接用 Antigravity 原生 `run_workflow`（Python 编排：`phase` / `parallel` / `pipeline` / `agent` / `workspace="branch"`）扛总编排与核心改动**，并在脚本里通过 `call_tool("run_command", ...)` 调用 `node "$HM" ...` 把零散查数、单点复核或异构红队腿分流给 `hmcode` 存活免费模型。
- **`run_workflow` 三条硬边界（避坑）**：① 无断点续跑（`parallel` 任一节点失败会取消同批兄弟节点）；② 内置 `agent(model=...)` 仅支持 Gemini 梯队（调第三方免费模型须经 `call_tool("run_command")` 桥接 `hmcode_ctl.mjs`）；③ 编排期间不能弹用户确认。

### 2. 从旧 `antigravity-command-zcode`（官方 `ZCode.app`）无缝切到 `hmcode` 的四条铁律
1. **同一 `sessionId` 零迁移**：`hmcode.app` 与 `ZCode.app` 共享 `~/.zcode/cli/db/db.sqlite`，原会话直接用 `node "$HM" snapshot / send / watch / resume-dwf <原sessionId>` 接管，**无需重建会话**。
2. **严禁双端脑裂**：切到 `hmcode` 后，**停用 `zcode_desktop_ax.mjs` 与 `zcode_ctl.mjs watch`**，禁止对同一 `sessionId` 同时跑旧 `zcode_ctl.mjs watch` 和新 `hmcode_ctl.mjs watch`（防止旧 watch 误去点官方 `ZCode.app` AX 树）。
3. **在跑中的老 DWF 怎么接管**：若原 `ZCode.app` 里有**正在跑**的 `dwfrun`，先等该轮自然收尾或看状态；若因退出 `ZCode.app` 变成 `interrupted`，直接用 `node "$HM" resume-dwf <sessionId> --run <dwfrun>` 在 `hmcode.app` 中 **0-token 重放续跑**。
4. **非高峰 BigModel 双账号切换（账号二 ↔ 账号一）**：仅在 `hmcode` 涉及 BigModel 个人套餐耗尽（`1310`）换号时调用 `node "$HM" switch-account --to auto [--resume-active]`（内置额度预检、活跃 DWF 保护、`verify-entitlement.py` 强验与首启自愈重启）；**换号底层机制、正误对照与排障唯一真源见 [hmcode-ops/SKILL.md](../hmcode-ops/SKILL.md)**（本文件不重复展开，严禁读取/打印凭据明文）。

---

## 四、与 `antigravity-command-zcode` 的分工边界
- **`antigravity-command-hmcode`（当前主力纯 API 入口）**：所有日常任务、高峰期多池自动切模与混合编排、锁屏无人值守 `CreateWorkflow` 全部走这里；
- **[antigravity-command-zcode](../antigravity-command-zcode/SKILL.md)（保留备用）**：仅在明确需要官方签名版 `/Applications/ZCode.app` 专有特性时使用。
