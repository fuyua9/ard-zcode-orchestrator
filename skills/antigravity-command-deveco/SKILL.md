---
name: antigravity-command-deveco
description: >-
  Antigravity 独立操控华为 DevEco Code 免费通道（纯无头 CLI，0-AX / 0 浏览器 / 锁屏 24h 可用），
  默认使用免费高速模型 deveco/DeepSeek-V4.1-Flash-1017（0 费用、50 RPM、海量日配额、国区直连自动剥离本地代理）。
  完全独立于 WorkBuddy / hmcode / ZCode，由统一总控 antigravity-remote-dispatch 编排调度。
---

# Antigravity Command DevEco（华为免费 DeepSeek V4.1 Flash 无头后端）

> **统一总控入口**：日常派单走 **[antigravity-remote-dispatch](../antigravity-remote-dispatch/SKILL.md)**（已将本后端接入全局活跃池均分轮换）。
> **严格独立边界**：本技能完全独立，使用 `~/.local/share/deveco/`，绝不混用 WorkBuddy / hmcode / ZCode 状态，也绝不读取或打印 `auth.json` / `token.enc` 凭据。

```bash
DV=$HOME/.agents/skills/antigravity-command-deveco/scripts/deveco_ctl.mjs
```

## 核心特性与护栏
- **唯一允许模型**：仅放行 **`deveco/DeepSeek-V4.1-Flash-1017`**（实测 `cost: 0`，服务端自带 Prompt Cache）；**已关闭并硬拦 `deveco/GLM-5.3`** 及其他一切模型（`exit 2`）。
- **自动剥离代理**：调用时自动清除 `HTTP(S)_PROXY` / `ALL_PROXY`，避免 7890 代理把华为国区 OAuth 与推理接口拖超时。
- **零探针被动暂停**（时长以代码为准）：撞 `"New session request rate exceeded"` 暂停 20 秒、429/RPM/过载类暂停 60 秒、配额/鉴权异常暂停 30 分钟，到期自动恢复，成功一次即清除该模型的暂停；**单任务超时不暂停通道**（只当次失败，见 M04）。
- **只读围栏**：`--mode readonly`/`inspect`/`none` 自动走 `--pure --agent plan`（不带 `--auto`）；仅 `--mode edit` 走 `--agent build --auto`。
- **按 cwd 隔离的种子池并发 `--fork`（M17）**：干净的 1 轮种子按归一化 `realpath(cwd)` 分桶存 `~/.local/share/deveco/antigravity-deveco-seeds.json`（Round-Robin 轮转、每次取用 `uses +1`、每桶硬上限 8）。`run` 只要没传 `--resume`/`--continue`/`--no-fork-pool`，**所有 mode（含默认的 yolo 与 edit）都默认取同 cwd 种子走 `-s <seed> --fork`** 并跳过启动错峰（2026-12-20 yolo 探针实测：plan 态种子 fork 出的子会话在 yolo 下照常建出文件，种子没被写脏）；`--fork-pool` 仍接受，不必再传。**它省掉的是「新建会话」这一步，绕不开账号级限流**——`--fork` 同样会被 `"New session request rate exceeded"` 拒，仍靠 6 秒重试 + 启动错峰兜底。**启动碰撞重试（F8）**：多路同毫秒启动时，除最先到的那个外，CLI 会在打开会话库这一步直接 exit 1（stdout 全空、没建会话、stderr 只有 `database is locked`）；控制器认出这种失败后用同一颗种子、同一份参数原样重试，最多 2 次，每次等「1 秒 × 次数 + 0–999ms 抖动」，输出里 `startupRetried` 记次数、`firstError` 记 `startup_db_locked`（重试成功则 `ok: true`）；失败输出另带 `stderrTail`（子进程 stderr 压成一行的最后 300 字，去色、像密钥的片段打码），原因不再被 `empty_stdout` 盖掉。**跨 cwd 种子绝不混用**（跨目录 fork 答完后不退出）；`--dir`、`spawn.cwd`、桶键统一用 realpath。种子失效（`dead`）、静默判死（`stalled`）、答完不退出（`hung`）都会被驱逐：前两种只回退 1 次到普通新建会话，`hung` 的回答照收并带 `lingered: true`；停不掉的进程 10 秒后 SIGKILL 整棵进程树，30 秒仍不落定就带 `forced: true` 强制返回，`run` 不会越过超时挂死。池目录不可写、锁超时等一律降级成普通新建会话。入池前只读查会话库，只认「恰好 1 个 user 轮、0 个工具调用、目录等于桶键」的会话（库被干净关闭、没有 `-wal`/`-shm` 时改用 immutable 打开）；真实任务会话永不入池，`--resume` 与 `--continue` 命中池内 id 会先把它驱逐，没走 fork 的一路跑完若发现写过的会话还在池里也会驱逐。

## 常用命令
```bash
node "$DV" status                                                # 0 Token 查版本、登录态、累计调用与暂停态
node "$DV" run --mode readonly --cwd <repo> --prompt-file <f> --out <out.md>   # 默认走同 cwd 种子池 --fork（yolo/edit 同样默认走）
node "$DV" run --mode edit     --cwd <wt>   --prompt-file <f> --out <out.md>   # 全权限；同样默认走 fork 池，不想走加 --no-fork-pool
node "$DV" run --mode readonly --cwd <repo> --no-fork-pool --prompt-file <f>   # 关掉种子池，照常新建会话
node "$DV" pool-resume [all]                                     # 手动解除暂停
node "$DV" seed-status [--cwd <dir>]                             # 查看种子池（可按 cwd 过滤；没有桶给空桶，仅大小写不同的近似桶单列）
node "$DV" seed-add <ses_...> --cwd <dir>                        # 登记干净种子：入池前只读查库，不是「恰好 1 轮、0 工具调用、同目录」就拒绝（exit 4）
node "$DV" seed-warm --cwd <dir> [--count 3] [--gap-sec 65] [--timeout 180]   # 间隔暖出干净 1 轮种子并自动入池；没暖够 exit 1
node "$DV" seed-evict <ses_...> [--cwd <dir>]                    # 人工把一颗种子移出池（不带 --cwd 时所有桶都删）
node "$DV" self-test                                             # 独立红队自检（含种子池轮转/隔离/驱逐、入池校验、锁行为）
```
