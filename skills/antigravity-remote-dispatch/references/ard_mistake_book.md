# ARD 错题本（Mistake Book）

面向回测的跨后端故障错题本。每条错题都沉淀为 **跨全模型通用不变量**（不只防出事的那个后端，DevEco / WorkBuddy / hmcode 全部后端共用），并由 `scripts/dispatch_selftest.mjs` 第 34 条 `mistake_book_cross_backend_invariants` 自动回归，防止同类问题复发。

---

## M01 — 工作目录遗留/未显式传递导致落到根目录 `/`

- **真实事故现象（E1 数据）**：DevEco CLI 未显式传 `--dir <cwd>`，19/20 会话落在 `directory="/"`，产物落到根目录、后续读写全部错位。
- **根因**：派发调用依赖进程默认工作目录，后端二进制在无 cwd 上下文时回退到 `/`；CLI 参数与 `spawn` 的 cwd 未一起显式指定。
- **跨后端通用不变量**：所有后端必须显式绑定目标工作目录 —— DevEco 走 `--dir <absCwd>` + `spawn.cwd`；WorkBuddy 走 `spawn.cwd`；hmcode 走 `workspacePath: path.resolve(cwd)`（`buildHmcodeRunArgs` 输出 `--workspace <abs>`）。严禁默认落到 `/`。
- **对应自动化回归单测**：`mistake_book_cross_backend_invariants`（b 段）—— 动态断言 `buildHmcodeRunArgs({cwd})` 含 `--workspace` + 绝对路径；静态断言 `workbuddy_ctl.mjs` 含 `cwd:`、`deveco_ctl.mjs` 含 `--dir`。

## M02 — 大上下文 SSE 静默干挂无早切 + 活跃重任务 360s 一刀切 + 内置 `grep` 循环报错

- **真实事故现象（E1 数据）**：DevEco 单轮 `p50=11.1s`，但大输入偶发静默 2–6 分钟无 stall 早切；20 轮活任务在 360s 被强杀；内置 `grep` 连报 13 次 `Invalid ripgrep JSON output`。
- **根因**：把「无数据流」误当成「必定失败」而缺少分类；用固定 360s 硬超时覆盖所有任务；对已知坏工具无降级路径。
- **跨后端通用不变量**：所有长任务后端（DevEco / hmcode）必须区分「真静默（stall 早切 failover）」与「活跃推进（+120s 宽限）」；对已知坏工具（内置 `grep`）给出 bash 降级提示；长超时只做当次 failover，不升级为通道暂停（见 M04）。
- **对应自动化回归单测**：`mistake_book_cross_backend_invariants` —— 由 stall 早切 / 超时仅当次 failover 相关既有检查与第 34 条共同守护。

## M03 — 中文 429 / 精确重置时间未识别导致死循环撞墙

- **真实事故现象（E1 数据）**：WorkBuddy `deepseek-v4.1-flash` 报中文 `429 额度已用尽，购买加量包`，漏匹英文正则只冷 3 分钟白撞 37 次；`hy4flash-free` 报 `将在 2026-12-18 16:17:10 UTC+8 重置`，漏解析重置时间白撞 59 次。
- **根因**：429/限额正则只覆盖英文措辞；未解析中文「重置时间戳」，冷却时长按固定短窗处理，导致额度未回补即反复撞墙。
- **跨后端通用不变量**：中英文硬耗尽（`额度已用尽` / `购买加量包` / `超出频率限制` / `用量上限` 等）+ 显式 `UTC+8 重置` 时间戳统一解析；积分耗尽长冷却 ≥12h（`credits_exhausted_12h`），日免额耗尽冷却到精确重置点。
- **对应自动化回归单测**：`mistake_book_cross_backend_invariants`（d 段）—— 断言 `workbuddy_ctl.mjs` 含 `超出频率限制` 与 `credits_exhausted_12h`。

## M04 — 单任务超时误触发整通道暂停（连坐杀）

- **真实事故现象（E1 数据）**：DevEco `timeout_240s` / WorkBuddy `timeout_360s` 触发 5 分钟全渠道暂停，导致 `0dv`、免费额闲置。
- **根因**：把「单任务超时」错误归类为「通道故障」，写入了整通道 / 整模型暂停状态。
- **跨后端通用不变量**：单任务超时只做当次 failover，**严禁**写入整通道 / 整模型暂停；仅真 429 / 限额 / 过载 / 鉴权错误才暂停。
- **对应自动化回归单测**：`mistake_book_cross_backend_invariants` + 既有 `self_inflicted_timeout_pause` 浪费巡检（`dispatch_audit.mjs` / 第 33 条）。

## M05 — OpenRouter 满额 1k/天未做账号级级联冷却，同 Key 其余模型还在空撞 429

- **真实事故现象（E1 数据）**：OpenRouter `free-models-per-day` 是账号级（per `providerId`）共享 1,000 次/天（UTC 00:00 = 北京 08:00 重置）；此前漏匹 `free-models-per-day` 且只冷单个模型，双 Key 刷到 `1004/1000` & `1007/1000` 后仍继续撞 429。
- **根因**：把账号级共享上限当成单模型上限，冷却粒度错误，同账号其余模型继续空撞。
- **跨后端通用不变量**：账号级共享上限（OpenRouter 1k/day、BigModel Individual 1310、MiniMax 2056）必须级联暂停该账号下全部共享模型直到官方重置点，同时保留备用账号可用。
- **对应自动化回归单测**：`mistake_book_cross_backend_invariants`（d 段）—— 断言 `hmcode_ctl.mjs` 含 `free-models-per-day`。

## M06 — 假高完成率掩盖重试风暴（`z-ai/glm-5.3:free`）

- **真实事故现象（E1 数据）**：`glm-5.3:free` 表面 `completed=97%`，实测一次直通仅 `31.2%`、狂重试 `3,591` 次、单轮均耗时 `774.6s`（对比 `nemotron-3-ultra-550b:free` 仅 `21.5s` / 0 次 429）。
- **根因**：只用 `completed%` 评估通道健康，掩盖了「高重试 + 高中继 429 + 高延迟」的真实低效；淘汰模型仍留在活跃池。
- **跨后端通用不变量**：评估通道健康严禁只看 `completed%`，必须看一次直通率、重试次数与中继 429；`dispatch_audit.mjs` 0-Token 自动巡检 4 类浪费（反复撞 429、超时误暂停、免费额闲置、5h 临期窗闲置）；淘汰模型（`z-ai/glm-5.3:free`、`meta/muse-ember-1.1:free`）不得留在活跃模型列表。
- **对应自动化回归单测**：`mistake_book_cross_backend_invariants`（c 段）—— 断言 `hmcode_ctl.mjs` 与 `zas-preflight.py` 的活跃行（去注释后）不含被淘汰模型。

## M07 — 关停套餐后存量会话粘滞旧模型 + DWF 13 天僵尸冻结

- **真实事故现象（E1 数据）**：OpenCode Go 停用后旧会话 `sendText` 仍绑定旧顶层 `modelSelection`；DWF 退避 `cooldownMs = 13 天` 永久挂死。
- **根因**：套餐开关未在多处同步生效（`hmcode_ctl` / `zas-preflight.py` / `dispatch_doctor.mjs`），存量会话未重建；退避时长无上限。
- **跨后端通用不变量**：套餐开关（`opencodeGoPlan` 等）须同步生效于 `hmcode_ctl` + `zas-preflight.py` + `dispatch_doctor.mjs`（`disabledPlanDwfs` 检测）；切离已停用套餐必须新建会话或分流接棒；退避时长须有上限且可被检测复位。
- **对应自动化回归单测**：`mistake_book_cross_backend_invariants` + 既有套餐开关 / `disabledPlanDwfs` 检查（第 32 条系列）。

## M08 — 瘦身删脚本/缺系统命令导致跨会话死命令持续报错未发现

- **真实事故现象（E1 数据）**：瘦身/迁移后 `check_repository_contract.py` 被删，仍被会话反复调用，`python3: can't open file ... No such file or directory` 累计约 `82 次 / 60 个会话`；缺失系统命令 `command not found: timeout` 约 `22 次 / 21 个会话`；裸 `python3` 未装 `example-kit` 等包 `ModuleNotFoundError` 30+ 次。这些都不是 429，不会触发额度巡检，长期潜伏在跨会话日志里无人发现。
- **根因**：巡检只盯 429/2056/额度浪费，没有对「跨会话高频重复的非配额环境/脚本/工具报错」做聚类；单个会话看不出，跨会话聚合才暴露死命令。
- **跨后端通用不变量**：`dispatch_audit.mjs` 必须提供按需 0-Token 只读扫描 `collectRecurringSessionErrors(hours)`（zcode `?mode=ro` 尾部 40000 行 + deveco `?mode=ro`，仅查 `rowid`/`time_created`，缺失 DB 不崩、单次 <1.5s），并用纯函数 `detectRecurringSessionErrors(clusters,{warnSessions:3,highSessions:10})` 聚类 5 类暗坑：`missing_script:<script>`、`command_not_found:<cmd>`、`module_not_found:<mod>`、`invalid_ripgrep_json`、`dirty_file_collision`（严格排除 429/2056/1310/cancelled）。`sessions<3` 视为偶发噪音丢弃，`3..9` 报 `warn`，`>=10` 报 `high`；结果并入 `anomalies[]`，使 `dispatch_ctl.mjs doctor` 自动把 `high` 暗坑推入 `issues[]`。**严禁**为此建任何定时任务/cron/LaunchAgent，全部按需调用，0 Token。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M08_sessionScan` —— 断言 `sessions=1` 噪音被忽略、`sessions=4` 报 `warn`、`sessions=12` 报 `high`，且 `code=recurring_session_error` / `channel=sessions`。

## M09 — 免费日清通道（华为 DevEco）必须排在付费个人套餐（BigModel Individual）之前 + New session request rate exceeded / EPIPE 自动 failover

- **真实事故现象（E1 数据）**：DevEco 烧了 111M tokens / 0 次额度错误，同期付费 BigModel Individual 却烧了 318.9M tokens；DevEco 报 `New session request rate exceeded`、Bun 报 `EPIPE` 时第 2/3 步 failover 没有生效。
- **根因**：`hmBigModelReady` 在 DevEco 日免费额度耗尽前就混进多计划 SWRR，免费日清通道没被优先烧完；`isChannelOrQuotaFailure` 只认 `rate.?limit`，漏了 `rate exceeded` / `EPIPE` / `broken pipe`，`deveco_ctl.mjs` 的 `updateStateFromRun` 同样漏 `rate.?exceeded`。
- **跨后端通用不变量**：L0 Start Plan -> L1 5h 滚动 -> **L2a 免费日清 DevEco（严格先于付费 BigModel Individual）** -> L2b/溢出（BigModel Individual / WorkBuddy / L3 SubQ）。`hmBigModelReady && dvAvailable && inflight.deveco < capDv` 时必须返回 `priority_l2_free_deveco_before_glm` 且 DevEco 第一；DevEco 饱和或暂停后自然溢出到多计划 SWRR；`--require-dwf` / `sess_*` / `--backend` / 只读模式优先级不变。通道/额度失败必须匹配 `rate.?exceeded|epipe|broken pipe`。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M09_devecoBeforeGlm`（DevEco 空闲先胜、饱和溢出到 hmcode/workbuddy、`--require-dwf` 直达 hmcode、`rate exceeded`/`EPIPE` 判为通道失败）+ `dispatch_selftest.mjs` 第 6/32 条。

## M10 — WorkBuddy 新版 429 只写 stderr（stdout 为空）导致 M03 中文冷却盲区与反复撞墙

- **真实事故现象（E1 数据）**：新版 `codebuddy 2.191.3`（`-p --output-format json`）触发 429（`429 额度已用尽，请购买加量包` / `429 您的使用量已超出频率限制，将在 2026-12-19 16:21:23 UTC+8 重置`）时只写 `stderr` 且 `stdout` 为空；旧 `workbuddy_ctl.mjs` 只解析 `stdout` 返回 `"empty stdout"`，导致 M03 中文 429 冷却完全未触发，每次派单都傻等 17–40s 白撞墙。
- **根因**：`parseCodebuddyJsonOutput(rawStdout)` 忽略了 `raw.stderr`，错误文本根本没进入 `updateStateFromResult` 的冷却状态机。
- **跨后端通用不变量**：所有后端 JSON 结果解析器必须 **stdout + stderr 双通道**——当 `stdout` 为空或解析失败且 `stderr` 非空时，必须回退取 `stderr` 作为错误体（仅两者皆空才报 `"empty stdout"`），使中文硬耗尽（12h）与 `UTC+8 重置` 精确时间戳冷却实时生效。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M10_wbStderr429` + `workbuddy_ctl.mjs` 自检 `empty_stdout_stderr_429_surfaces_text_and_pauses_exactly`。

## M11 — dwf-lite 长回复截断 + 并发 DevEco 频限/嵌套错误截断/Bun 退出 EPIPE 误判 + `--retry-failed` 续跑

- **真实事故现象（E1 数据）**：① 旧 `dwf_backends.mjs` 仅给 `auto/hmcode` 传 `--out` 且内联 `--prompt`，`deveco/workbuddy` 长回复 >500 字会被 `replyPreview` 截断；② 并发裸拉 2 个 `deveco` 撞 `New session request rate exceeded`，且 `deveco_ctl.mjs` 漏提 `ev.error.data.message` 致 `JSON.stringify` 在 160 字符处把报错截断成 `"New session request r"` 跳过重试；③ 华为 DevEco CLI（Bun）完整吐完 4,158 字与 `step_finish`（`parsed.ok=true`）后，进程退出清理阶段吐无害 `EPIPE` 并以 `exitCode=1` 结束，旧版死判 `raw.exitCode===0` 把已成功任务误判失败；④ `--resume` 默认重放历史失败节点，且 `report(...)` 结果未回填到 `summary.report`。
- **根因**：四后端 I/O 渠道不统一；嵌套错误字段提取不全 + 退出码未区分「已成功+退出阶段 EPIPE」；DevEco 并发无错峰；续跑缺失败腿压缩与 `report` 回填。
- **跨后端通用不变量**：`dwf-lite` 四后端一律 `--prompt-file` + `--out` 无损收发；`deveco_ctl` 提取 `ev.error?.data?.message` 并在 `parsed.ok && text.length > 0 && /EPIPE|broken pipe/i.test(stderr)` 时判定成功；并发 DevEco 须串行错峰（`DEVECO_STAGGER_MS=6500`）+ 1 次瞬态重试；`dwf_lite` 支持 `--resume --retry-failed` 仅重跑失败节点且把最后一条 `report` 节点回填 `summary.report`。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M11_dwfLosslessAndDevecoEpipe` + `dwf_lite.mjs self-test`（7 项门禁）。

## M12 — DevEco 自编排 dwf_lite 期间外层无 stdout 被默认 stallSec=120 误杀

- **真实事故现象（E1 数据）**：外层 DevEco 读原生 skill 并经 bash 执行 `dwf_lite.mjs` 期间，外层 `deveco --format json` 在 bash 返回前无任何 NDJSON 输出，默认 `stallSec=120` 在 120s 处直接 `SIGTERM` 误杀了正常推进的自编排任务。
- **根因**：静默检测未区分「卡死无输出」与「外层等待内层工作流 bash 子进程返回」。
- **跨后端通用不变量**：`deveco_ctl.mjs` 须通过 `resolveEffectiveStallSec({ explicitStallSec, prompt })` 在提示词命中 `dwf_lite` / `.dwf.ts` / `antigravity-workflow-lite` 且未显式传 `--stall-sec` 时自动将默认 stall 放宽至 300s；显式 `--stall-sec` 始终最高优先；且普通任务仍维持 120s 早切。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M12_dwfStall300` + `deveco_ctl.mjs` 自检。

## M13 — Node.js 脚本混写 Python API（`os.cpu_count()`）导致启动即 TypeError

- **真实事故现象（E1 数据）**：`dispatch_audit.mjs:329` 误写 Python 的 `os.cpu_count()`，导致 Node.js 加载 `dispatch_ctl.mjs` / `dispatch_audit.mjs` 直接崩溃 `TypeError: os.cpu_count is not a function`。
- **根因**：多语言混写（同一文件内嵌 Python 脚本段）时把 Python 标准库方法写进了外层 Node.js 模块顶层。
- **跨后端通用不变量**：所有 `.mjs` 文件严禁出现 `os.cpu_count(`，Node 侧 CPU 并发数一律用 `os.availableParallelism?.() || os.cpus().length`。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M13_noPyCpuCount`（扫描全部 `dispatch_*.mjs` 确保零 `os.cpu_count(`）。

## M14 — BigModel 账号切换/额度已恢复后，旧 `[1310]` 冷却锁死满血 GLM-5.4 两天

- **真实事故现象（E1 数据）**：2026-12-19 13:57 实测当前登录的 `account2` 5h/周额度均为 `0%` 已用（满血剩 28,000 / 140,000），`account1` 也仅用 6%（剩 130,589），但 `hmcode-pool-scheduler.json` 仍锁着昨晚 `12-18 20:23:54` 遗留的 `[1310]` 冷却直到 `2026-12-21 03:14:55`，导致整整十几个小时 GLM-5.4 一单不派。
- **根因**：`account-guard` 探测到 `currentExhausted === false`（当前账号确有额度）时，只返回 `current_account_has_quota` 不换号，却没有清理调度文件里跨号/跨周期遗留的 `account:bigmodel-individual-coding-plan/*` 过期冷却。
- **跨后端通用不变量**：`hmcode_ctl.mjs` 的 `account-guard` 一旦从官方配额 API 证实 `currentExhausted === false`，必须自动调用 `clearBigModelIndividualCooldowns` 清理 `account:bigmodel-individual-coding-plan/*` 冷却并写 `resumedAt` 防止 DB 回收旧 `[1310]`，让满血账号立刻恢复派发。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M14_clearStaleGlmCooldown`（断言清理全部 `account:bigmodel-individual-coding-plan/*` 冷却、写入 `resumedAt`，且不误删其他池冷却）。

## M15 — 第三方 Provider 鉴权失效（401 / 2049 / invalid api key）必须自动冷却 + 移除已过期 MiniMax 通道

- **真实事故现象（E1 数据）**：2026-12-19 13:25:29 起共享台账 `model_usage` 里 MiniMax 通道（provider `ffdd1465…` / `DeepSeek-Flash`）出现 `error_type=auth_failed`、`error_message=Provider authentication failed.`，至 20:03:05 共 9 条（1 条来自工作流子代理、8 条来自主回合，其中 20:02:53–20:03:05 同一会话 12 秒内连撞 3 条），此前 6 天为 0；同日 21:01 ZAS 预检探针对该通道的直连应答为 `HTTP 401` / `invalid api key (2049)`。修复前（`8747fd6`）的 `DB_HARD_QUOTA_RE` 不含 `401` / `2049` / `auth_failed` / `authentication failed` / `invalid api key` / `provider_not_configured` 任一标记，这类失败只拿到 3 分钟瞬态冷却，失效通道继续留在 L1（5h 临期）优先池里被反复派到。
- **根因**：被动冷却正则只覆盖 `2056|2062|1005|1310` 与 `quota` / `exhausted` / `balance` 等配额类标记，未把第三方 Provider 的鉴权失败（HTTP 401、`invalid api key (2049)`）纳入冷却状态机。
- **跨后端通用不变量**：`hmcode_ctl.mjs` 的 `DB_HARD_QUOTA_RE` 与失败回调必须覆盖独立状态码 `401` / `2049`（按词边界匹配，如 `\b401\b|\b2049\b`；裸数字写法会把 `1401 tokens over limit`、`after 2049ms`、request_id 里的数字误判成鉴权失败）以及 `auth_failed` / `authentication failed` / `invalid api key` / `provider_not_configured`，并给予 **2 小时**鉴权冷却，严禁反复白撞死 Key；已移除失效的 MiniMax 通道（`provider-placeholder-1/DeepSeek-Flash`），不得出现在任何活跃梯队、`pausedPools` 或 ZAS 探针中；通道移除后 `dispatch_audit.mjs` 的实时采集必须给它标 `active: false`，`expiring_5h_window_underutilized` 不得对已移除的通道误报；这条告警只以 `active` 为闸，不得用 `turns > 0` 之类的门槛代替（仍在活动却零轮的池是最该报的情况），没有实时数据（缺库、探针失败、采集抛错）一律按 `active: false`。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M15_noDeadMiniMaxAndAuth401Cooldown`（工作日高峰 / 非高峰 / 周末 ×（无冷却 / 带陈旧 MiniMax 冷却键）共六个梯队，断言每个梯队非空且含活池、`ladder` 与 `pausedPools` 均无 `ffdd1465` / `DeepSeek-Flash`；巡检的池检查判「不是成员」、实时采集确实探到库（`source: live`）并标了 `active: false`、纯函数在 `active: false` 时静默而无标志的活动池无论有无轮次都照报；且 `DB_HARD_QUOTA_RE` 命中 `Provider authentication failed.` 与 `invalid api key (2049)`）。

## M16 — 日清免费池（DevEco / OpenRouter）必须排在周包（BigModel GLM-5.4）之前 + DevEco 跨进程错峰与 20s 轻冷却

- **真实事故现象（E1 数据）**：2026-12-19 全天免费日清 DevEco 仅烧 90.6M（0 次总量配额错，仅撞 21 次新建会话频限），同期周包 BigModel GLM-5.4 烧了 10.07 亿、SubQ 烧了 6.13 亿；原因包括 `hmcode` 内部把周包 GLM-5.4 排在日清免费 OpenRouter（08:00 清零）之前，且 `deveco_ctl` 撞一次新建会话频限就被拉黑整整 120s。
- **根因**：优先级未严格按过期周期（日清 > 周包 > 无限兜底）排序；`deveco_ctl` 缺少跨进程启动错峰且把新建会话短突发限流按 120s 重冷却处理。
- **跨后端通用不变量**：① 严格按过期周期分层：**日清免费（DevEco → OpenRouter 2k/天 → WorkBuddy 免费） > 周包（BigModel GLM-5.4） > 无限兜底（SubQ）**；② `deveco_ctl.mjs` 必须自带跨进程启动错峰（`deveco_stagger.mjs`）+ `"New session request rate exceeded"` 6s 退避重试 1 次 + 轻冷却 ≤25s（严禁拉黑 120s）；③ 不需要 `hmcode.app` UI 审批的多步并发工作流优先走 `antigravity-workflow-lite`（`dwf-lite`）或 `hmcode` DWF `world.run` 吃 DevEco 日免。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M16_dailyFreeBeforeWeeklyGlmAndDevecoStagger`（断言非高峰 OpenRouter 未冷却时排在 GLM-5.4 之前、DevEco 新建会话频限暂停 ≤25s、`deveco_ctl.mjs` ≤500 行）。

## M17 — 华为 DevEco 同目录多种子池 Round-Robin `--fork` 并发架构（省掉「新建会话」这一步，但绕不开限流 + 严禁跨目录复用防挂死）

- **真实事故现象（E1 数据）**：多路并发 `deveco_ctl.mjs run` 从同一 `--cwd` 同时新建会话时撞 `"New session request rate exceeded"`；反过来，跨目录 `-s <别的目录的种子>` 会让 `deveco` 答完后不退出、不再输出 stdout（3 次 180 秒超时）。**同目录 `--fork` 同样会被这条限流拒**（以下数字引自任务书与基线目录 `~/.zcode/sa-work/backups/ard-m17-baseline-20261220/`）：2026-12-20 12:32:06 一轮 4 路（发令前 8 秒内别的任务刚建过 2 个会话）→ 2 路被拒；12:41:14 一轮 4 路（发令前 65 秒内全账号只建过 1 个）→ 4/4；基线 `exp2-four-forks-same-seed` 四路里 2 路 `exit=1`、`exp3-four-forks-different-parents` 四路里 1 路 `exit=1`，报错体都是 `{"type":"error",… "New session request rate exceeded. Please retry later or set up a custom model."}`。早先「同毫秒并发 2 路 ~9s 成功、0 次限流」那一次在基线目录里找不到原始记录，**数字未核**，不再引用。
- **根因**：新建会话限流是**账号级滑动窗口**，看的是发令前十几秒到一分钟内全账号新建了多少会话（本机别的任务共用同一个账号）。同目录 `--fork` 省掉的只是「新建会话」这一步的排队，`--fork` 本身仍受同一窗口约束；走 fork 时跳过 4s 启动错峰（`skipStagger`）会让同一批被拒的概率更高，只能靠 6 秒重试兜底。跨目录会挂是实测现象，**原因是推测（E3）**：库里子会话沿用种子的目录（F1），据此推测跨目录 fork 破坏了会话的目录上下文——没有拿到日志字段佐证。`-s <seed>` 不带 `--fork` 是续写：不建新会话，但同样可能被这条限流拒（12:42:19 `run=example01` 一例，`session.id` 就是种子本身），且会把任务轮写进种子。此前无按 `cwd` 分桶的种子池，并发只能各自新建会话撞限流。
- **启动碰撞 F8（E1，2026-12-20；roundA 只有一路成功的根因，与种子池、限流、控制器参数都无关）**：多个 deveco CLI 实例在同一几毫秒内启动时，只有最先到的能完成初始化；其余的在打开会话库 `~/.local/share/deveco/deveco-stable.db`（SQLite，WAL）这一步失败后 exit 1——stdout 全空、没有建会话、deveco.log 一行不写，原因只印在 stderr。系统日志（`/usr/bin/log show --predicate 'process == "deveco.exe" AND subsystem == "com.apple.libsqlite3"'`）2026-12-20 15:10:14.931–14.933：`deveco.exe[69379]`、`[69375]`、`[69376]` 各有一条 `database is locked in "PRAGMA journal_mode = WAL;"`，之后这三个进程再无任何记录；`deveco.exe[69377]` 没有这一条、继续往下走，它就是唯一成功的那一路。14:31:32.702–.705 那一轮同样：37458 / 37459 / 37461 被锁，37460 成功。四个实例到达开库时刻的跨度：失败的两轮是 2–3 毫秒，成功的两轮是 13–26 毫秒。当天控制器 4 路共 7 轮：2 轮各死 3 路，5 轮全过。失败时账号是安静的（发令前 65 秒全账号 0 个新建会话），deveco.log 里 0 次限流拒绝。确定性复现（不碰线上数据）：对库文件持有 SQLite PENDING 字节（偏移 `0x40000000`，1 字节）的排他建议锁——只锁不写——再启动 CLI，得到 exit=1、stdout 0 字节、stderr 57 字节：`Error: Unexpected error`、空行、`database is locked`；系统日志里同一个进程记的也是 `database is locked in "PRAGMA journal_mode = WAL;"`。沿真实路径复现：`$HOME/.zcode/sa-work/scripts/ard-m17v2-inject.py` 对线上库持锁 3.5 秒并启动一路 `deveco_ctl.mjs run`（readonly，`/tmp/deveco-conc-exp`，事先确认没有别的 deveco 进程在跑），改前的控制器输出 `ok:false`、`path:"fork"`、`attempts:1`、`firstError:"empty_stdout"`、`exitCode:1`，建了 0 个会话（证据目录 `$HOME/.zcode/sa-work/evidence/ard-m17v2-v1-a/inject0-manual`）。控制器此前一直报不出原因：失败时输出 `error: parsed.error || raw.stderr.slice(0, 300)`，而 `parseDevecoNdjson` 对空 stdout 给的是 `empty_stdout`，子进程的 stderr 整段被丢弃。种子池与 Round-Robin 本身工作正常（7 轮里成功的 5 轮都是 4/4、两颗种子各用 2 次、子会话都在目标目录）；缺的是控制器对这一种启动失败的处理——把 stderr 露出来，并在确认「还没建会话」时带抖动地原样重试（不变量 10）。**「4/4 同毫秒并发」成立需要三个条件**：① 发令前账号安静（最近一次新建会话在几十秒以前，账号级滑动窗口里没有别的任务刚建过会话）；② 种子是同一个 realpath 目录桶里的干净 1 轮种子；③ CLI 启动碰撞由重试兜住——被撞上的那几路会晚 2 到 5 秒（第一次等 1 秒 + 0–999ms 抖动，再撞一次多等 2 秒 + 抖动），不会丢任务。
- **跨后端通用不变量**：
  1. **严格分桶 + 目录逐字一致**：`deveco_seed_pool.mjs` 以归一化 `realpath(cwd)` 严格分桶（`normalizeSeedCwd` 用 `fs.realpathSync`，失败退回 `path.resolve`），`pickNextSeed` 绝不返回其他 `cwd` 的种子；`run` 传给 deveco 的 `--dir` 与 `spawn.cwd` 用同一个归一化结果，fork 请求的目录与种子创建时逐字一致（锁名同样按 realpath 归一，同一个池的软链写法不会各拿各的锁）。
  2. **锁不抢活人**：每次读-改-写都套原子 mkdir 目录锁（owner 令牌带 pid 与进程启动时刻，见第 13 条）；陈旧锁 20 秒回收、等锁 30 秒（必须大于前者，否则第一个等待者刚清掉陈旧锁就先撞 `lock_timeout`）；**owner 进程还活着的锁不抢**（被暂停、机器休眠、负载高都不抢，最多等到超时抛错），owner 已死的锁立刻回收；写 owner 用独占创建，写不上就不进临界区。
  3. **轮转与上限**：桶内 Round-Robin 轮转（`cursor = (index + 1) % seeds.length`），每次取用 `uses +1`；注册按 `id` 去重、记录 `lastCreatedAtMs`、**硬上限 8**（状态文件写多大都不认，满了挤掉最旧的一颗且游标不跳不重）；池文件读不出来时原文件改名留档成 `<pool>.corrupt.<ts>.<pid>` 再按空池继续，绝不静默覆盖。
  4. **默认全 mode 走 fork 池**：除了 `--resume` / `--continue` / `--no-fork-pool`，所有 mode（`readonly` / `inspect` / `none` / `text` / `edit` / `yolo`）默认从同 cwd 种子池取种子走 `-s <seed> --fork`；`--fork-pool` 继续接受、传了也不报错，但不再是前提。依据是 2026-12-20 的 yolo 探针：发令时账号安静（最近一次新建会话在 943.4 秒前），`run --mode yolo --fork-pool` 从 plan 态种子 `…0v0pJU` fork 出的子会话 `ses_example_seed_0001` 在目标目录的会话清单里、真的建出了文件（内容 OK）、回复 `DONE`、attempts 1，种子轮次发令前后都是 7 轮 / 4 轮没变（种子没被写脏）。
  5. **入池有机器校验**：`seed-add` 与 `seed-warm` 登记前只读查会话库（系统 `sqlite3 -readonly`，绝不写库），要求「在库、恰好 1 个 user 轮、0 个工具调用、`directory` 等于桶键」，`seed-warm` 另要求回复就是 `OK`；查不了、不在库、多轮、带工具调用、目录不符一律拒绝（fail-closed，非 0 退出）。`--resume` 命中池内 id 时先把它驱逐（续写会把种子写脏）。`--continue`（`-c`）续写的是同目录、没有 parent、`time_updated` 最新的那个会话（deveco 0.3.1 的 `run -c` 原文是 `session.list().find(s => !s.parentID)`，列表按 `time_updated` 倒序；刚暖完种子时最新的那一颗就是种子），开跑前按同一口径只读查库，它在池里就先驱逐；此外凡没走 fork 的一路，跑完再看一眼，本次写过的 `sessionId` 若还在池里就驱逐（`evictReason: "dirtied"`）。取种子时不查库（池里两颗任务书点名的种子带续写实验留下的轮次，实测仍被照常 fork），所以「干净」只在入池时把过关。真实任务会话永远不会被登记进池；`seed-evict <ses_...>` 是人工清理入口。
  6. **一次 fork 尝试之后只有三种情况动种子**：`dead`（stdout 的 error 或 stderr 里带 session 语义的 not found / does not exist）→ 驱逐并**只回退一次**到普通新建会话；`stalled`（静默判死且没答完）→ 驱逐并回退一次；`hung`（答完了但到时限还不退出）→ 回答照收（`lingered: true`）、种子驱逐、不回退。普通超时、限流、其它失败与种子无关，不动种子。`isDeadSeedError` 只认「会话本身不存在」：deveco 0.3.1 对 `-s <不存在的会话>` 的原话是 stderr 一行 `Session not found` 后 exit 1（stdout 全空）；正则要求 `session`（后面可带 id）直接跟着 `not found` / `does not exist`，或 `invalid` / `no such` / `unknown session`。`session file|directory|index does not exist`、`PTY session not found`、裸的 `does not exist`（文件/模型不存在）、限流、5xx 都不算，免得把健康种子当死的驱逐、多跑一次回退的新建会话。
  7. **种子池只是加速器**：取种子、驱逐任何一步抛错（池目录不可写、锁超时、磁盘满…）都降级成普通新建会话并在 stderr 留警告，不让它成为派单的单点故障；参数（含非法 `--mode`）先校验再取种子，没跑成的运行不消耗轮转。
  8. **限流兜底不变、可观测性补齐**：限流仍是「等 6 秒原样重试一次」，但重试不再跳过启动错峰；`run` 的输出带 `seedId` / `path`（`new`|`resume`|`fork`|`fallback`）/ `attempts` / `firstError` / `startupRetried` / `evicted` / `evictReason` / `rateLimitRetried` / `lingered` / `exitCode` / `signal` / `forced`，失败时另带 `stderrTail`，fork 这一路走得怎么样不用靠池文件反推。「0 次限流」仍要另按时间窗数 `~/.local/share/deveco/log/deveco.log`，输出字段只证明本进程重试过没有。
  9. `buildDevecoCliArgs` 只在 `session && fork` 同时给出时输出 `-s <sid> --fork`；`deveco_ctl.mjs` ≤500 行、`deveco_seed_pool.mjs` ≤180 行都有自检守着（只读查会话库的三件套 `DEVECO_SESSION_DB` / `verifyCleanSeed` / `latestContinuedSessionId` 为此挪到了同目录的 `deveco_sessiondb.mjs`，`deveco_ctl.mjs` 原样再导出）。
  10. **启动碰撞重试（F8）**：控制器用纯函数 `isStartupDbCollision({ timedOut, parsed, stdout, stderr })` 认这种失败，四条同时成立才算——没超时、`parsed.ok` 不为真、stdout 去首尾空白后为空、stderr 含 `database is locked`。成立且 `startupRetried < 2` 时：`startupRetried +1`、往 stderr 写一行说明、等「`1000 × startupRetried` 再加 0–999ms 随机抖动」后 `continue`——用的是同一份 `cliArgs`、同一颗种子，不重新取种子、不加 `uses`、不驱逐、不回退（CLI 死在开库这一步，还没建任何会话，原样重试不会多建会话）。这一分支排在限流重试与死种子回退之前，那两条路径不变。`firstError` 为 `empty_stdout` 且发生碰撞时改记 `startup_db_locked`；失败输出带 `stderrTail`（去 ANSI 转义、压成一行、取最后 300 字，像密钥的片段替换成 `***`），成功时不带。机制上的佐证（二进制字符串原文，`@deveco-code-darwin-arm64/bin/deveco` 0.3.1-stable）：连接上的第一条语句是 `PRAGMA journal_mode = WAL;`，排在 `PRAGMA busy_timeout = 5000` 之前，撞上就立刻失败、不重试。
  11. **停不掉的子进程不许把 run 挂死**：`deveco` 命令是 node 包装器再拉起真正的二进制；包装器只转发 SIGINT / SIGTERM / SIGHUP，自己被 SIGKILL 时来不及转发，孙进程会留下来一直占着 stdout/stderr 管道，`'close'` 永不触发。改前 `runDevecoAsync` 只对直接子进程发一次 SIGTERM、Promise 只在 `'close'` 上落定，桩不理 SIGTERM 时 20 秒后仍未返回（2026-12-20 实测）。现在判停后先对直接子进程 SIGTERM，`killGraceMs`（10 秒）后按父子关系收齐后代、从深到浅 SIGKILL 整棵树（先收再杀：父进程一死子进程就被过继给 launchd，再按 ppid 找不到），`forceResolveMs`（30 秒）仍不落定就强制落定并带 `forced: true`；结果只落定一次。
  12. **只读查库要能打开被干净关闭的 WAL 库**：WAL 库干净关闭后 `-wal` / `-shm` 会被删，`sqlite3 -readonly` 这时建不了 `-shm`、开不了库（`Error: in prepare, unable to open database file (14)`，2026-12-20 在临时库上实测）。`verifyCleanSeed` / `latestContinuedSessionId` 在没有 `-shm` 且 `-wal` 不存在或为 0 字节时改用 `file:<db>?immutable=1`（不锁、不读 WAL，此刻也没有写者）；有 `-shm` 或非空 `-wal` 时仍走 `-readonly`，WAL 里的新会话才读得到。「库打不开」报 `db_query_failed`，与「种子脏」（`not_one_turn` / `tool_use`）分开报。
  13. **锁的 owner 令牌带进程启动时刻**：`"<pid>.<startSec>.<rand>"`（`startSec` 由 `ps -o etime=` 反推，持有者与检查者取的是同一个量，机器休眠也不会算歪）。pid 还在但启动时刻对不上 = 这个 pid 已被别的进程复用（持有者崩溃后 pid 绕回一圈），按死锁回收，不再把整池堵到那个进程退出；owner 真活着（SIGSTOP、机器休眠、负载高）仍一律不抢，`ps` 至多每秒问一次。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M17_devecoSeedForkPool`（同 `cwd` 3 种子轮转 `s1,s2,s3,s1` 且 `uses` 为 `2,1,1`、跨 `cwd` 返回 `null`、`evictSeed` 后连续两次取到 `s3,s1`、满 8 再登记挤掉最旧、4 进程并发各取 25 次每颗恰 25 次、`-s ... --fork` 只在 `session && fork` 时出现、`readonly` 与 `yolo` 默认都走 fork 池而 `--no-fork-pool` / `--resume` / `--continue` 不走、`judgeSeedAttempt` 对 dead（stdout 与 stderr 两种）/ 限流 / 模型不存在 / stalled / 普通超时的处置、两份文件的行数上限）；`deveco_ctl.mjs self-test` 另有 `seed_pool_round_robin_cwd_isolation_and_evict`、`fork_args_only_when_session_and_fork`、`seed_attempt_judge_touches_seed_only_for_dead_stalled_hung`（死种子正则 8 真 9 假）、`fork_pool_eligible_all_modes_unless_resume_continue_or_opted_out`、`clean_seed_verification_fail_closed`、`wal_db_without_shm_or_wal_still_verifiable`、`lock_live_owner_not_preempted_dead_owner_recovered`、`lock_with_reused_pid_is_recovered_not_held_hostage`、`startup_db_collision_retried_as_is_same_seed`、`startup_db_collision_gives_up_after_two_retries_with_stderr_tail`、`other_empty_stdout_failure_is_not_retried`、`startup_db_collision_needs_all_four_conditions`、`stderr_tail_strips_ansi_masks_secrets`、`session_written_by_non_fork_run_is_evicted`、`latest_continued_session_follows_cli_continue_rule`、`unstoppable_child_sigkilled_whole_tree_then_forced_resolve`、`seed_pool_under_180_lines`。启动碰撞那几条走真实的 `deveco_ctl.mjs run`，但 `DEVECO_CLI_BIN` 指向临时桩、池 / 状态文件 / 错峰戳全在临时目录：不调真实 CLI、不碰真实池与真实会话库。

## M18 — hmcode 换号防并发撞车（switch-on-quit 单实例清场 + launch-app.sh macOS Bash 3.2 空数组保护）

- **真实事故现象（E1 数据）**：2026-12-20 12:31，`hmcode` 退出时两个 watcher 在同一秒各自执行 `switch-bigplan-login.py apply`：`daemonize_and_run()` 只 `os.unlink(STATE)` 却未停掉已在等待的旧 `switch-on-quit.py` watcher，一个孤儿 `account1` watcher 与新拉起的 `account2` watcher 同秒争用 macOS Keychain，两条 apply 双双失败——`SecKeychainItemModifyContent: The specified item already exists` 且凭据不配套（账号与凭据串台）。
- **根因 1（换号撞车）**：`switch-on-quit.py` 缺少单实例保证。再次挂 watcher 时只删 `STATE` 文件、没有终止同 `app` 的旧 watcher 进程，`STATE` 只是「最近一次」的指针而非互斥锁，旧 watcher 仍存活时新 watcher 会与之并发 apply。
- **根因 2（Bash 3.2 空数组）**：`launch-app.sh` 在 `set -euo pipefail` 下裸写 `env "${UNSET_ARGS[@]}" /usr/bin/open -a "$BUNDLE"`；当没有任何 `ZCODE_*` 环境变量时 `UNSET_ARGS` 为空数组，macOS `/bin/bash`（Bash 3.2）在 `set -u` 下展开空数组直接报 `UNSET_ARGS[@]: unbound variable` 崩溃（Bash 4.4+ 才修好空数组展开）。
- **跨后端通用不变量**：
  1. `switch-on-quit.py` 必须提供 `terminate_existing_watchers(app) -> list[int]`：先读 `read_state()`，若其 `pid` 为 int 且 `!= os.getpid()`、进程存活、且 `app` 为空或与本 `app` 相同则纳入清理；再扫 `ps -axo pid=,command=` 找出其他 `switch-on-quit.py --app <app>` 进程（含 --app=<app> 写法；排除自身、父进程、`--status` / `--cancel`）；调用 `terminate(stale, f"stale-watcher({app})", grace=5)` 清场。该函数必须在 `daemonize_and_run()` 最开头、`os.unlink(STATE)` 之前调用，并在 `main()` 直连 `watcher(...)` 之前也调用——任何新 watcher 起来前先保证同一 `app` 只剩这一路。
  2. `launch-app.sh` 展开 `"${UNSET_ARGS[@]}"` 前必须先用 `[ "${#UNSET_ARGS[@]}" -gt 0 ]` 判空，数组为空时走不带 `env` 的 `open -a "$BUNDLE"` 分支；严禁出现无保护的裸 `env "${UNSET_ARGS[@]}"` 行，确保 macOS 系统 Bash 3.2 + `set -euo pipefail` 下不炸。
  3. 语法校验一律 `python3 -m py_compile` / `bash -n`，绝不真实启动 `hmcode`；不触碰、不打印任何 Keychain secret 或凭据。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M18_hmcodeSwitchSingletonAndBash32Guard`（脚本只做 `py_compile` 与 AST 解析，不导入、不执行）。`switch-on-quit.py` 四组断言：① `py_compile` 通过（文件不存在即不过）；② AST 里定义了 `terminate_existing_watchers`，且它在 `daemonize_and_run` 中位于 `os.unlink(STATE)` 之前、在 `main` 中位于 `watcher(...)` 之前；③ 从 AST 取出 `watcher_pids_for_app` 里 `re.compile` 的 `--app` 匹配正则（f-string），对固定命令行实跑：`--app=zcode`、`--app zcode --restart`、`--app=zcode --restart` 必须命中，`--app zcode2`、`--app hmcode` 必须不命中——把正则改回只认空格写法、或去掉 app 名后的结尾边界，即变红；④ 调用结构：`terminate_existing_watchers` 体内必须有 `read_state` / `state.get("pid")` / `state.get("app")` / `pid_alive` / `os.getpid` / `watcher_pids_for_app` / `terminate` 调用，`watcher_pids_for_app` 体内必须有 `os.getpid` / `os.getppid` / `re.search`，其 `subprocess.run` 的参数列表必须是 `["ps", "-axo", "pid=,command="]`。③ 是行为断言；④ 只是调用结构断言，抓不到「调用都在、条件被改」的回归（例如去掉对自身 pid 的排除）。清场行为的端到端验证在仓库外探针 `~/.zcode/sa-work/scripts/ard_m18_singleton_probe.py`，不进 self-test。`launch-app.sh`：`bash -n` 通过、`${#UNSET_ARGS[@]}` 判空保护存在且位于第一次展开之前、每个 `"${UNSET_ARGS[@]}"` 展开都在判空的 THEN 分支里（即无无保护裸 `env "${UNSET_ARGS[@]}"` 行）。

## M19 — OpenRouter 上游 400 DEGRADED/Provider returned error 单模型冷却 + AiSdkModelAdapterError attribution 解析

- **真实事故现象（E1 数据）**：事故窗口 2026-12-20 08:10–12:59（用户给定）。OpenRouter 两把 key 下的 `nvidia/nemotron-3-ultra-550b-a55b:free` 被反复派到、反复吃到上游 HTTP 400。台账取证（`sqlite3 -readonly ~/.zcode/cli/db/db.sqlite`，`message` 表尾部 30000 行、`time_created ≥ 2026-12-20 00:00 BJT`，assistant 行且 `error.name = AiSdkModelAdapterError`；取证时刻 2026-12-20 13:53:49 BJT）：`error.data.message = "Provider returned error"` / `error.data.code = "invalid_model_request"` 共 **15 行**——key `openrouter-provider-1` 7 行（08:10:40–13:49:17），key `openrouter-provider-2` 8 行（08:51:48–13:49:37）；落在事故窗口内的是 12 行（两把 key 各 6 行，分别止于 12:53:20 / 12:51:13）。取证期间仍在增长（13:49:00 首次查询为 13 行）；现版 `hmcode_ctl.mjs` 最晚 13:02 已在盘上（快照 `ard-m18-m19-20261220-pre/hmcode_ctl.mjs` 与现文件 diff 为空，该快照 mtime 为 13:02），其后 13:18:33 / 13:49:17 / 13:49:37 三行是否经过 hmcode 派发链路：未取证。证据分两层，不许混写：
  - **台账记录（第一层，上述数字的出处）**：`error.data.attribution` = `source: provider` / `reason: invalid_request` / `errorPhase: stream` / `exceptionKind: provider_business` / `providerKind: openai-compatible` / `transport: sse` / `statusCode: 400` / `providerErrorCode: "400"` / `retryable: false`，加 `providerId`（上列两个 UUID 之一）/ `modelId: nvidia/nemotron-3-ultra-550b-a55b:free`。顶层 `providerId` / `modelId`（小写 d）有值且与 attribution 相同；顶层 `providerID` / `modelID`（大写 ID）为 NULL，这两个键在行里不存在。
  - **上游原话（第二层，不在台账里）**：这 15 行的 `data` 里 `DEGRADED` 与 `cannot be invoked` 的命中数均为 0。NVIDIA NIM 的原话只在 OpenRouter 的 raw 应答里——主会话 2026-12-20 13:16 的 ZAS 预检探针（两把 key 相同；引自任务书，编写本节时未复跑）：`HTTP 400 {"error":{"message":"Provider returned error","code":400,"metadata":{"raw":"{\"status\":400,\"title\":\"Bad Request\",\"detail\":\"Function id '00000000-0000-0000-0000-000000000001': DEGRADED function cannot be invoked\"}","provider_name":…`。
- **根因 1（被动冷却漏判——harvest 此前跳过 `AiSdkModelAdapterError` 行的真实位置）**：修复前（git HEAD `8747fd6` 的 `hmcode_ctl.mjs` 第 246 行）`DB_HARD_QUOTA_RE` 只含 `2056|2062|1005|用量上限|余额不足|Start Plan 余额|1310|no longer available|model_deprecated|ModelDeprecated|quota|exhausted|insufficient|balance|free-models-per-day|per-day`，缺 `Provider returned error` / `invalid_model_request` / `DEGRADED function cannot be invoked` 三个标记。harvest 把这类行读成 `err = "Provider returned error"`（HEAD 第 289 行取 `error.data.message`），到 HEAD 第 296 行 `!DB_HARD_QUOTA_RE.test(rec.err)` 必被 `continue` 掉：一个冷却都不写，模型原样留在梯队里。卡点不在标识——这 15 行顶层 `providerId` / `modelId` 有值，HEAD 第 284–286 行取得到。
- **根因 2（派发侧不 failover）**：修复前 `QUOTA_OR_TRANSIENT_ERROR_RE`（HEAD 第 1318 行）同样缺这些标记。`queryMessagesAfterSeq` 把 `error` 对象 `json.dumps` 成字符串交给 `classifyPostSendOutcome`，正则不中就落到 `ASSISTANT_ERROR` / `retryable: false`：失败记录以 `retryable` 为前提（HEAD 第 2673 行 `verdict.retryable`），于是不进 `recordPoolOutcome`，随后 `if (!verdict.retryable)` 以退出码 12 结束（HEAD 第 2679 行）——不换池、不落冷却。
- **根因 3（标识只认顶层，加固项）**：修复前 harvest 只读 `d.providerId || d.providerID` / `d.modelId || d.modelID`，顶层缺任一就 `continue`，从不看 `error.data.attribution`。这次事故的 15 行没卡在这里（见根因 1），但 `AiSdkModelAdapterError` 的归属信息确实写在 `error.data.attribution` 里、大写 `providerID` / `modelID` 为 NULL；现版把 attribution 接成第三顺位回退，堵的是「顶层没有标识、只有 attribution」的形状。
- **跨后端通用不变量**：
  1. **上游 400 不等于「请求写错、重试无用」**：OpenRouter 免费 NVIDIA（NIM）会以 HTTP 400 + `Provider returned error` / `invalid_model_request` 报单模型降级（NIM 侧 `exceptionKind: provider_business`，原话 `DEGRADED function cannot be invoked`）。`hmcode_ctl.mjs` 的 `DB_HARD_QUOTA_RE` 与 `QUOTA_OR_TRANSIENT_ERROR_RE` 都必须含 `Provider returned error` / `invalid_model_request` / `DEGRADED function cannot be invoked`；后者另含 `provider_business`（现版 `DB_HARD_QUOTA_RE` 不含该字面量：被动路径的错误串由 `error.data.message | error.data.code | error.message` 拼成，靠前两个标记命中）。
  2. **冷却粒度是模型，不是 key**：这类错误只冷 `providerId/modelId` 这一个键，严禁级联同 key 的健康兄弟模型（如 `openrouter-provider-1/nvidia/nemotron-3.5-super-vl:free`）；只有 OpenRouter 日池类（`free-models-per-day` / `per-day`）才级联整把 key 的全部免费模型。时长 30 分钟：被动回收（`harvestRecentDbQuotaCooldowns`）为 `time.completed + 30min`、`pausedType: "db_passive_quota"`；派发侧实时记录（`recordPoolOutcome`）为 `Date.now() + 30min`、`pausedType: "quota_exhausted"`。单模型上游错误不得升级成整 key / 整通道暂停（同 M04）。
  3. **标识取值三级回退**：`providerId` → `providerID` → `error.data.attribution.providerId`（`modelId` 同理）；`AiSdkModelAdapterError` 行的错误文本取 `error.data.message | error.data.code | error.message`。顶层没有标识时必须落到 attribution，不许把行直接丢掉。
  4. **派发侧判可重试并换池**：`classifyPostSendOutcome` 对带上述标记的 assistant 错误必须判 `PROVIDER_OR_QUOTA_ERROR` / `retryable: true`，经 `shouldRecordPoolFailure` → `recordPoolOutcome` 落冷却后继续下一个候选；严禁判成 `ASSISTANT_ERROR` / `retryable: false` 以退出码 12 卡死在同一个模型上。
  5. **两层证据分开报**：台账记录（`error.data`，E1）与上游原话（OpenRouter raw 应答里的 NIM `detail`）是两层，NIM 原话不在台账里；报原因只引原始字段，拿不到原话就写「未取证」，不从现象反推。
- **对应自动化回归单测**：`dispatch_mistake_tests.mjs` 的 `M19_openRouterDegraded400AndAttributionHarvest`（从 `hmcode_ctl.mjs` 导入 `classifyPostSendOutcome`、`harvestRecentDbQuotaCooldowns`、`DB_HARD_QUOTA_RE`、`QUOTA_OR_TRANSIENT_ERROR_RE`：① `classifyPostSendOutcome` 对 `AiSdkModelAdapterError` 的 `Provider returned error` / `invalid_model_request` / `provider_business` / `DEGRADED function cannot be invoked` 判 `PROVIDER_OR_QUOTA_ERROR` 且 `retryable: true`；② 临时 SQLite 里放一行 `AiSdkModelAdapterError`（顶层 `providerID` / `modelID` 为 null，`openrouter-provider-1/nvidia/nemotron-3-ultra-550b-a55b:free` 的标识在 `error.data.attribution` 里），断言只冷却这一个模型、不连坐 `openrouter-provider-1/nvidia/nemotron-3.5-super-vl:free`；回归只读临时 SQLite 与导入的正则/纯函数，不碰真台账、不打 OpenRouter）。

## M20 — switch-on-quit.py 的 STATE pid 必须排除 bool 且核对 live `ps` 命令行

- **现象／根因**：`pid` 来自盘上 `STATE` 文件；Python 里 `bool` 是 `int` 子类，`true` 会被当成 `pid=1`；macOS PID 会回绕，旧号可能已被别的进程复用，仅凭号 kill 会误杀。
- **不变量**：`not isinstance(pid, bool)` 必须在 `isinstance(pid, int)` 之后；杀 `STATE` pid 前先用 `ps -o command= -p <pid>` 取实时命令行，必须含 `switch-on-quit.py` 才进 `stale`，否则跳过。
- **回归**：`M20_switchOnQuitPidCmdlineGuard`（临时 pycache 前缀下 `py_compile` + 源码顺序断言，不执行脚本）。

## M21 — sensitive-file-guard 是「路径守卫」，不是正文扫描器

- **现象／根因**：把源码正文里的 `process.env.API` / `lane.key` 当密钥泄露拦截，会误伤正常写代码与 grep。
- **不变量**：`file_path` 类键用带锚点路径正则（`.env` / `local_config.py` / `auth.json` / 私钥后缀）拦截；`content` / `new_string` 等正文键一律跳过；Bash 命令里读密钥（`$(cat ~/.env)`）仍拦，但普通 grep 源码符号放行。
- **回归**：`M21_sensitiveFileGuardPathOnly`（合成 stdin JSON，5 组：2/2/2/0/0；不碰真实文件）。

## M22 — Start Plan 3008 是硬配额，个人套餐与 Start Plan 必须分账审计

- **现象／根因**：`3008` / `进行中的请求过多` / `Start Plan is busy` 曾被当成普通工具错误，既不冷却也不分账。
- **不变量**：`DB_HARD_QUOTA_RE`（被动）与 `QUOTA_OR_TRANSIENT_ERROR_RE`（实时）都须含这三个标记；审计把 `account:bigmodel-individual-coding-plan` 与 `account:bigmodel-start-plan` 记成两行（`bigmodelPersonal` / `bigmodelStartPlan`），不混算。
- **回归**：`M22_startPlan3008CooldownAndBigModelAudit`（导入两条正则 + 审计源码断言）。

## M23 — 审计只认真实工具错误，不认正常 Read／散文里的 `invalid_ripgrep_json`

- **现象／根因**：早先按散文子串聚类，把「文档提到 Invalid ripgrep JSON output」也算成跨会话故障，淹没真实告警。
- **不变量**：只收 `type=="tool"` 且 `status=="error"`（正文取 `state.error`，其次 `state.output`）或失败 shell 行；普通 Read 成功回显与助手散文必须静默。
- **回归**：`M23_auditRealErrorOnlyNoProseFalsePositive`（临时 SQLite 三行：1 真错 + 2 散文噪声，断言只产出 1 个聚类）。

## M24 — 提示词显式禁 workflow 即透传 `--no-workflow`；模型梯队与文档护栏

- **现象／根因**：`core` 档默认保留 `/workflow` DWF 开销；用户已明说「不要启动 workflow」时仍套 DWF，白烧 token。
- **不变量**：`!requireDwf && !workflowFlag` 且提示词命中 `do not invoke/use/start createworkflow|dynamic-workflow|/workflow` 或 `不要启动\s*\/?workflow` 时，`buildHmcodeRunArgs` 自动加 `--no-workflow`（普通提示词不受影响）；zcode 文档写清 Bash 跑 `zsh`、仓库代码用共享 `.venv/bin/python`；L2 永久禁用 `z-ai/glm-5.3:free`，不得当备胎。OpenRouter 梯队 1M 优先（`ultra` → `super-vl` → `flint-v1.1`）见 M25，避免与 M24 冲突。
- **回归**：`M24_noWorkflowPromptGuardAndDocGuardrails`（纯函数 + 三份源码断言，零网络）。


---

## M25 — 不同模型上下文窗口必须显式配置 `properties.contextWindow` 触发精准自动压缩 + 1M 优先于 256K

- **现象／根因**：2026-12-20 21:49 `sess_example_01` 在 `recursive/flint-v1.1:free`（真实上限 262,144）上被打到 262,674 tokens 触发 HTTP 400；而 hmcode `policy.js` 的 `DEFAULT_COMPACT_CONTEXT_WINDOW=200K` 默认值与模型真实窗口不符——1M 模型（`nemotron-3-ultra` / `nemotron-3.5-super-vl`）会在 ~166K 过早压缩，256K 的 `flint-v1.1` 却来不及压缩。根因是 `provider_config.json` 未对模型显式声明 `properties.contextWindow`，hmcode 只能按默认 200K 推算压缩阈值。
- **跨后端不变量**：
  - 严格 Zod schema：`config.providerConfigRules` 只允许 `["providerRules"]`，**禁止** `modelRules` 等未识别键；模型规则只能放在 `config.modelConfigRules.providerModelRules`，形状为 `{ modelId, config: { enabled: true, properties: { contextWindow: <int> } }, providerId }`（参照 `bailian-token-plan-latest` 已有条目）。
  - OpenRouter Key 1（`openrouter-provider-1-…`）与 Key 2（`openrouter-provider-2-…`）的所有活动模型都必须 `enabled:true` 且精确 `contextWindow`：`ultra=1000000`、`super-vl=1000000`（有效自动压缩 ~955K）、`flint-v1.1=220000`（安全余量，`220,000 − 21,000 − 13,000 = 186,000` 提前压缩，早于 262,144 的 HTTP 400）。
  - `opencode-responses` / `a0abb28d-…` 的 `subq-savant-1.4-free` 与 `deepseek-v4.1-flash` 显式 `contextWindow:1000000`，保留既有 `optionSpecs` 不动。
  - 两份配置（`~/.hmcode/.zcode/v2/` 与 `~/.zcode/v2/`）必须一致；hmcode 热加载，不重启 hmcode.app；写后 tail 日志零新增 `ZodError`。
  - OpenRouter 梯队与 `hmcode_ctl.mjs` 的 `PEAK_MASTER_POOLS.openrouter-muse-free` 一律 1M 优先：`ultra` → `super-vl` → `flint-v1.1`，保持 Key 2 / Key 1 配对。
- **回归**：`M25_modelContextWindowCompactionAnd1mPriority`（读两份配置做严格键 + 两把 Key 的 contextWindow + hmcode_ctl 顺序断言；纯读文件数据，不输出内容/密钥）。


## M26 — 上游持续 DEGRADED 400 模型必须双 Key 同模型级联冷却 2h + 降位/禁用，防每 30 分钟重复炸单与 DWF 误选

- **真实事故现象（E1 数据）**：`nvidia/nemotron-3-ultra-550b-a55b:free` 于 2026-12-20 08:10 起被 NVIDIA 上游标记 `DEGRADED`，OpenRouter 两把 Key 下该模型持续返回 HTTP 400 `Provider returned error` / `invalid_model_request`，16+ 小时 0% 成功率。`hmcode_ctl.mjs` 仅给 30 分钟单 Key 冷却，每 30 分钟新会话（`seq=8`）仍在 Key 1 上炸单，3 分钟后又在 Key 2 上炸单；DWF 脚本仍按 `zcode-model-routing/SKILL.md` 推荐的 `ultra` 作为主力选型，且 `provider_config.json` 仍将 `ultra` 排在 #1 且 `enabled: true`，导致 DWF 子代理反复误选。
- **根因**：上游持续 DEGRADED 模型不是瞬时抖动，端点在数小时内对所有 Key 均失效；30 分钟单 Key 冷却 + DWF 误选 + 配置 #1 放行，三者叠成每 30 分钟重复炸单风暴。
- **跨后端通用不变量**：
  1. `hmcode_ctl.mjs` `PEAK_MASTER_POOLS.openrouter-muse-free` 候选顺序须为 `super-vl`（首，1M 健康）→ `flint-v1.1`（次）→ `ultra`（末，降位）；
  2. 新增 `DEGRADED_MODEL_RE = /Provider returned error|invalid_model_request|DEGRADED function cannot be invoked/i` 与 `DEGRADED_MODEL_COOLDOWN_MS = 2 * 60 * 60 * 1000`（2h）；
  3. 在 `harvestRecentDbQuotaCooldowns()` 与 `recordPoolOutcome()` 两条路径上，OpenRouter 且命中 `DEGRADED_MODEL_RE` 且非 `orDaily`：以 `untilMs = ts + DEGRADED_MODEL_COOLDOWN_MS`（2h）冷却，且**仅级联同一 `modelId` 的两把 OpenRouter Key**（`[OPENROUTER_1/mid, OPENROUTER_2/mid]`），严禁级联到健康兄弟模型（`super-vl` / `flint`），`pausedType: "degraded_model_2h"`；
  4. `provider_config.json` 两份：OpenRouter Key 1 / Key 2 的 `personalModelIds` 与 `modelOrder` 为 `["super-vl", "flint-v1.1", "ultra"]`；`ultra` `enabled: false`（保留 `properties.contextWindow: 1000000`，重启用仅一布尔翻转）；`super-vl` / `flint-v1.1` 保持 `enabled: true`；
  5. `zcode-model-routing/SKILL.md` OpenRouter 主推改为 `super-vl`（1M，健康），备 `flint-v1.1`（256K），`ultra` 标记 temporarily suspended（`enabled: false`，NVIDIA `DEGRADED` 400 中断自 2026-12-20 08:10）。
- **对应自动化回归单测**：`dispatch_mistake_tests_ext.mjs` 的 `M26_openRouterDegradedModelCascadeAndDemotion`（断言 hmcode_ctl 池顺序、双 Key 2h 冷却且不连坐健康兄弟、`provider_config.json` 双份 `ultra` enabled=false 而 `super-vl`/`flint-v1.1` enabled=true、`SKILL.md` 列 `super-vl` 为 OpenRouter 主力）。

## M27 — 单事实真源（SSOT）：`backends.json` `modelPolicy` 控制模型启停，`provider_config.json` 为自动编译投影

- **根因**：模型启停此前散落在 `backends.json`、`provider_config.json`（两份）、`hmcode_ctl.mjs` `PEAK_MASTER_POOLS` 与多处 `SKILL.md`，人工同步极易遗漏：已停用的 `nvidia/nemotron-3-ultra-550b-a55b:free` 仍出现在 DWF 子代理选型，`bailian/qwen4-max` 仍在 `enabled: true`，导致 DWF/子代理反复选中已废模型、炸单与 DWF 僵尸冻结。
- **跨后端通用不变量**：
  1. `backends.json` 的 `modelPolicy` 块是**模型/套餐启停的单一事实真源**：`openRouterProviders`、`openRouterModels`（优先顺序 + `enabled` + `contextWindow`）、`planModelBindings`（套餐→提供商/模型，`enabled` 随 `set-plan <名> on|off` 联动）、`alwaysEnabledModels`、`alwaysDisabledModels`。
  2. `provider_config.json`（`~/.hmcode/.zcode/v2/` 与 `~/.zcode/v2/`）是 `modelPolicy` 的**自动编译投影，永不单独手工编辑**：严格 Zod schema `config.providerConfigRules` **只允许** key `["providerRules"]`，**禁止** `modelRules`；模型规则只放在 `config.modelConfigRules.providerModelRules`，形状 `{ modelId, config: { enabled, properties?: { contextWindow } }, providerId }`；未托管提供商（如 `752ddf0e-…/google-gemini`）保持原样，不动。
  3. `syncProviderConfigsFromSsot(cfg, { checkOnly: true })` 做零写入漂移检测；写入模式只在有差异时原子落盘（mode 0600），写前自动备份到 `*.bak-m27-ssot-20261221`（mode 0600）。
  4. `dispatch_ctl.mjs set-plan` / `set-model` / `sync-ssot` 自动把 `backends.json` 编译进全部 `provider_config.json`；`hmcode_ctl.mjs` 动态读 `openRouterModels`（已 `enabled: false` 的模型不再进入 hmcode 调度梯队）。
- **对应自动化回归单测**：`M27_ssotSyncNoDriftAndDisabledModelsHiddenFromDwf`（断言 live 零漂移、已禁模型不进入 hmcode 梯队、严格 Zod `providerConfigRules` 只含 `providerRules`；独立临时文件 fixture 断言 toggling `bailianApi`/`opencodeGoPlan`/OpenRouter 模型自动同步且不碰未托管提供商）。

---

## M28 — DevEco 显式目录权限与禁用内置 grep；DWF 零证据伪完成门禁；审计 paused-guard 与服务端错误/取消透视

- **真实事故现象（E1 数据）**：2026-12-21 审计发现四类 ARD QA 问题：① DevEco 内置 `grep` 连报 106 次 `Invalid ripgrep JSON output`，无降级路径；② DevEco `external_directory` 为 `*` ask，跨仓库/ scratch 读取会弹窗阻塞；③ 无 `read` 硬拦截，`$HOME/.config/example-app/*`、`$HOME/.local-signer/*`、`.env`、私钥文件可被误读；④ `dispatch_audit.mjs` 对已暂停的 WorkBuddy `hy4flash-free`（命中真实 429 直至 20:00:51）仍误报 `free_quota_underutilized`，且审计缺少 `completed but error` 行与取消原因的细分透视；⑤ DWF/run 在全部 subagent 超时或交付文件未生成时仍返回 `completed/success`（`0 vs 0` 被伪完成），紧 300s 计时器下 4+ 路 `flint-v1.1` 并发导致父退出批量中断在途 actor。
- **根因**：`~/.config/deveco/deveco.jsonc` 为空壳未配权限；`deveco_ctl.mjs` 内置 grep 提示语未说明“已禁用/请改用 bash rg/grep 且禁用 dream-trigger”；`dispatch_audit.mjs` 3b 未检查 `activePauses` / `paused[model].untilMs > nowMs`；审计 summary 缺少 `hiddenServerErrorsOnCompleted` 与 `cancelledBreakdown`；AGENTS.md 缺 DWF 完成门禁与 flint-v1.1 并发上限。
- **跨后端通用不变量**：
  1. `deveco.jsonc` 必须 `permission.grep = "deny"`、`permission.dream-trigger = "deny"`、`external_directory` 显式白名单（`"*": "ask"`，`"$HOME/code/**": "allow"`，`.agents/.gemini/.zcode/.hmcode/.codebuddy/.local/share/deveco /tmp /private/tmp` 均 `"allow"`），`read` 硬拦截私钥/ `.env` 路径；`deveco debug config` 必须 exit 0 且零 schema 警告。
  2. `deveco_ctl.mjs buildDevecoCliArgs` 注入提示需清晰说明：内置 `grep` 已禁用/损坏（改用 bash `rg`/`grep`），永不运行 memory dream consolidation；文件保持 ≤ 500 行。
  3. `dispatch_audit.mjs` 在发出 `free_quota_underutilized` 前须校验模型是否在 WorkBuddy 状态中处于 active pause（`activePauses` / `paused[model].untilMs > nowMs`），已暂停则抑制误报；审计 summary 增加 `hiddenServerErrorsOnCompleted`（`model_usage` 中 `status="completed"` 且 `error_type`/`error_message` 非空的行数）与 `cancelledBreakdown: { total, dwfActorInterrupted, otherCancelled }`（`session_id LIKE "sess_dwf-%"` vs 其他会话）。
  4. AGENTS.md 增加 DWF 零证据伪完成门禁：全部 subagent 超时或交付文件未生成不得返回 completed/success，`0 vs 0` 必须明确汇报 failed/partial；flint-v1.1 并发在紧 300s 计时器下 cap 到 ≤2 或改用 ≥450-600s 超时，防止父退出批量中断在途 actor。
- **对应自动化回归单测**：新建 `scripts/dispatch_m28_qa.mjs`（`M28_devecoPermissionsAndAuditPauseGuard`），由 `scripts/dispatch_mistake_tests_ext.mjs` 导入并回归；`scripts/dispatch_selftest.mjs` 第 13 条的 500 行检查扩展到包含 `dispatch_m28_qa.mjs`。

---

## M29 — `--require-dwf` 在 OpenRouter 日清满额时先走 DevEco/WorkBuddy `dwf-lite`，且 `hmcode` 内免费 `SubQ` 优先于周包 `GLM-5.4`

- **真实事故现象（E1 数据）**：2026-12-21 晚间 `19:49` OpenRouter 双 Key 双双打满 1,000/1,000 冷却后，华为 DevEco（未满）与 WorkBuddy `hy4flash-free`（`20:01` 已回血）均空闲可用，且 `dwf_lite.mjs` 已实盘端到端跑通（WorkBuddy `18.9s` / DevEco `41.8s` 双双 `status=completed`）。但 `20:59`–`22:45` 两个带 `/workflow` 的 `--require-dwf` 会话仍直接烧掉了 80 轮周包 `GLM-5.4` / `GLM-5.3-Flash`。
- **根因**：① `dispatch_planner.mjs` 原来把 `if (requireDwf)` 硬编码直达 `hmcode`，彻底绕过了已就位的 DevEco/WorkBuddy `dwf-lite`；② `hmcode_ctl.mjs` 的 `getPoolPriorityTier` 把周包 `bigmodel-individual`（`2.5`）排在了免费无限池 `opencode-subq-savant-1.4-free`（`3`）前面，导致 OpenRouter 满额后落到 `hmcode` 的任务直接动周包 GLM 而不先吃免费 SubQ。
- **跨后端通用不变量**：
  1. `dispatch_planner.mjs` 对 `--require-dwf`（且未传 `--session sess_*` / `--require-hmcode-ui` / `--backend hmcode`）：当 `hmcode` 无可用 OpenRouter 日清免费池（或首位落到周包 `bigmodel-personal`）且 DevEco 或 WorkBuddy 免费可用时，必须返回 `reason = "dwf_lite_free_before_glm"`，优先派 `deveco (dwfLite: true)` → `workbuddy (dwfLite: true)` → `hmcode` 兜底；需要桌面 UI 审批时传 `--require-hmcode-ui` 或 `--session sess_*` 仍直达 `hmcode`。
  2. `dispatch_ctl.mjs` 对 `step.dwfLite === true` 的腿自动注入 `buildDwfLitePrompt()`（含 `dwf_lite.mjs` 与 `DWF_DEPTH` 熔断提示，自动触发 `deveco_ctl.mjs` 300s stall 阈值），且 `--prompt-file` 路径同样生效。
  3. `hmcode_ctl.mjs` 的 `getPoolPriorityTier` 必须保证免费 `opencode-subq-savant-1.4-free`（`2.5`）严格先于周包 `bigmodel-individual`（`3`），即 `L1 5h → L2 日清 OpenRouter → L2.5 免费 SubQ → L3 周包 GLM-5.4`。
- **对应自动化回归单测**：`M29_requireDwfDwfLiteAndSubqBeforeWeeklyGlm`（位于 `scripts/dispatch_m28_qa.mjs`，由 `dispatch_mistake_tests_ext.mjs` 接入 34 项全量回归；断言上述 4 条不变量 + `dwf_lite` 双端实盘能力）。

---

## M30 — P2 卫生闭环：DWF 孤儿 run vs 已终止 run 节点卫生、DevEco plan/build agent 级 `grep: deny`、`.venv/bin/python` example-kit 护栏

- **真实事故现象（E1 数据）**：2026-12-22 健康审计发现三类 P2 遗留问题：① `dispatch_ctl.mjs doctor` 里 `staleOrphanOver3hCount = 8` 长期不清（8 个 >3h 孤儿 DWF run 卡在 `dwf_run.status='running'`，45–195h，session 已不在 hmcode.app 里）；② 多会话仍出现 `invalid_ripgrep_json`（21 个会话 / 91 次，最近 18h），说明内置 `grep` 在 M28 后仍未在 plan/build agent 级严格生效；③ 3 个会话跑裸 `python3` 触发 `module_not_found:example-kit`（缺 example-kit / example_data）。
- **根因**：① `dispatch_doctor.mjs` 不区分 `dwf_run.status='running'` 的活僵尸 run 与已终止（completed/failed/cancelled）run 上残留的 `dwf_node.status='running'` 孤儿节点，前者被无限计入 `staleOrphanOver3hCount`，且 `--fix` 不带 workspacePath 导致 `cancel-dwf` RPC 无法定位会话；② DevEco `deveco.jsonc` 顶层 `permission.grep="deny"` 未体现在 plan/build agent 权限里（`--pure` 是否忽略配置、`agent.plan.permission`/`agent.build.permission` 未显式 `grep: deny`）；③ `.zcode/AGENTS.md` 缺针对 example-*/example-kit 仓库的显式 `.venv/bin/python` 强制护栏，裸 `python3` 缺 example-kit。
- **跨后端通用不变量**：
  1. `dispatch_doctor.mjs` 必须把活僵尸 run（`dwf_run.status='running'` 且静默 >3h）与已终止 run 的孤儿节点（`finishedRunOrphanNodes`）分开统计：前者计入 `staleOrphanOver3hCount` 并进入 `issues[]`，后者仅作信息汇报（M32：只留在 `hmcodeDwf.finishedRunOrphanNodes` 元数据，不进 `issues[]`）、不计入该计数；`doctor --fix` 必须经 `cancel-dwf <sessionId> --run <runId> --workspace <dir>` 走 hmcode local-ctl RPC 安全取消，不可直写 `db.sqlite`（只读 `?mode=ro`）。
  2. `deveco.jsonc` 必须 `permission.grep="deny"`，且 `deveco debug config` / `deveco debug agent plan` / `deveco debug agent build` 必须都展示 plan 与 build agent 级 `{"permission":"grep","action":"deny"}` 与 `tools.grep=false`，根除 `invalid_ripgrep_json`。
  3. `.zcode/AGENTS.md` 必须有显式、突出的护栏：在任何 `example-*` / `example-kit` 仓库，代理必须用该仓库 `.venv/bin/python`（不得裸 `python3`，因其缺 `example-kit` / `example_data`）；`dispatch_audit.mjs`/`dispatch_audit_sessions.mjs` 对 `module_not_found` 的修复提示必须指向 `.venv/bin/python`。
- **对应自动化回归单测**：`M30_p2HygieneOrphanDwfGrepAndVenvGuard`（位于 `scripts/dispatch_m28_qa.mjs`，由 `scripts/dispatch_mistake_tests_ext.mjs` 接入 34 项全量回归；机械断言 (a) doctor 孤儿 run/节点分离不误报活跃 running、(b) deveco.jsonc + agent plan/build 严格禁 grep、(c) AGENTS.md 显式强制 example-*/example-kit 仓库用 `.venv/bin/python`）。

---

## M31 — `--glm-orchestrator` 闲时段 GLM-5.4 迷你协调 + 2× 高峰保护；`401` 自动 failover；`watch` 有界多次 grace 循环

- **真实事故现象（E1 数据）**：① 工作日高峰外的多步长任务被拆成很多父 Gemini 轮次，父模型反复唤醒做协调，浪费 Gemini 额度；② WorkBuddy/provider 返回 `401 Authentication required` 时派发器直接中止（未 failover 到下一后端）；③ `hmcode watch` 只在 4–6 分钟超时后允许**一次** `+120s` grace，紧接着就返回 `still_running_timeout` 唤醒 Gemini，即使会话仍在活跃（静默 <60s）。
- **根因**：① 缺少“闲时让 hmcode 上的周包 GLM-5.4 充当迷你协调器、一次性端到端跑完”的模式；② `isChannelOrQuotaFailure` 的通道错误正则未覆盖 `401 / authentication required / unauthorized`，导致 401 被当逻辑错误而非通道/配额失败；③ `watch` 用单发 `graceUsed` 布尔，grace 只有一次，活跃会话仍被过早判定超时。
- **跨后端通用不变量**：
  1. `buildDispatchPlan({ glmOrchestrator: true })`（无 `sessionId`）仅在**闲时**（`!timeInfo.isBigModelPeak`）且 `hmEnabled` 且 `glmMode !== "off"` 时返回 `reason="glm_orchestrator_offpeak"`、`tier="core"`、`plan[0]={backend:"hmcode",glmOrchestrator:true,explicitModel:"account:bigmodel-individual-coding-plan/GLM-5.4"}`，并把 DevEco/WorkBuddy 免费后端作为 failover 尾巴；**工作日 14:00–18:00 2× 高峰或 `glmPlan=off` 时干净落入常规 free-first 路由，绝不用 2× 额度烧 GLM**。SSOT 全局开关 `backends.json` `glmOrchestrator`（默认 `off`，`set-plan glm-orchestrator on|off`）：`on` 时等价于对**无显式 `--backend` 的 `--tier core`** 派单自动带 `glmOrchestrator`（`Boolean(glmOrchestrator || (cfg.glmOrchestrator === "on" && normTier === "core" && !preferredBackend && !isReadonlyMode))`），高峰与 `glmPlan=off` 硬拦不变。**只读模式（`--mode readonly|inspect|none|text`）不被全局开关劫持**（M31 红队 nit，2026-12-22）：落在免费原生只读后端 `readonly_native_headless_deveco|workbuddy`，只有显式 `--glm-orchestrator` 才让只读派单烧 GLM。
  2. `buildGlmOrchestratorPrompt(prompt, cwd, outFile)` 幂等（已含 `[GLM-ORCHESTRATOR]` 则原样返回），追加 5 行契约：本会话端到端完成、可选 `dwf_lite.mjs --backend auto`（守 `DWF_DEPTH`）、**E1 证据契约**（最终摘要每条结论必须带精确 `file:line` / 精确命令 / 精确退出码，零无据断言，未经机械验证的一律标 `UNVERIFIED`）、**告知将有独立异构免费批评者（DevEco DeepSeek / WorkBuddy hy4flash / OpenRouter super-vl，绝不用 GLM）红队审查 diff，不得自证**、结尾 ≤15 行结构化摘要并按需写 `outFile`。
  3. `isChannelOrQuotaFailure` 的通道错误正则必须包含 `401|authentication.?required|unauthorized`，使 401 自动 failover 到下一后端而不是中止。
  4. `hmcode_ctl.mjs watch` 用有界多次 grace 循环（`graceCount` + `maxWatchSec = Math.max(1800, timeoutSec*3)`）：只要 `activeRecently`（静默 <60s）且 `elapsed < maxWatchSec`，就内部 `+120s` 续期并打印 `extending +120s grace (#N)`，不再每 4–6 分钟返回 `still_running_timeout` 唤醒 Gemini；`all_activity_stalled` 熔断与真实静默超时 100% 保留。上游 `dispatch_ctl.mjs run --wait` 的外层 kill 定时器必须覆盖这个上限：`timeoutSec = Math.max(1800, watchTimeout*3) + 60`（M31 红队 nit，2026-12-22；旧值 `watchTimeout + 150` 在默认 1800s 时只有 1950s，会在 watch 合法续 grace 时提前 SIGTERM 它）。
- **对应自动化回归单测**：`M31_glmOrchestrator401FailoverAndWatchGrace`（位于 `scripts/dispatch_m28_qa.mjs`，由 `scripts/dispatch_mistake_tests_ext.mjs` 接入全量回归；机械断言 (a) `{exitCode:1,error:"401 Authentication required"}` 判为通道失败、(b) 闲时 `glmOrchestrator:true` 路由 hmcode+GLM-5.4、(c) 工作日 15:00 2× 高峰不烧 GLM、(d) `buildGlmOrchestratorPrompt` 幂等且注入标签、(e) `hmcode_ctl.mjs` 使用 `graceCount`/`maxWatchSec` 多次 grace 循环且无单发 `graceUsed`、(f) `backends.json` `glmOrchestrator` 键存在且取值合法（`on|off`，允许用户合法切到 `on`），键未设时代码层默认 `off` 且零副作用（`buildSsotSummary({}).plans.glmOrchestrator==="off"`、未设键的闲时 `core` 不烧 GLM），显式 `off` 同样零副作用，`{...cfg, glmOrchestrator:"on"}` 闲时 `core` 路由 `glm_orchestrator_offpeak`，而工作日 15:00 / `--tier light` / `glmPlan=off` / 显式 `--backend` 均不烧 GLM、(g) `buildGlmOrchestratorPrompt` 必含 E1 证据锚点（`file:line` / 命令 / 退出码）与异构红队（NEVER GLM）声明、(h) `~/.gemini/config/rules/ard-first.md` 记录 `set-plan glm-orchestrator on|off` 与「异构免费红队、严禁 GLM 审 GLM」强制规则、(i) `{...cfg, glmOrchestrator:"on"}` 下闲时 `--tier core --mode readonly|inspect|none|text` 均不烧 GLM（`readonly_native_headless_*`，首跳非 hmcode），而显式 `glmOrchestrator:true` 的只读派单仍路由 GLM、(j) `dispatch_ctl.mjs` 的 watch 外层 `timeoutSec` 表达式以 `Math.max(1800,` 开头，且对 `--timeout` ∈ {未设,60,600,1800,5400} 求值均 ≥ watch 自身的 `maxWatchSec = max(1800, timeout*3)`）。

---

## M32 — Plan B 省 Token：`status --brief` 单行 + `--report-contract` E1 契约；`set-plan glm-orchestrator` 只写 SSOT；doctor 孤儿节点噪声清理（附：探针超时致 doctor 失明）

- **真实事故现象（E1 数据）**：2026-12-22/23 实测 ① `dispatch_ctl.mjs status` 输出 64 行多行 JSON，每轮巡检整段读进父模型上下文；② WorkBuddy 红队 nit #8：`set-plan` 的 usage 对所有套餐统一写 `<on|off|auto>`，而 `glm-orchestrator` 只收 `on|off`（改前 `set-plan glm-orchestrator auto` 实际已被拒，是文案说谎）；且切 `glm-orchestrator` 后也无条件调用 `syncProviderConfigsFromSsot(cfg)`（改前输出 `synced:true`）——但 `backends.json` `modelPolicy.planModelBindings` 只有 `bailianApi,bailianTokenPlan,opencodeGoPlan` 三键，`glmOrchestrator` 不参与 `provider_config.json` 投影；③ `doctor` 把「已终止 run 残留 running 节点」推进 `issues[]`，文案自称「仅信息」；④ 同类隐患：四条后端腿都是「给了 `--prompt-file` 就忽略内存里的 `promptText`」，`run --glm-orchestrator --prompt-file <f>`（SKILL.md 记载用法）实际把 `[GLM-ORCHESTRATOR]` 契约整段丢掉（改前快照纯函数实证：`buildHmcodeRunArgs({ promptFile, promptText: buildGlmOrchestratorPrompt(...) })` 参数里只有 `--prompt-file`、0 处 `[GLM-ORCHESTRATOR]`）；⑤ 验证 ③ 时发现 doctor 本身早已失明：只读 DWF 探针冷缓存要 5.5–8.8 秒（827 个已终止 run 带 3778 个残留 running 节点），超过 `spawnSync` 的 5000ms 被杀，`tryParseJson("")` 得 `null` 且不报错 → `hmcodeDwf:null`、`issues:[]`，连 9 个真·活僵尸 run（`staleOrphanOver3hCount=9`）都被瞒报；⑥ doctor stdout 有 899,077 字节，其中 99.3% 是 `hmcodeDwf.sessionDir`（7098 个会话的内部查找表，仅 `--fix` 取 workspacePath 用）。
- **根因**：① `status` 只有「全量多行」一种形态；② usage 文案与各套餐实际取值脱钩，toggle 路径「存 SSOT → 无条件 sync」不区分套餐有没有投影绑定；③ M30 把信息项也当 issue 入列；④ 内存包装（契约）与文件通道各走各的，缺一条「已包装就必须走 `--prompt`」的不变量（dwf-lite 腿早这么做了，其它腿没有）；⑤ 探针 kill 定时器写死 5 秒且失败路径静默，台账库随「已终止但残留 running 节点」的 run 变大，越过阈值后无任何告警；⑥ 内部查找表随摘要一起被 `console.log`。
- **跨后端通用不变量**：
  1. `formatBriefStatus(statusObj)`（`dispatch_ssot.mjs`）把全量 `status` 压成**恰好 1 行** JSON，键与顺序固定：`{bjt, window, inflight, glmOrchestrator, deveco: paused ? "paused" : "ok", workbuddy: active, hmcodeFree: activeFreePools.length, nextCore}`；`status --brief` 走它，不带 `--brief` 输出不变。
  2. `applyReportContract(prompt, outFile = "")`（`dispatch_planner.mjs`）幂等（已含 `[REPORT-CONTRACT]` 原样返回），只追加 2 行：结尾 ≤15 行结构化摘要（Conclusion / Changed Files / Verification / Risks / Next，传了 `--out` 就写进去）+ 每条结论带 E1 锚点（精确 `file:line` / 命令 / 退出码，未机械验证的标 `UNVERIFIED`）。`run --report-contract` 在派发前对 `promptText` 调用它。
  3. **已包装的提示词必须走 `--prompt`，绝不回退原始 `--prompt-file`**：`run` 里 `promptFileArg = flags["report-contract"] ? null : flags["prompt-file"]`，WorkBuddy / DevEco / hmcode / ARC 四条腿只认 `promptFileArg`；hmcode 腿在 `step.glmOrchestrator === true` 时同样强制 `--prompt`（修掉 ④）。不带 `--report-contract` 的 `--prompt-file` 仍走无损文件通道。代价：包装后的提示词经 argv 传递，接近 ARG_MAX 的超大提示词文件理论上可能 `E2BIG`——UNVERIFIED，未实测。
  4. `set-plan` usage 逐套餐写取值：`<glm <on|off|auto> | start-plan <on|off> | bailian-token-plan <on|off> | bailian-api <on|off> | opencode-go <on|off> | glm-orchestrator <on|off>>`（`dispatch_ssot.mjs` 的 `die` 文案与 `dispatch_ctl.mjs --help` 必须一致）。切 `glm-orchestrator` 只写 `backends.json`，输出 `synced:false, reason:"ssot_only_no_provider_config_change"`，**不调用 `syncProviderConfigsFromSsot`、不碰两份 `provider_config.json`**；其余套餐保持 M27 的自动同步（`synced:true`）。前提：`glmOrchestrator` 不得出现在 `modelPolicy.planModelBindings`——一旦加了绑定，这个跳过就是错的。
  5. doctor 的 `issues[]` 只放可处理的问题。「已终止 run 残留 running 节点」只留在元数据 `hmcodeDwf.finishedRunOrphanNodes`（只读 python 探针照常产出，最多 10 条），不进 `issues[]`、不计入 `staleOrphanOver3hCount`；活僵尸 run（`dwf_run.status='running'` 且静默 >3h）仍照常进 `issues[]`。
  6. doctor 的只读 DWF 探针：kill 定时器 ≥ 15 秒（现 20000ms），且 DB 存在但探针无输出时必须显式报 `[dwf_probe_failed/hmcode]`（仅 `no such table` 除外），禁止静默 `null`；`sessionDir` 只作 `--fix` 的内部查找，输出前 `delete`（实测 doctor stdout 899,077 → 约 6KB）。
- **对应自动化回归单测**：`M32_briefStatusReportContractAndDoctorHygiene`（位于 `scripts/dispatch_m28_qa.mjs`，由 `scripts/dispatch_mistake_tests_ext.mjs` 接入全量回归；`MISTAKE_IDS` 含 `M32`；10 条子断言：(a) `formatBriefStatus` 输出 1 行、键集与顺序固定、取值来自全量对象、DevEco 未暂停时为 `ok`；(b) `applyReportContract` 幂等、恰好追加 2 行、含 ≤15 行五段摘要与 E1 锚点、`outFile` 可选；四后端参数构造器在拿到 `--prompt-file` 时会丢掉内存文本（记录隐患）；`dispatch_ctl.mjs run` 四条腿都只认 `promptFileArg`；(c) usage 逐套餐列出 `glm-orchestrator <on|off>`；切 `glm-orchestrator` 只保存一次 `backends.json`（克隆配置 + 注入 save/die，不写真文件）、输出 `synced:false` + 原因、`auto` 被拒且报错文案含 `glm-orchestrator <on|off>`；其余套餐仍自动同步；(d) doctor 源码里任何 `issues.push(` 都不再涉及 finished-run orphan，`hmcodeDwf` 仍带 `finishedRunOrphanNodes`，活僵尸 run 仍入列；探针定时器 ≥ 15000ms、失败显式入列、`sessionDir` 输出前删除）。2026-12-23 变异验证：29 个逐项回退（多行 brief / 多键 / 丢键 / 不幂等 / 丢 E1 / 四条腿各自回退成原始文件 / usage 两种写法 / 重新 sync / 接受 auto / 不保存 / doctor 重新入列或换标签入列 / 丢元数据 / 压掉真 issue / 定时器回 5s / 探针静默 / 重新打印 sessionDir）全部被对应子断言抓到。

---

## M33 — GLM-5.4 Orchestrator 最后三处 parity：递归熔断（`ARD_ORCH_DEPTH` / `--no-glm-orchestrator`）+ GLM 路径 ARC 溢出挂载 + 提示词「禁自审/禁读密钥」护栏；机器可读 GT 回放夹具

- **真实事故现象（E1 数据）**：2026-12-23 ① `glmOrchestrator=on` 闲时 `core` 派单路由到 GLM-5.4 后，GLM 又通过 `dispatch_ctl` / `dwf_lite` 派生子任务；子任务在 `ARD_ORCH_DEPTH` 未继承时再次命中 `glm_orchestrator_offpeak`，递归烧周包 GLM-5.4，绕开 L0–L3 免费池（DevEco / WorkBuddy / OpenRouter / SubQ）；② `--allow-arc` 的 Mac 负载溢出逻辑只挂在常规路由的 return 上，GLM orchestrator 分支 `return` 未过 `attachArcIfAllowed(...)`，Mac 已满仍不自转 ARC、白白排队；③ `buildGlmOrchestratorPrompt` 只告知「异构免费红队」，未显式禁止「用 GLM/GLM-5.3-Flash 审 GLM」与「读 signer 密钥 / `.env`」，存在自证与泄密隐患；④ M29/M31/M32 的跨后端行为断言只以自然语言真值存在，缺可机械回放的数据驱动夹具。
- **根因**：① GLM orchestrator 分支准入只看 `glmOrchActive && hmEnabled && !isBigModelPeak && glmMode!=="off"`，没有递归深度与显式关闭开关；② 该分支直接 `return` 字面量，漏包 `attachArcIfAllowed`；③ 提示词契约缺一条保密/禁自审句；④ 事故真值只写在错题本，无法复现。
- **跨后端通用不变量**：
  1. `buildDispatchPlan` 新增 `noGlmOrchestrator=false` 与 `orchDepth=Number(process.env.ARD_ORCH_DEPTH||0)`；进入 `glm_orchestrator_offpeak` 必须同时满足 `!noGlmOrchestrator && Number(orchDepth) < 1`。`dispatch_ctl.mjs` 的 `makePlanOpts` 传 `noGlmOrchestrator: Boolean(flags["no-glm-orchestrator"])`；`runNodeAsync` 接受 `env` 覆盖（默认 `process.env`），当 `step.glmOrchestrator === true` 调用 hmcode 时传 `env:{...process.env, ARD_ORCH_DEPTH:String(Number(process.env.ARD_ORCH_DEPTH||0)+1)}`。因此 GLM 派生的任何子任务 `ARD_ORCH_DEPTH>=1`，必然落入 free-first L0–L3 阶梯，绝不递归回 GLM-5.4；只读/高峰/`glmPlan=off` 的既有护栏不变（`dispatch_planner.mjs:220-230`、`dispatch_ctl.mjs:111,258,431`）。
  2. GLM orchestrator 的 return 对象包 `attachArcIfAllowed(...)`（`dispatch_planner.mjs:229`）：`--allow-arc` 且 Mac 负载 ≥ 阈值时仍把 ARC 作为 primary 插入 `plan[0]`、`reason` 追加 `+arc_overflow`，与常规路由同一套溢出语义。
  3. `buildGlmOrchestratorPrompt`（`dispatch_ssot.mjs:167`，由 `dispatch_planner.mjs:61` 再导出）幂等追加一句：子 `dispatch_ctl`/`dwf_lite` 调用自动继承 `ARD_ORCH_DEPTH=1`（路由到免费池而非 GLM）；NEVER 用 GLM/GLM-5.3-Flash 审 GLM；NEVER 读 signer 密钥/`.env`。提示词构建器迁入 `dispatch_ssot.mjs` 后从 `dispatch_planner.mjs` 再导出，既有 import 全部不破，每个 `dispatch_*.mjs <= 500` 行。
  4. 机器可读 GT 夹具 `references/ard_gt_replay.json`（9 条真值回放：`gt_401_workbuddy_failover`、`gt_glm_orch_on_core_edit_offpeak`、`gt_glm_orch_on_core_readonly_offpeak`、`gt_glm_orch_on_weekday_peak_1500`、`gt_glm_orch_child_depth_1_no_recursion`、`gt_glm_orch_explicit_no_flag`、`gt_glm_orch_with_allow_arc_overflow`、`gt_dwf_lite_when_openrouter_full`、`gt_subq_before_weekly_glm`）。`scripts/dispatch_m33_gt.mjs` 用 hermetic 内存状态（0 token / 0 网络 / 不碰真实后端）机械回放每条 case 的 `expect`，并静态断言 (a) planner 熔断入参/门禁/ARC 挂载、(b) ctl 转发开关并递增 depth、(c) 提示词保密/禁自审句、(d) 全部 GT case 通过；`M33_orchRecursionFuseArcAndGtReplay` 经 `dispatch_mistake_tests_ext.mjs` 接入全量回归，`MISTAKE_IDS` 含 `M33`。
- **对应自动化回归单测**：`M33_orchRecursionFuseArcAndGtReplay`（位于 `scripts/dispatch_m33_gt.mjs`，由 `scripts/dispatch_mistake_tests_ext.mjs:454-456` 接入全量回归；`MISTAKE_IDS` 含 `M33`）。实盘验证：`ARD_ORCH_DEPTH=1 node scripts/dispatch_ctl.mjs plan --tier core --mode edit` 与 `node scripts/dispatch_ctl.mjs plan --tier core --mode edit --no-glm-orchestrator` 均 `plan[0].backend!=="hmcode"`（走免费池）；`wc -l scripts/dispatch_*.mjs` 全部 ≤500；`node scripts/dispatch_ctl.mjs self-test` 34/34 PASS（M01–M33 全 `true`）。

---

## M34 — DevEco `New session request rate exceeded` 短暂停 + tmp-only 种子池可见性；GT 回放扩至 15 条

- **真实事故现象（E1 数据）**：DevEco 账号级「New session request rate exceeded」是短时突发（~20s 级被动暂停），与分钟/小时级配额封禁不同；若误按配额长时间暂停，ARD 会长时间跳过 DevEco 免费池。另一面：种子池 `antigravity-deveco-seeds.json` 里只有 `/private/tmp/deveco-conc-exp` 这类临时目录种子时，`pickNextSeed` 严格按 realpath(cwd) 分桶、绝不跨 cwd 借用（跨 cwd `--fork` 会挂死 DevEco），实际对真实工作目录零可用种子，但 `doctor` 此前完全不检查种子池， tmp-only 状态静默不可见。
- **根因**：① `deveco_ctl.mjs:222-224` 已按 `/new session request|rate.?exceeded/i` 单独给 20s 暂停，但缺少可机械回放的 GT 真值断言，`isChannelOrQuotaFailure` 的即时切 WorkBuddy/hmcode 语义也未在 GT 夹具中固化；② 种子池只服务同 cwd，doctor 无只读体检入口，tmp-only 池与空池无法区分。
- **跨后端通用不变量**：
  1. `dispatch_doctor.mjs:33` 纯只读导出 `inspectDevecoSeedPool(poolPath)`（默认 `~/.local/share/deveco/antigravity-deveco-seeds.json`），排除 `/tmp` 与 `/private/tmp` 前缀后计 `totalCwds`/`realCwds`/`totalSeeds`/`realSeeds`，返回 `{ ok, totalCwds, realCwds, totalSeeds, realSeeds, warning }`；`realSeeds === 0` 时 `warning: "no_non_tmp_deveco_seeds"`。
  2. `dispatch_doctor.mjs:259` 在 doctor JSON 输出顶层挂 `devecoSeedPool`，**只作元数据/提醒，绝不进 `issues[]`**：新机器 `issues: []` 保持干净，tmp-only 池一眼可见（M32 的「info 不进 issues」不变量延伸）。
  3. `references/ard_gt_replay.json` 12 → 15 条确定性真值回放，新增 `gt_deveco_rate_exceeded_short_20s_pause`（真实 `updateStateFromRun` 暂停 15s..30s 且 `isChannelOrQuotaFailure === true`）、`gt_deveco_seed_pool_strict_same_cwd`（真实 `pickNextSeed` 对 `$HOME/.agents/skills` 返回 `null`）、`gt_doctor_detects_tmp_only_deveco_seed_pool`（真实 `inspectDevecoSeedPool` tmp-only → `realSeeds===0` + `warning==="no_non_tmp_deveco_seeds"`，加入真实 cwd → `warning===null`）；`scripts/dispatch_m33_gt.mjs:150-216` 用 hermetic 临时文件回放，`GT_EXPECTED_IDS` 强制 15/15 齐全。
- **对应自动化回归单测**：`M34_devecoSeedPoolDoctorVisibility`（`scripts/dispatch_m33_gt.mjs:278`，由 `scripts/dispatch_mistake_tests_ext.mjs:457-459` 接入；`MISTAKE_IDS` 含 `M34`）：断言 15/15 GT 全绿、doctor 源码含 `inspectDevecoSeedPool`/`devecoSeedPool` 且无相关 `issues.push`、缺失池文件仍 `ok:true` + 提醒。机械验证：`wc -l skills/antigravity-remote-dispatch/scripts/dispatch_*.mjs` 全 ≤500；`node scripts/dispatch_ctl.mjs doctor` 含 `devecoSeedPool` 且 `issues:[]`；`node scripts/dispatch_ctl.mjs self-test` 34/34 PASS（M01–M34 全 `true`）。

---

## M35 — `hmcode watch`「仍活跃」窗口写死 60s：GLM-5.4 思考超 60s 即被判 `timeout` 杀掉活会话（`watch_timeout_auto_stopped`）；GLM orchestrator watch 下限 600s；GT 回放扩至 19 条

- **真实事故现象（E1 数据）**：GLM-5.4 orchestrator 会话在**正在思考/工具回合中**被 `dispatch_ctl.mjs` 以 `watch_timeout_auto_stopped` 停掉（上游统计 12 个会话、deadline 240–360s；该计数本次未独立复算）。台账只读复算（`model_usage`，`model_id='GLM-5.4'`，48h 窗口，2026-12-25 02:26:04，4099 次调用 / 3899 次 `completed`）：TTFT P50=5.24s、P90=139.1s、P99=419.5s；单次调用时长 P50=43.2s、P90=189.1s、P99=477.7s；**41.22% 的调用时长 > 60s**。旧 60s 判据对四成以上的 GLM-5.4 调用必然误判。
- **根因**：`hmcode_ctl.mjs watch` 两处把「仍活跃」写死为 `< 60_000`：① 到期后是否续 `+120s` grace；② 循环退出后 `still_running_timeout`（不停）与 `timeout`（停）的归类。`deadlineMs` 落在一次 65–216s 的思考回合里时：`silentMs >= 60_000` → 不续 grace → `reason:"timeout"` → 命中 `dispatch_ctl.mjs` 的停机名单 → `stop` 杀掉活会话。阈值既与模型真实回合时长无关，也与 `--stall-sec` 无关。
- **跨后端通用不变量**：
  1. `hmcode_ctl.mjs:1526,1532` 导出纯函数 `computeWatchActiveWindowMs(stallSec=360) = clamp(stallSec*1000, 60s, 240s)` 与 `shouldExtendWatchGrace({nowMs,startMs,deadlineMs,lastActivityMs,timeoutSec,stallSec,maxWatchSec})`（已到期 && `timeoutSec>=60` && 静默 < 活跃窗口 && 未到 `maxWatchSec`）。watch 两处判定（`:3377` 续 grace、`:3386` 归类）都必须走这两个函数，源码不得再出现写死的 60s 判据。`stallSec>=60` 时窗口 `<= stallSec`，「仍活跃」必蕴含「未停滞」，真死的会话仍由 `all_activity_stalled`（`--stall-sec`，默认 360s）兜住；静默 ≥ 窗口或已到 `maxWatchSec` 不再续 grace。超时 JSON 新增 `activeWindowSec`，事后取证可见当时套用的窗口。
  2. `dispatch_ctl.mjs:332-336`：`step.glmOrchestrator === true` 时 `watchTimeoutSec = max(600, Number(flags.timeout||1800))`，其余步骤保持 `Number(flags.timeout||1800)`；原样传给 `watch --timeout`，外层 `runNodeAsync` 超时 `max(1800, watchTimeoutSec*3)+60` 恰好覆盖 watch 自己的 `maxWatchSec = max(1800, timeout*3)`。`dispatch_m28_qa.mjs:255-262` 的 M31 (j) 同步改为从**真实源码**同时取声明与表达式，对普通路径 / GLM 路径各自求值（表达式改成读 `watchTimeoutSec` 后，旧的「只给 `flags` 作用域求值」会 `ReferenceError → NaN` 而静默变红）。
  3. **以「静默时长」区分「慢」与「死」的看门狗，阈值不能写死常数**：必须由停滞参数推导并留余量、用真实台账的 **P90**（不是 P50）校准、并走「到期仍活跃 → 续期、续期有上限」的有界循环。
- **对应自动化回归单测**：`hmcode_ctl.mjs self-test` 第 20 条 `watch_grace_covers_glm_thinking_gap`（`:2141`；窗口钳位、150s/216s 续 grace、240s/260s 不续、`maxWatchSec` 边界、未到期 / `timeoutSec<60` 不续、两处调用点已接线且旧 60s 判据已消失）；`M35_watchGraceCoversGlmThinkingGap`（`scripts/dispatch_m33_gt.mjs:348`，经 `scripts/dispatch_mistake_tests_ext.mjs:462-465` 接入；`MISTAKE_IDS` 含 `M35`）断言两处调用点、GLM orchestrator 600s 下限的三处接线与数值、GT 全绿；GT 第 19 条 `gt_hmcode_watch_grace_covers_glm_thinking_gap`（`references/ard_gt_replay.json:132`，回放器 `dispatch_m33_gt.mjs:244`）用**真实导出函数**回放事故参数：150s→`true`、216s→`true`、240s/260s→`false`、`maxWatchSec` 边界→`false`。
- **残余风险（如实记录）**：240s 上限覆盖到 P90（189s），但 48h 内仍有 **6.49% 的 GLM-5.4 调用时长 > 240s**（P99=477.7s）。这类长思考恰好跨过 `deadlineMs` 时仍会被判 `timeout` 停掉。再压低需上调上限（须保持 `< stallSec`）或改用「模型调用在途」信号，属后续决策。另：修复落地前已在跑的 `watch` 进程仍执行旧代码，直到其自然退出。

---

## M36 — All-Lanes-Full Gemini Self-Regulation Fallback：DevEco/WorkBuddy/hmcode 全线暂停或耗尽时，ARD 返回结构化 `geminiFallback` 梯子，让 Gemini 自我调节而非卡死

- **真实事故现象（E1 数据）**：当 DevEco、WorkBuddy、hmcode 免费池全部 paused/cooldown（或 glmPlan=off 且 Start Plan/周包/SubQ 全无可用）时，`buildDispatchPlan` 返回 `plan: []`，`dispatch_ctl.mjs run` 以 `exit 6` `NO_BACKEND_AVAILABLE` 抛出，Gemini 会话无后端可路由而直接 stall（零前进、零回退梯子）。用户在 2026-12-25 的全线满载窗口中多次遇到「ALL_ENABLED_BACKENDS_FAILED」后无任何自恢复路径。
- **根因**：空 plan 返回时不携带任何 fallback 元数据；前端只拿到 `reason: "NO_BACKEND_AVAILABLE"`，不知道何时能恢复、也不知道该用什么模型自主处理。
- **跨后端通用不变量**：
  1. `dispatch_ssot.mjs` 新增纯函数 `buildGeminiSelfFallback({ tier="light", mode="edit", wbSt=null, dvSt=null, hmSt=null, nowMs=Date.now() })`（`scripts/dispatch_ssot.mjs:230+`）：扫描 `wbSt?.paused`（`{untilMs}`）、`dvSt?.paused`（`{untilMs}`）、`hmSt?.cooldowns`（`{untilMs}`）取最小 `untilMs > nowMs`；`earliestFreeResetBjt` 格式 `YYYY-MM-DD HH:MM:SS +08:00`（无则 `null`）；`earliestResetTarget` 形如 `"deveco:<model>"` / `"workbuddy:<model>"` / `"hmcode:<pool>"`（无则 `null`）；`tier==="light"` 或 mode 在 `["readonly","inspect","none","text"]` 时 `recommendedSubagentModel="flash_lite"`，否则 `"flash"`；返回 `{ active: true, reason: "all_external_ard_lanes_paused_or_exhausted", recommendedSubagentModel, escalationModel: "inherit", earliestFreeResetMs, earliestFreeResetBjt, earliestResetTarget, strategy }`。
  2. `dispatch_planner.mjs`：`attachArcIfAllowed`（`scripts/dispatch_planner.mjs:147+`）在每条返回路径（含 `allowArc === false` 的直返）都先过 `attachGeminiFallbackIfEmpty`，即 `Array.isArray(plan.plan) && plan.plan.length === 0` 时挂载 `geminiFallback: buildGeminiSelfFallback({ tier, mode, wbSt, dvSt, hmSt, nowMs })`；覆盖 `peak_all_free_exhausted`（`scripts/dispatch_planner.mjs:375`）与 `offpeak_all_bigmodel_and_free_exhausted`（`scripts/dispatch_planner.mjs:422`）等所有空-plan 早返回。
  3. `dispatch_ctl.mjs`：`run` 命令在 `planRes.plan.length === 0` 时（`scripts/dispatch_ctl.mjs:181`）把 `...(planRes.geminiFallback ? { geminiFallback: planRes.geminiFallback } : {})` 并入打印的 JSON，Gemini 直接收到 fallback 梯子。
- **对应自动化回归单测**：GT 第 20 条 `gt_all_lanes_full_returns_gemini_fallback_ladder`（`references/ard_gt_replay.json`，回放器 `scripts/dispatch_m33_gt.mjs:255+`）以 hermetic 内存状态（glmPlan=off、DevEco paused +20s、WorkBuddy paused +2h、hmcode paused +1h，全池冷却）机械断言 `plan.length === 0`、`geminiFallback.active === true`、`recommendedSubagentModel === "flash_lite"`（tier light）/ `"flash"`（tier core、mode edit）、`earliestResetTarget` 以 `"deveco:"` 开头；`GT_EXPECTED_IDS` 强制 20/20 齐全。`MISTAKE_IDS` 含 `M36`，由 `dispatch_mistake_tests_ext.mjs` 接入 `M36_allLanesFullGeminiFallback`。
- **残余风险（如实记录）**：fallback 仅是元数据建议，不自动触发子代理；由 Gemini 主动按 `recommendedSubagentModel` 调 `invoke_subagent`，并在 `earliestFreeResetBjt` 后自动回归 ARD。若 Gemini 自身也不可用，仍无自恢复路径（属超出本项范畴）。

---

## 新增错题 SOP（3 步）

1. **记入本错题本**：再遇新的派发故障，必须先在 `references/ard_mistake_book.md` 追加 `M08+`，按统一五段式（现象 / 根因 / 跨后端不变量 / 对应单测）记录。
2. **补写跨后端行为契约**：把该错题的跨后端行为断言加入 `scripts/dispatch_mistake_tests.mjs`（由 `dispatch_selftest.mjs` 第 34 条自动遍历 `backends.json` 全部启用后端回测，保持每个 `dispatch_*.mjs <= 500` 行）。
3. **跑通自检**：运行 `node scripts/dispatch_selftest.mjs`（或 `dispatch_ctl.mjs self-test`），确认 34 项全绿后再交付。
