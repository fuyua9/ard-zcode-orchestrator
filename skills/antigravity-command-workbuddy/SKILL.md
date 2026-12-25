---
name: antigravity-command-workbuddy
description: >-
  Antigravity 独立操控 WorkBuddy / CodeBuddy（纯无头官方 CLI，0-AX / 0 浏览器 / 锁屏 24h 可用），
  按任务难度自动分档：轻量/扫查/高扇出默认走 0 积分免费的混元 hy4.1-flash（次选 hy4flash-free，--tier light），
  复杂/核心逻辑任务支持直开低耗积分的 deepseek-v4.1-flash（--tier core），
  其余高消耗旗舰积分模型默认硬拦（exit 2，仅显式传 --allow-credits 才放行）。完全独立于 antigravity-command-hmcode 与 antigravity-command-zcode，绝不混用。
  当用户说「用 WorkBuddy」「用 hyflash / hy4flash」「用混元免费模型」「花掉 WorkBuddy 积分」「高扇出免费扫查/异构红队」时加载本技能。
---

# Antigravity Command WorkBuddy（纯无头 CLI · 独立技能 · 0 积分护栏）

> **统一总控入口**：日常派单建议直接走唯一总控 **[antigravity-remote-dispatch](../antigravity-remote-dispatch/SKILL.md)**（默认优先调本后端 `WorkBuddy`，无额度时自动无缝切 `hmcode`；底层仍保持完全隔离）。
>
> **严格独立边界**：本技能完全独立于 `antigravity-command-hmcode` 与 `antigravity-command-zcode`，**绝不混用状态、数据库或路由脚本**。
> - **传输层**：调用已登录的官方 CodeBuddy CLI（`~/.codebuddy/`，与桌面端 `~/.workbuddy/` 完全隔离、共享同一腾讯云账号积分与免费模型；自动优先复用本机 `PATH` 或 `~/.npm/_npx` 缓存二进制，无需全局安装）；
> - **0-AX / 0 浏览器 / 锁屏无阻**：纯进程无头 `-p --output-format json`，不碰桌面 UI，Mac 锁屏 24 小时可稳定并发跑；
> - **三档积分护栏 + 免费限流自动无缝兜底收费**：
>   - `--tier light`（默认）：优先 **`hy4.1-flash`** → **`hy4flash-free`**（均为 0 积分）；若双双限流/满额暂停，**自动无缝切到低耗收费档 `deepseek-v4.1-flash`**（绝不干等；如需严禁扣积分可加 `--no-paid-fallback`）；
>   - `--tier core`（中重/复杂推理）：直开 **`deepseek-v4.1-flash`**（限流自动兜底 `hy4.1-flash` → `hy4flash-free`）；
>   - 高耗旗舰积分模型（`deepseek-v4-pro` / `hy4std` / `glm-5.4` / `kimi-k3.1-pro` 等）：默认 **`exit 2` 硬拦**，仅显式传 `--allow-credits` 放行。

```bash
WB=$HOME/.agents/skills/antigravity-command-workbuddy/scripts/workbuddy_ctl.mjs
```

---

## 一、定位与任务分工（什么时候用 WorkBuddy）

| 通道档位 | 参数 / 模型 ID | 费用机制 | 最适合承接的任务 |
| :--- | :--- | :--- | :--- |
| **免费轻活档（默认）** | `--tier light`<br>**`hy4flash-free`**（腾讯混元） | **0 积分**（实返回 `credit: 0`、`quota.percent` 与 `reset_at`） | ① **高扇出只读扫查 / 日志清洗 / 单测初稿 / 文档对齐 / JSON 结构化抽取**（配合 `--json-schema`）；<br>② **0 成本异构红队席位**（混元家族与 DeepSeek / GLM / MiniMax / SubQ / Muse / Gemini 全异源）；<br>③ 定时巡检与轻量数据核验。 |
| **低耗积分核心档（直通）** | `--tier core`<br>**`deepseek-v4.1-flash`** | **低消耗积分**（已授权按任务类型直开，自动累计 `totalCreditsSpent`） | ① **工作日 14:00–18:00 高峰中重开发/重构**、复杂代码审计、多步逻辑排错；<br>② 需要强推理且性价比高于旗舰的独立工作区实现（`--mode edit`），合理消耗账户存量积分。 |
| **高耗旗舰档（需确认）** | `--allow-credits`<br>`deepseek-v4-pro` / `hy4std` / `glm-5.4` / `kimi-k3.1-pro` 等 | **高消耗积分**（默认 `exit 2` 硬拦，显式传 `--allow-credits` 解锁） | ① 高风险实盘/核心状态机改动的多厂商旗舰 L3 终审盲审；<br>② 临期大额积分清库存时扛超复杂硬骨头。 |

---

## 二、常用命令速查（全部 0-AX / 锁屏可用）

```bash
# 1. 状态、可用模型与额度/节省统计（绝不读取或打印任何登录凭据）
node "$WB" status                                  # 查 CLI 路径/版本、hy4flash-free 实时 quota% 与暂停状态
node "$WB" models                                  # 列出默认免费模型与需 --allow-credits 的积分模型清单
node "$WB" quota                                   # 查累计调用次数、消耗积分、节省积分与复位时间
node "$WB" pool-resume [hy4flash-free|all]         # 手动解除暂停（到期也会自动解除）

# 2. 按任务类型派发（--tier light 走 0 积分 hy4flash-free；--tier core 直开低耗积分 deepseek-v4.1-flash）
node "$WB" run --tier light --mode readonly --cwd /path/to/repo --prompt-file /path/to/scan.txt --out /path/to/out.md
node "$WB" run --tier core --mode edit --cwd /path/to/worktree --max-turns 12 --prompt-file /path/to/refactor.txt --out /path/to/out.md
node "$WB" run --tier light --mode none --prompt "仅返回 JSON ..." --json-schema '{"type":"object","properties":{"ok":{"type":"boolean"}},"required":["ok"]}'

# 3. 多轮续聊（同一会话保留上下文）
node "$WB" run --resume <sessionId> --tier light --mode readonly --prompt "补充核验第 2 条"

# 4. 显式动用高耗旗舰积分模型（必须带 --allow-credits，否则 exit 2 硬拦）
node "$WB" run --model deepseek-v4-pro --allow-credits --mode readonly --cwd /path/to/repo --prompt-file /path/to/audit.txt --out /path/to/audit.md

# 5. 红队门禁自检（8 项）
node "$WB" self-test
```

---

## 三、机械护栏与避坑铁律（Self-Test 8/8 守护）

1. **三档积分护栏 + 免费限流自动顺移（`HARNESS_CREDIT_BLOCKED`, `exit 2`）**：`--tier light` 优先 0 积分 `hy4flash-free`，一旦限流/满额暂停自动顺移低耗收费档 `deepseek-v4.1-flash` → `hy4flash`（可选 `--no-paid-fallback` 禁扣费）；`--tier core` 直开 `deepseek-v4.1-flash`；其余高耗旗舰（`deepseek-v4-pro` / `glm-5.4` / `hy4std` / `kimi-k3.1-pro` 等）不传 `--allow-credits` 仍 `exit 2` 硬拦，防误烧光积分。
2. **配额满额自动暂停（`POOL_PAUSED_NO_QUOTA`, `exit 6`）**：每次调用自动解析接口返回的 `rawUsage.quota.{percent, reset_at}` 并落盘 `~/.codebuddy/antigravity-workbuddy-state.json`；一旦 `percent >= 100` 或命中 429/配额错误，**立刻自动暂停至 `reset_at`**，到期自动解冻，不盲目空转重试。
3. **只读工具围栏与回合数**：默认 `--mode readonly` 严格限定 `--tools "Read,Glob,Grep,LS"` 并预授权 `--allowedTools Read Glob Grep LS`（防 `dontAsk` 误拒 `Glob`/`Grep`），默认 `--max-turns 40`（防复杂红队 8 轮被截断）；如需只读跑 `git diff`/`pytest` 传 `--mode inspect`；需写文件传 `--mode edit`。
4. **会话存放说明（为何不在 WorkBuddy 桌面端侧边栏显示）**：CodeBuddy CLI 会话存于独立的 `~/.codebuddy/sessions/`（与桌面端 `~/.workbuddy/workbuddy.db` 隔离，仅云端共享积分与免费额度）；需图形界面查看 CLI 历史会话可跑 `codebuddy --serve --open` 开本机 Web UI，需桌面 App 实时同屏则走 `hmcode`。
4. **安全红线**：严禁读取或打印 `~/.codebuddy/` 与 `~/.workbuddy/` 下的凭据/Token/keyblob；如报 `AUTH_REQUIRED`（`exit 3`），提示用户自行在终端跑 `npx -y @tencent-ai/codebuddy-code` 输入 `/login` 重新扫码，绝不绕过鉴权。
5. **低 Token 交互**：长输出任务一律传 `--out <file>` 落盘，stdout 只回精简摘要 + 用量 + `quota.percent`，避免大段正文撑爆主控上下文。
6. **自编排 DWF-lite（`codebuddy` 无原生 CreateWorkflow 时）**：多步任务可用 `dwf_lite.mjs run <script.dwf.ts> --cwd <repo> --backend workbuddy --tier light --mode readonly|edit --out <result.json>` 编排，详见 [references/dwf-lite-self-orchestrate.md](references/dwf-lite-self-orchestrate.md)。
   - 必须显式传 `--cwd` 与 `--out`；默认 `--mode readonly`，仅明确授权改动时才用 `--mode edit`。
   - 遵守 `DWF_DEPTH` 递归熔断：`DWF_DEPTH >= 1` 的子代理直接完成分配叶子任务，绝不嵌套启动 workflow。
   - 内置 `grep` 报 `Invalid ripgrep JSON output` 时改用 bash `rg`/`grep` 或 `world.run("rg", ...)`。
