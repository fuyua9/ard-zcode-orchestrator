---
name: antigravity-remote-dispatch
description: >-
  Antigravity 唯一固定远端派单总控入口（策略 A：零探针 L0→L4 额度过期优先级分层 + 容量加权 SWRR + 最少在途调度 WorkBuddy <-> DevEco <-> hmcode；官方 ZCode 已 disable）。
  普通会话只需读本文件并调用 dispatch_ctl.mjs，无需再读底层路由长文；全程 0 主动探针、并发原子锁、动态在途反压、紧凑 JSON 返回。
---

# Antigravity Remote Dispatch（唯一固定总控）

> **真源仓库**：`$HOME/code/ard-zcode-orchestrator`（`skills/` 收拢全部 ARD 技能与控制器；`$HOME/.agents/skills/*` 为指向本仓的符号链接，旧路径与新路径完全等价）。

底层 4 套独立技能由 [backends.json](./backends.json) 统一管控：**`workbuddy`（ENABLED）↔ `deveco`（ENABLED · 仅锁免费 `deveco/DeepSeek-V4.1-Flash-1017`，已禁 `GLM-5.3`）↔ `hmcode`（ENABLED）**，**`zcode`（DISABLED，强调用 `exit 2`）**。路由规则已全量固化在脚本内，普通会话**不用再读 `zcode-model-routing`**（仅维护脚本时才读）。

## 单事实真源（SSOT，M27）

`backends.json` 的 `modelPolicy` 块是**模型/套餐启停的单一事实真源**：`openRouterProviders`、`openRouterModels`（优先顺序 + enabled + contextWindow）、`planModelBindings`（套餐→提供商/模型，`enabled` 随 `set-plan <名> on|off` 联动）、`alwaysEnabledModels`、`alwaysDisabledModels`。

`provider_config.json`（两份：`~/.hmcode/.zcode/v2/` 与 `~/.zcode/v2/`）**不是手工维护的，而是 `modelPolicy` 的自动编译投影**：
- 严格 Zod schema：`config.providerConfigRules` **只允许** key `["providerRules"]`，永不加 `modelRules`；模型规则只放在 `config.modelConfigRules.providerModelRules`，形状 `{ modelId, config: { enabled, properties?: { contextWindow } }, providerId }`。
- 未托管提供商（如 `752ddf0e-…/google-gemini`）保持原样，不动。
- 写前自动备份到 `*.bak-m27-ssot-20261221`（mode 0600）；只在变更时原子写回（mode 0600）。
- `dispatch_ssot.mjs syncProviderConfigsFromSsot(cfg, { checkOnly: true })` 做零写入漂移检测；写入模式只在有差异时落盘。

命令（全部经 `dispatch_ctl.mjs`，自动同步 provider_config.json）：
- `node "$DISP" set-plan <glm|start-plan|bailian-token-plan|bailian-api|opencode-go> <on|off|auto>` — 切套餐开关，并自动把 `enabled` 同步到 provider_config.json（例外：`glm-orchestrator on|off` 只写 backends.json，不同步 provider_config.json，M32）。
- `node "$DISP" set-model <modelId> <enable|disable> [--reason ...]` — 切 `openRouterModels` 条目，并自动同步两份 provider_config.json。
- `node "$DISP" sync-ssot [--check]` — 把 `modelPolicy` 编译进全部 provider_config.json（`--check` 只做漂移检测，零写入）。
- `node "$DISP" ssot-summary` — 打印紧凑 SSOT 摘要（开关态、OpenRouter 启用/停用、投影漂移）。
- `node "$DISP" doctor [--fix]` — 漂移时追加 issue `ssot_provider_config_drift`；`--fix` 会自动修复。

DWF/子代理与技能应以 `node "$DISP" ssot-summary` 的 `providerConfigSync` 结果为准查询当前可用模型，**禁止信任过时的散落在文档里的模型列表**。所有 `dispatch_*.mjs` 脚本保持 `<= 500` 行（含 `dispatch_ssot.mjs`）。

```bash
DISP=$HOME/.agents/skills/antigravity-remote-dispatch/scripts/dispatch_ctl.mjs
E1=$HOME/.agents/skills/antigravity-command-zcode/scripts/e1_verify.mjs
```

## 核心路由（0 主动探针 · 并发原子锁 · 精准省 Token）
- **老会话 `--session sess_...` / `--require-hmcode-ui`**：直达 `hmcode`（共享 `db.sqlite` / 桌面 UI 审批）；普通 `--require-dwf` 在 `hmcode` 日清免费（OpenRouter）已满时自动优先走 **`deveco`（`dwf-lite`）→ `workbuddy`（`dwf-lite`）→ `hmcode` 兜底**（`M29`，避免 DevEco/WorkBuddy 未满却烧周包 GLM）。
- **只读/排查 `--mode readonly` / `inspect`（未显式要求 `--session`/`--require-dwf`）**：优先派给原生无头只读、**无需完全权限且零弹窗**的 `deveco`（0 费用 DS4.1）↔ `workbuddy`（白名单只读 `dontAsk`）；仅当两者不可用或显式要求 `hmcode` 时才落 `hmcode`（走 `yolo` + `[READONLY_HARD_FENCE]` 围栏 + 跑前跑后脏工作树写盘检测，不再用会卡死的交互式 `plan` 模式冒充只读）。
- **5 路配额套餐独立一键开关（单一真源 [backends.json](./backends.json)）**：全部互不干扰，统一通过 `node "$DISP" set-plan <名> on|off` 切换：
  - `glm`（`glmPlan`: `on|off|auto`）：仅控 `bigmodel-individual`（`off` 时全天停派且抑制无谓换号）；
  - `start-plan`（`startPlan`: `on|off`）：仅控 `bigmodel-start-plan`（`off` 时零日志扫描、零重试）；
  - `bailian-token-plan`（`bailianTokenPlan`: `on|off`）：仅控阿里百炼 Token Plan（`bailian-token-plan-latest`）；
  - `bailian-api`（`bailianApi`: `on|off`）：仅控阿里百炼 API（`bailian`）；
  - `opencode-go`（`opencodeGoPlan`: `on|off`）：仅控 OpenCode Go 套餐 `a0abb28d/deepseek-v4.1-flash`（**不影响**零额免费 `opencode-responses/subq-savant-1.4-free`）。
- **L0→L4 额度过期优先级分层 + AIMD v3 自适应容量（v4 缓存，无拍脑袋死上限）**：
  - **L0（日清高价值）**：当前账号有当日免费 `Start Plan`（`startPlan=on` 且非高峰）优先烧完（`5.4` 与 `5.3-Flash` 余额独立）；
  - **L1（5h 滚动临期优先）**：`OpenCode Go DS4.1`（`opencodeGoPlan=on` 且**非 2× 时段**入 L1，`maxW=8, safeConc=4`；工作日 2× 窗口 BJT `09–12`/`14–18` 自动降入 L2 并封顶 `maxW2x=3`）；*（原 `MiniMax DeepSeek-Flash` 因 2026-12-19 Key 到期报 `2049` 已移除）*；优先打满 `hmcode` 直到在途触及 `l1SafeConc` 或冷却后自动溢出 L2；
  - **L2a（日清免费优先 — 严格先于周包 GLM-5.4）**：`DevEco`（华为日免费 0 费用）↔ `OpenRouter`（双 Key 2,000/天，08:00 清零）↔ `WorkBuddy`（`hy4flash-free` 24h 免费）；日清免费池全部打满或忙碌后才溢出至周包；
  - **L2.5（不限量零额免费 — 严格先于周包 GLM-5.4）**：`opencode-responses/subq-savant-1.4-free`（4M、`training: false`，`hmcode` 内优先级 `2.5` 严格高于周包 `3`，OpenRouter 日清打满后先吃免费 SubQ 再动周包；已踢除弱且 `training: true` 的 `iceman-contributor-free` / `beam-contributor`）；
  - **L3（周包 / 2× 付费兜底）**：`BigModel Individual GLM-5.4`（按周清零，双账号周包，仅在日清免费与免费 SubQ 均满载/冷却或显式 `--require-hmcode-ui`/`--backend hmcode` 时接棒）；当 `hmcode` 仅剩 L2.5/L3 时仍由外层守卫优先用 `DevEco / WorkBuddy`；
  - **自适应机制**：[dispatch_capacity.mjs](./scripts/dispatch_capacity.mjs) 每 15 分钟加文件锁（跨 2× 窗口立刻刷新）按近 30 分钟实测成功率自动调权；低权 `w<=2` 仅需 `>=3` 次 100% 成功回升 `+1`；轻度限流 `-1` 并记 45 分钟顶部记忆；限流风暴 `×0.5`；`--mode edit` 改脏工作树硬拦截盲切；全池不足撑复杂主任务时返回 `ANTIGRAVITY_GEMINI_TAKEOVER` 由 Antigravity（`run_workflow`）接管。
- **DevEco / WorkBuddy 多步工作流优先用 `dwf-lite` 吃日清免费**：不需要 `hmcode.app` 桌面 UI 审批的多步并发/审计任务，默认走 [antigravity-workflow-lite](../antigravity-workflow-lite/SKILL.md)（`dwf_lite.mjs --backend deveco/auto`）或在 `hmcode` DWF 里用 `world.run` 把重活腿委派给 DevEco，避免把大量 DWF 子代理锁在周包 GLM-5.4 / SubQ 上。
- **账号守卫、续跑与 0-Token 卡死看门狗**：非高峰 `dispatch_ctl run` 会节流保活纯本地 0-Token 守护 `hmcode_ctl.mjs guardian`（30 秒自动放行卡住的 `CreateWorkflow`/权限卡 + 5 分钟换号守卫 + 默认 **2 分钟** `GUARDIAN_WATCHDOG_SEC=120` 跑 [dispatch_watchdog.mjs](./scripts/dispatch_watchdog.mjs) 扫描所有 Antigravity 后台任务是否卡在交互式提示如 `? ... ›`/`(Y/n)` 超 90 秒；命中后仅发 1 次去重 macOS 系统通知并在 `doctor` 展示，**0 LLM Token、绝不打断对话**；ARD 内部子进程命中交互提示 20 秒内秒杀并 failover；启动易交互 CLI 时务必带 `CI=1`/`--yes`/`< /dev/null`，向后台任务 `send_input` 后须复查状态）。
- **轻量扫描 3 级兜底（防卡死 + 省主力模型 Token）**：① 机械审批/换号走 `guardian`（**0 Token**）；② 轻量扫描/读日志/进度汇总默认派 ARD `--tier light --mode readonly --timeout 90`（复杂巡检 `--timeout 180`），用 0 费用/便宜池跑完落盘 `--out`；③ 若 ARD 全挂或超时无返回（`exit 6/124` / `NO_BACKEND_AVAILABLE`），**立即由 Antigravity 轻量模型子代理接管（`invoke_subagent` 传 `Model="flash_lite"` 或 `"flash"`）**，不要直接用主力旗舰模型去啃杂活。
- **内置省 Token 与 0 积分选项**：`--tier light` 走 `hmcode` 自动加 `--no-workflow`；WorkBuddy 自动精简系统提示词（`-60%` 输入）且高峰期默认 0 积分（仅显式 `--allow-credits` 才动积分）；成功默认吐 8 行紧凑 JSON（加 `--verbose` 看全量）；传 `--out` / `--wait` 时多后端统一同步落盘；同仓多项检查尽量合并成 1 次 `--prompt-file`。

## 常用命令速查
```bash
node "$DISP" status [--brief]                                      # 0 Token 查全局开关、活跃池、在途数与下一单；--brief 只输出 1 行紧凑 JSON（M32 省 Token）
node "$DISP" plan --tier light|core [--session sess_...]         # 0 Token 干跑路由计划
node "$DISP" doctor [--fix] [--clean-stale-min 60]               # 0 Token 体检（清死租约/拉起失联 hmcode/清陈年僵尸 DWF；issues[] 只放可处理的真问题）

# 统一派单（默认全权限 yolo 零弹窗；显式 --mode readonly 只读 / inspect 含只读 git+pytest / none 纯文本；--mode edit/yolo 均全权限）
node "$DISP" run --tier light --mode readonly --cwd <repo> --prompt-file <f> --out <out.md>
node "$DISP" run --tier light --mode inspect  --cwd <repo> --prompt-file <f> --out <out.md>
node "$DISP" run --tier core  --mode edit     --cwd <wt>   --prompt-file <f> --out <out.md>
node "$DISP" run --tier core  --mode edit     --cwd <wt>   --prompt-file <f> --out <out.md> --report-contract   # M32 省 Token：追加 2 行 [REPORT-CONTRACT]（≤15 行结构化摘要 + E1 锚点）；已包装的提示词一律走 --prompt
node "$DISP" run --session <sess_...> --tier core --prompt-file <f>
node "$DISP" run --require-dwf        --tier core --cwd <repo> --prompt-file <f>
node "$DISP" run --glm-orchestrator   --tier core --cwd <repo> --prompt-file <f> --out <out.md>  # 非高峰 GLM-5.4 迷你协调器（端到端收敛，2× 高峰自动护额）
# 闲时段 GLM-5.4 迷你协调（M31）：让 hmcode 上周包 GLM-5.4 一次端到端跑完，少唤醒父 Gemini；工作日 14:00–18:00 2× 高峰自动回落 free-first，绝不烧 2× 额度
node "$DISP" run --glm-orchestrator   --tier core --cwd <repo> --prompt-file <f> --out <out.md>
node "$DISP" set-plan glm-orchestrator on|off                                     # SSOT 全局开关（backends.json `glmOrchestrator`，默认 off）：on 时所有「无显式 --backend 的 --tier core」派单自动走 GLM-5.4 迷你协调；2× 高峰与 glmPlan=off 硬拦不变；--mode readonly|inspect|none|text 只读派单不被劫持（留在免费只读后端，显式 --glm-orchestrator 才烧 GLM）
# 反幻觉门禁：GLM-5.4 交付代码/架构变更后，先独立机械验收（E1：精确 file:line / 命令 / 退出码），再派异构免费红队（DevEco DeepSeek / WorkBuddy hy4flash / OpenRouter super-vl，严禁 GLM 审 GLM），最后由 Gemini 综合两份裁决

# 透传与自检（严禁读取/打印任何凭据；写代码后跑 E1 独立验收）
node "$DISP" hmcode snapshot|watch|approve|answer|resume-dwf <sess_...>
node "$DISP" workbuddy status|quota | deveco status|pool-resume|seed-status|seed-add|seed-warm|seed-evict   # deveco <子命令…> 原样透传给 deveco_ctl.mjs
# DevEco 腿的同 cwd 种子池（M17）：`run` 只要没传 --resume / --continue / --no-fork-pool，任何 mode（含默认的 yolo/edit）都默认从同 cwd 种子池取种子走 `-s <seed> --fork`。
# 它只省掉「新建会话」这一步，同样会被 "New session request rate exceeded" 拒（deveco_ctl 内 6 秒重试兜底）；多路同毫秒启动撞上开库时由 deveco_ctl 原样重试兜住（startupRetried）；入池只认库里「恰好 1 轮、0 工具调用、同目录」的会话。
# dispatch_ctl 目前不转发 --no-fork-pool：要关掉种子池，直接调 deveco_ctl.mjs run。
node "$DISP" set-plan glm on|off|auto                                             # BigModel Individual 开关（支持 auto）
node "$DISP" set-plan start-plan|bailian-token-plan|bailian-api|opencode-go on|off # 其余 4 路套餐独立开关
node "$DISP" set-strategy balanced|priority | set-backend zcode disable|enable
node "$DISP" audit [--hours 24]                                  # 0-Token 自动巡检额度利用率与 4 类浪费异常（同时挂载在 doctor）
node "$DISP" self-test                                           # 34 项统一红队自检（含错题本跨后端回归）
# 错题本：references/ard_mistake_book.md（M01–M36 实战错题 + 跨全模型不变量，由 self-test 第 34 条自动回归）

## M36 — All-Lanes-Full Gemini Self-Regulation Fallback（全部外部 ARD 轮道满载/暂停时的 Gemini 自我调节兜底）

- **场景**：DevEco、WorkBuddy、hmcode 免费池全部 paused/cooldown（或 glmPlan=off 且 Start Plan/周包/SubQ 全无可用）时，`buildDispatchPlan` 返回 `plan: []`，`dispatch_ctl.mjs run` 原先只抛 `exit 6 NO_BACKEND_AVAILABLE`，Gemini 会话无后端可路由而直接 stall。
- **机制**：`dispatch_ssot.mjs` 纯函数 `buildGeminiSelfFallback({ tier, mode, wbSt, dvSt, hmSt, nowMs })` 扫描三条轮道的 `paused`/`cooldowns` 取最小 `untilMs > nowMs`，输出结构化 `geminiFallback`：
  - `active: true`，`reason: "all_external_ard_lanes_paused_or_exhausted"`
  - `recommendedSubagentModel`: tier `light` 或 mode 在 `readonly|inspect|none|text` 时 `"flash_lite"`，否则 `"flash"`
  - `escalationModel: "inherit"`，`earliestFreeResetMs` / `earliestFreeResetBjt` (`YYYY-MM-DD HH:MM:SS +08:00`，无则 `null`)，`earliestResetTarget`（`"deveco:<model>"` / `"workbuddy:<model>"` / `"hmcode:<pool>"`，无则 `null`）
  - `strategy`: 委派 leaf/scan/并发任务给 `invoke_subagent(Model=flash_lite|flash)`，主 Gemini 保留核心合成，到 `earliestFreeResetBjt` 后自动回归 ARD。
- **接线**：`dispatch_planner.mjs` `attachArcIfAllowed` 在每条返回路径（含 `allowArc === false` 直返）都对空 plan 挂载 `geminiFallback`，覆盖 `peak_all_free_exhausted` 与 `offpeak_all_bigmodel_and_free_exhausted` 等所有空-plan 早返回；`dispatch_ctl.mjs run` 在 `planRes.plan.length === 0` 时把 `geminiFallback` 并入打印 JSON，Gemini 直接收到兜底梯子。
- **自检**：GT 第 20 条 `gt_all_lanes_full_returns_gemini_fallback_ladder`（glmPlan=off、DevEco +20s、WorkBuddy +2h、hmcode +1h）机械断言 `plan.length===0`、`geminiFallback.active===true`、`recommendedSubagentModel==="flash_lite"`（light）/`"flash"`（core+edit）、`earliestResetTarget` 以 `"deveco:"` 开头；`node "$DISP" self-test` 34/34 含 `M36_allLanesFullGeminiFallback=true`。

# ARD <-> ARC 自动分流联动（无需预同步代码；--cwd 随单打包 ≤50MB + 用完即焚；严禁法兰克福 protected-vps！）
# 1) 重算力卸载（pytest/回测/大脚本）：Mac 走 ARD 写代码，算力直接扔 ARC（remote-win-1/remote-win-0/worker-node-2/worker-node-0/worker-node-1）
# 2) AI+跑测一条龙 / Mac 高负载溢出：加 --allow-arc（Mac 在途+DWF >=6 时自动优先溢出到 ARC worker-node-2->remote-win-1->remote-win-0，直连上海 worker-node-2 实测 ~13s，不忙时挂 failover 尾）
#    或显式 --backend arc（edit 态自动生成 --pull-patch 安全 diff 回传，绝不盲覆盖 Mac；45GB 实时大库/--session/--require-dwf 仍留 Mac）
node "$DISP" run --tier light --mode readonly --allow-arc --cwd <repo> --prompt-file <f> --out <out.md>
node "$DISP" run --backend arc --arc-host auto --mode edit --cwd <repo> --pull-patch /tmp/arc.patch --prompt-file <f> --out <out.md>

# 远程算力卸载与同步底层命令（单真源见 antigravity-remote-computer；严禁法兰克福 protected-vps！）
# 同步红线：默认直连 SSH/Tailscale + --pull-patch 安全 diff 回传；若走 GitHub 必须先过 check-github-private 核验 PRIVATE 私有库，严禁推 Public！
RO=$HOME/.agents/skills/antigravity-remote-computer/scripts/remote_offload.mjs
RAI=$HOME/.agents/skills/antigravity-remote-computer/scripts/remote_ai_setup.mjs
node "$RO" nodes                                                 # 查看 remote-win-1 / remote-win-0 / worker-node-2 / worker-node-0 / worker-node-1 实时负载
node "$RO" run --host auto|remote-win-1|remote-win-0|worker-node-2|worker-node-0|worker-node-1 --cwd <repo> [--data <slice>] [--pull-patch <p.patch>] --cmd "<cmd>"
node "$RO" check-github-private <repoDir|owner/repo>             # GitHub 传代码前强制私有库校验
node "$RAI" sync|verify|run --host auto|worker-node-2|remote-win-1|remote-win-0 [--model opencode-responses/subq-savant-1.4-free]
```
