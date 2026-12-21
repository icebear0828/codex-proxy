# Changelog

本项目的所有重要变更都将记录在此文件中。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/)。

> **置顶声明**：本项目由个人独立开发维护，自愿开源。该有的功能会加，有 bug 会第一时间修。觉得代码垃圾可以不用，觉得你写得好欢迎提 PR。我没有义务为任何人定制服务。

## [Unreleased]

### Added

- 全局禁用模型：新增 `model.disabled_models` 配置（默认为空）。列出的模型对所有调用方（包括主 API Key）在所有推理入口一律返回 403 `model_not_allowed`，并从 `/v1/models`、模型目录和 Gemini 模型列表中隐藏。带推理强度或服务档位后缀的名字（如 `gpt-6-astra-high`）和解析到该模型的别名（如内置的 `gpt-6`）同样会被拒绝；如果默认模型被禁用，不带模型名的请求也会被拒绝。可以写在 `data/local.yaml` 里，也可以通过 `POST /admin/general-settings` 的 `disabled_models` 字段设置，无需重启即可生效；该接口不允许禁用当前的默认模型或图像宿主模型
- 账户级「周额度用尽后使用余额」开关（默认关闭）：开启后，账户周额度用尽但 credit 余额 > 0（或不限量）时继续参与轮换，消耗余额而不是被跳过；仅 5 小时窗口用尽不会触发。仍有额度的账户始终优先，只有它们都不可用（额度用尽或并发已满）时才使用余额。上游拒绝（429）后按其给出的重试时间暂停（无提示时 30 分钟），重新打开开关可立即恢复。面板账户卡片新增开关（开启前二次确认）和「使用余额中」状态；接口为 `PATCH /auth/accounts/:id/credit-fallback`。（`src/auth/quota-skip.ts`、`src/auth/account-lifecycle.ts`、`src/auth/account-pool.ts`、`src/routes/shared/proxy-error-handler.ts`、`web/src/components/AccountCard.tsx`）
- macOS 常驻部署脚本：`scripts/deploy/macos.sh install` 一条命令把源码检出构建并注册为 launchd LaunchAgent（登录自启、崩溃自动拉起），另有 `update` / `start` / `stop` / `restart` / `status` / `logs` / `uninstall`。可直接复用桌面版（DMG）的 TLS 原生组件（无需 Rust），并**复制**（不移动）桌面版的账号、Key 和设置；`--lan` 开放局域网访问（未设 API 密钥时需确认）；`CODEX_PROXY_NODE` 可指定 Node，并检查该 Node 能否正常发起 HTTPS 请求。`install --switch` 可从正在服务的桌面版接管：先完成构建，等 `pool.used_slots` 连续为 0 才停止桌面版并复制数据（避免拿到已被轮换的 refresh token）；健康检查失败自动回滚并重新打开桌面版，成功后把桌面版数据目录改名为 `data.migrated-<时间>`，防止它被再次打开时用旧 token 刷新。（`scripts/deploy/macos.sh`、`scripts/deploy/README.md`、`README.md`）

### Fixed

- 修复一次图片限流 429 把整个账户锁到周额度重置（约 7 天）的问题。生图请求偶尔会收到上游的组织级图片限流：「Rate limit reached for gpt-image-2-codex (for limit gpt-image) … on tokens per min (TPM) … Please try again in 1.2s」，几秒内就会恢复。此前这个 429 没有结构化的重置字段，代理把它当成主窗口限流，并且「不缩短已有 reset_at」的规则直接沿用了缓存里周窗口的自然重置时间——即使账户只用了 17%，也会被锁一周；后台额度刷新又因为锁的 reset_at 还在未来而一直保留它，账户此后不再接任何请求。现在：图片模型限流（`gpt-image`）只把当前请求换到其他账户重试，不改账户额度，也不影响文本请求；其他 429 只有在窗口本身已用尽（缓存已达上限，或上游明确返回 `usage_limit_reached`）时才会锁到窗口重置，否则按上游提示时长锁定，没有提示就用短退避（默认 60 秒）；没有结构化字段时会从错误信息里解析「Please try again in 1.2s / 850ms / 6m0s」作为重试时长；Spark 等单模型额度桶同样处理。已经被这个问题错误锁住的账户会在后台额度刷新时自动解锁：如果锁的 reset_at 恰好落在窗口的重置时间上（误差 60 秒内），而 `/codex/usage` 显示同一窗口未达上限且用量低于 100%，就丢弃这个锁并打一行日志；由 429 提示时长学到的锁不会落在窗口边界上，仍按原逻辑保留，免费账户 `/usage` 显示可用但实际仍返回 429 的情况不受影响（`src/proxy/error-classification.ts`、`src/routes/shared/proxy-error-handler.ts`、`src/auth/account-registry.ts`、`src/auth/active-quota-refresher.ts`）
- 修复中断或改写对话后，大对话每条消息都被代理以 413「Context too large for full-history replay … Implicit resume failed: unanswered_tool_calls」拦下、对话卡死的问题。代理会记住每个对话的上一条回复，用于隐式续链。中断一轮（或改写之前的消息）后，客户端会丢掉那一轮，从更早的位置带着完整历史重发，新历史里已经没有上一条回复末尾的工具调用。此前代理把这种情况当成「工具调用没有回复」，请求超过 2 MB 或 1000 项时就按失控重放拦截；而记录只在成功回复后更新，所以同一对话之后的每次请求都会被拦，最长约 55 分钟。现在，如果上一条回复的工具调用既不在新请求的历史里、也没有对应的回复，就判为客户端历史已改变（`history_diverged`），照常发送客户端的完整历史，并打一行日志说明。历史里有这条工具调用、却缺少它的回复时仍按原逻辑拦截（`src/routes/shared/proxy-session-helpers.ts`、`src/routes/shared/proxy-implicit-resume-lifecycle.ts`）
- 修复账户并发槽位泄漏、服务运行一段时间后大量请求报「无可用账户」的问题：实际只有几个请求在跑，账户槽位却几乎全部显示占用。原因有两层：一是释放槽位时删的是账户上最早的那个，而不是请求自己占的那个，泄漏的槽位会不断“继承”新请求的时间戳，只要账户上还有流量，5 分钟过期回收就永远不会触发；二是几条路径会漏释放——请求重试时又拿回了自己刚释放过的账户（非流式空响应重试、额度校验后重新分配），第二次释放被防重复释放的记录吞掉；429/402/403/401 换账号重试时不释放旧账号的槽位；隐式续接重放失败直接抛错。现在每个槽位记录占用它的请求，释放时只删自己的；请求重新拿到同一账号时会重新计入释放；换账号重试前先释放旧槽位（429 已计过请求数，不重复计数）；过期回收时日志写出占用者的请求 ID 和占用时长；该请求之后若正常结束，会再记一条 `Late release` 日志，说明它只是超过 5 分钟的长请求而非泄漏，没有这条日志的才是真泄漏，便于定位剩余的泄漏来源（`src/auth/account-lifecycle.ts`、`src/routes/shared/account-acquisition.ts`、`src/routes/shared/proxy-error-retry-transition.ts`、`src/routes/shared/proxy-handler.ts`、`src/routes/responses-compact.ts`）
- 修复 WebSocket 连接池中的请求可能永久挂起、客户端 Key 并发计数随之不释放的问题：连接池的存活检测在 62.5 秒内收不到上游响应时会关闭连接，但如果请求还没收到第一帧，等待它的处理器既拿不到结果也拿不到错误，响应开始超时和客户端断开监听也被一并清掉，请求会一直挂着。几十 MB 的大请求经代理上传时间超过 62.5 秒，最容易触发。现在连接被关闭时，等待首帧的请求立即报错（复用连接会按原有逻辑换新连接重试），已在传输中的流按错误结束、不再当作正常完成；上传缓冲区仍在持续发送时不判定为超时（`src/proxy/ws-pool.ts`）
- 修复客户端 Key 的并发计数持续虚高的问题：流式请求如果在代理还在等待上游、响应尚未返回时被客户端断开（客户端超时、用户中断），@hono/node-server 既不读取也不取消这个响应流，计数永远不会释放，上游流也一直挂着。实际只开了 1–2 个请求的用户会显示 9–10 个并发。现在把请求的中断信号接到流的转发上，客户端断开时立即取消上游流并释放计数（`src/middleware/api-key-auth.ts`）
- 修复 Pro 账户周额度用尽后「使用余额」不生效、并发跑满时也不分流的问题：上游有时会在 Pro 账户上附带一个空的次级窗口（用量 0%、无周期、无重置时间），此前只要存在次级窗口就只看它来判断周额度，导致已用尽的 7 天主窗口被忽略，账户被当作普通限速账户整体跳过。现在按窗口周期判断：周期 ≥ 1 天的主窗口或次级窗口用尽即视为周额度用尽（`src/auth/quota-skip.ts`）
- 修复 macOS 部署脚本 `update` 被服务自动改写的配置拦住的问题：服务升级客户端版本号时会改写 `config/default.yaml`，此前 `update` 只要发现本地改动就拒绝执行。现在由 `git pull --ff-only` 判断，新提交没改到的本地改动会保留并提示，只有新提交要覆盖本地改动时才停止（`scripts/deploy/macos.sh`、`scripts/deploy/README.md`）
- 修复用量已达 100% 的有余额账户状态来回跳变、并可能在未开启开关时消耗余额的问题：上游 `/codex/usage` 会把有 credit 的满额窗口报告为 `allowed` / 未达上限，而响应头又把同一窗口标为已达上限，此前只看 `limit_reached` 导致账户在「已用尽」和「有额度」之间切换。现在主窗口或周窗口用量达到 100% 且尚未到重置时间时也视为用尽：未开启「周额度用尽后使用余额」的账户会被跳过，不会消耗余额；已开启的账户稳定显示「使用余额中」并始终排在有额度账户之后。面板状态判断同步修改（`src/auth/quota-skip.ts`、`web/src/lib/accountStatus.ts`）
- 修复原生 Codex 生图请求被 400 拒绝的问题：`/v1/images/generations` 的 `quality` 此前只接受 `standard` / `hd`，原生 Codex 发送的 `auto` 和 GPT Image 的 `low` / `medium` / `high` 都会被拒，现在一并接受；generations 与 edits 的 `background` 新增 `transparent`（png / webp 透明背景）。上游映射不变，未知值（如 `quality: "ultra"`、`background: "checkerboard"`）仍在发往上游前返回 400。（`src/routes/shared/image-generation.ts`、`tests/e2e/images.test.ts`）

## [v2.1.x](https://github.com/icebear0828/codex-proxy/releases?q=2.1) - 2026-09-01 至今

### Changed

- 默认兜底模型 `model.default` 升级为 `gpt-6.3-astra`，默认图像宿主模型 `model.image_host_model` 升级为 `gpt-6.2-sol`，默认客户端版本同步至 `26.1209.21633`（build `38623`）。（`config/default.yaml`、`src/config-schema.ts`、`src/routes/images.ts`）
- 更新本地定价表 `config/model-pricing.yaml`：新增 `gpt-6.3-astra` / `gpt-6.2-sol` / `gpt-6.2-astra`（含短别名）定价，并同步 `gpt-6.1-sol` / `gpt-6.1-terra` / `gpt-6-sol` / `gpt-6-luna` 最新官方降价。（`config/model-pricing.yaml`）
- Dashboard Anthropic Setup 预设与 API Key 兜底目录同步至 `gpt-6.3-astra` / `gpt-6.2-sol` / `gpt-6-luna`，五语 README 与 API 文档对齐官方最新目录。（`web/src/components/AnthropicSetup.tsx`、`web/src/components/GeneralSettings.tsx`、`src/auth/api-key-catalog.ts`、`README*.md`、`API*.md`）

- Antigravity 及所有 API-key 上游的使用计数不再在请求热路径上同步写盘：`ApiKeyPool.markUsed()` / `recordUsage()` 与五小时用量窗口滚动改为内存更新后按 1 秒防抖批量持久化（对齐 `AccountRegistry` 既有模式），有 usage 的请求路径从最多两次同步 `writeFileSync` 降为零次；账号配置变更（增删、状态、标签、代理绑定、导入）仍立即落盘，优雅停机时 flush 待写计数。极端情况下进程崩溃最多丢失最近 1 秒的用量统计，账号与密钥配置不受影响。（`src/auth/api-key-pool.ts`、`src/index.ts`、`tests/unit/auth/api-key-pool.test.ts`）（#871）

- npm 分发渠道不再尝试发布到 npmjs 公共仓库：移除 `npm-publish.yml` 的 `publish-npm` job（该 job 此前只在配置了 `NPM_TOKEN` 时才真正发布），发布只保留 GitHub Packages（使用内置 `GITHUB_TOKEN`）。同时修正安装文档：中英文 README 不再直接给出 `npm install -g @icebear0828/codex-proxy`，改为说明 npmjs 未发布、推荐免认证的 Release 离线包 `codex-proxy-npm.zip`，并补充从 GitHub Packages 安装所需的 `read:packages` token 配置示例。（`.github/workflows/npm-publish.yml`、`.github/workflows/bump-electron.yml`、`README.md`、`README_EN.md`、`packages/npm/README.md`）

- 日志速度统计要求单次响应至少输出 100 个 token；低于该值的请求不再记录 tokensPerSecond，避免短回复因计时噪声产生失真速度并拉偏仪表盘平均值。（`src/logs/metrics.ts`）

- Lite 制品失败不再阻止核心桌面版本标记为 latest；发布通知会将该情况标为可选 Lite 失败。（`.github/workflows/release.yml`）

- 桌面端系统托盘图标改为单击即可打开主窗口，无需双击。（`packages/electron/electron/main.ts`）

- 测试命令现按宿主系统自动选择 Windows 或 Linux suite，并保留显式平台命令；两套共用测试发现和用例，Windows CI 同时运行 root 与 web suite。（`vitest.config.ts`、`vitest.shared-config.ts`、`.github/workflows/ci-quality.yml`）

- 测试命令现按宿主系统自动选择 Windows 或 Linux suite，并保留显式平台命令；两套共用测试发现和用例，Windows CI 同时运行 root 与 web suite。（`vitest.config.ts`、`vitest.shared-config.ts`、`.github/workflows/ci-quality.yml`）

- 仓库不再跟踪预编译的 native addon（`native/codex-tls.*.node`）与 CI 运行日志转储（`run-logs*.txt`）。这些是构建产物而非源码：各平台流水线都会重新编译 addon，源码运行也一直要求先执行 `cd native && npm install && npm run build`（README 已有说明），继续跟踪只会让过期的二进制被反复打包进发布产物。同时补齐 `.gitignore`（`logs/`、`coverage/`、`*.tgz`、`.env.*`、系统与编辑器临时文件等），避免同类文件再次误入库。

- 仓库不再跟踪预编译的 native addon（`native/codex-tls.*.node`）与 CI 运行日志转储（`run-logs*.txt`）。这些是构建产物而非源码：各平台流水线都会重新编译 addon，源码运行也一直要求先执行 `cd native && npm install && npm run build`（README 已有说明），继续跟踪只会让过期的二进制被反复打包进发布产物。同时补齐 `.gitignore`（`logs/`、`coverage/`、`*.tgz`、`.env.*`、系统与编辑器临时文件等），避免同类文件再次误入库。

- Antigravity OAuth 账号改由首页账号区管理；API Keys 页面不再提供 Antigravity 手动录入入口，已有 Antigravity 条目也不再显示在该列表中。（`src/routes/api-keys.ts`、`web/src/components/ApiKeyManager.tsx`）

- Antigravity OAuth 使用内置 client secret，常规使用无需设置 `ANTIGRAVITY_OAUTH_CLIENT_SECRET`；该变量仍可用于覆盖默认凭据。（`src/proxy/antigravity-upstream.ts`、`.env.example`、`README.md`）

- API Keys 第三方供应商模型列表缓存 TTL 从 7 天缩短至 1 小时；`POST /auth/api-keys/models` 新增 `force` 参数强制绕过缓存，响应新增 `fetchedAt` / `fromCache` / `stale` 字段；非强制刷新遇上游故障时降级返回过期缓存（`stale` 标记）而不是直接退回手动输入。（`src/auth/api-key-model-cache.ts`、`src/routes/api-keys.ts`）

- API Keys 添加面板模型清单新增手动「刷新」按钮与模型筛选框，显示模型数量与更新时间；刷新失败时保留当前列表。（`web/src/components/ApiKeyManager.tsx`、`shared/hooks/use-api-keys.ts`）

- API Keys 添加表单「供应商」标签更名为「供应商类型」；添加接口跳过已存在的（模型, key）组合并返回 `duplicates` 计数，同模型不同 key 仍允许添加以支持轮询。（`src/routes/api-keys.ts`、`shared/i18n/translations.ts`）

- No-Node Lite 制品格式从 tar.xz 改为 zip：Python zipfile deflate -9 极限压缩、条目确定性排序，`codex-proxy.sh` 以 0755 权限位写入；产物更名为 `codex-proxy-<版本>-no-node-lite-all-platforms.zip`，打包现依赖 Python 3。（`scripts/portable/build-portable.mjs`、`scripts/portable/test-portable.mjs`、`.github/workflows/lite-ci.yml`、`.github/workflows/release.yml`、`README.md` 及各语言版本）

- 统一各页面工具栏按钮风格：管理账号（`AccountBulkActions`）、API Keys（`ApiKeyManager`）、代理池（`ProxyPool`）、错误页面（`ErrorsPage`）的顶部与行内按钮全部改用 `accountToolbarControlClass` / `accountToolbarIconClass`，与首页账号列表工具栏保持一致；代理池及错误页面的文字操作按钮改为纯图标按钮（tooltip 保留文字），批量操作栏按钮样式一致化。（`web/src/components/AccountBulkActions.tsx`、`web/src/components/ApiKeyManager.tsx`、`web/src/components/ProxyPool.tsx`、`web/src/pages/AccountManagement.tsx`、`web/src/pages/ErrorsPage.tsx`）

- 官方模型识别改为按名称形态前缀放行（`gpt*` / `codex*` / `oN*`），不再要求模型已收录于本地 catalog：当后端/账号尚未下发的新官方模型（如 `gpt-6-astra`）被客户端请求时，不再返回 `404 model_not_found` 或静默回退默认模型，而是按原名透传交由上游裁决；`resolveModelId` 对官方形态模型原样解析、不回退默认。边界保持不变：非官方形态的未知模型仍 `404`，裸 `codex` 哨兵仍解析为默认模型（`src/models/model-store.ts`）。

- 点击「添加账户」不再立即弹出授权网页，改为弹出对话框展示授权 URL，提供「复制」与「打开链接」按钮，由用户自行选择打开时机；下方保留 RT（Refresh Token）输入与导入入口。（`web/src/components/AddAccount.tsx`、`shared/hooks/use-accounts.ts`）

### Added

- 完整支持 GPT-6.3（`gpt-6.3-astra`）与 GPT-6.2（`gpt-6.2-sol`、`gpt-6.2-astra`）模型系列：新增静态官方目录条目与内置短别名（`gpt-6.3 → gpt-6.3-astra`、`gpt-6.2 → gpt-6.2-sol`），Codex 富目录端点透传 6.3 新增能力字段（`minimal_client_version`、`supports_image_detail_original`、`use_responses_lite`、`supports_reasoning_effort_updates`、`node_repl_auto_review_required`）。（`src/models/model-store.ts`、`src/models/official-model-catalog.ts`、`src/models/codex-catalog.ts`）
- 全链路补齐 `persistent`（以及 `max`、`ultra`）推理等级支持：覆盖模型后缀解析、effort 排序与 clamping、定价后缀剥离、`/v1/chat/completions` 请求 schema、`POST /admin/general-settings` 校验、Ollama `think` 映射与 Dashboard UI；转发至 Anthropic / Gemini 上游时向上钳制为 `xhigh` / `32000` 而不再降级。（`src/models/model-store.ts`、`src/translation/shared-utils.ts`、`src/translation/codex-request-to-anthropic.ts`、`src/types/openai.ts`、`src/routes/admin/settings.ts`、`src/ollama/bridge.ts`、`src/auth/usage-pricing.ts`、`web/src/components/ApiConfig.tsx`、`web/src/components/GeneralSettings.tsx`）
- Ollama Bridge 优先使用 `/v1/models/:model/info` 返回的动态 `contextWindow` 并更新 6.3 / 6.2 / 6.1 兜底表。（`src/ollama/bridge.ts`）

- Antigravity 账号卡片的模型额度展示按 Google AI Pro 官方共享配额池分组：Gemini 与 Claude / GPT 各显示一条简洁概览（取该池内最受限模型的剩余百分比与重置时间），未知模型单独归入「其他模型」组、绝不并入主池；每组默认折叠，可展开查看全部原始 per-model 额度明细。纯展示层改动，不影响模型路由与配额判断逻辑；无任何模型上报剩余额度时显示占位符而不伪造 100%。（`web/src/components/AntigravityAccounts.tsx`、`shared/i18n/translations.ts`）（#874）

- 新增可开关的「安全策略熔断」（`policy_guard`，默认关闭）：上游安全检测拒绝某段对话后，代理记住该对话并对后续轮次直接返回 400，不再把同一段内容重复提交给上游——同一拒绝对话的上游提交恒为 1 次，避免重试放大违规上报导致封号。判定优先匹配结构化错误码（`cyber_policy` / `session_blocked_by_cyber_policy`），文本关键字兜底，HTTP 状态码仅作可选收窄（普通 403 仍按封号、429 仍按限流处理，仅当错误体命中码/文案才视为策略拒绝）；隔离按会话级「输入前缀包含」判定，历史被编辑或超过 TTL（默认 1 小时）自动解除。覆盖账号路径与 API-key / custom / 无账号回退上游路径（含流式终态帧与 collect 路径）。设置页新增「安全策略熔断」区块（开关/错误码/文案/状态码/TTL + 被拒绝对话列表与手动解除），新增管理端点 `GET/POST /admin/policy-guard-settings`、`GET /admin/policy-guard-quarantines`、`POST /admin/policy-guard-quarantines/reset`。（`src/proxy/policy-rejection.ts`、`src/proxy/conversation-quarantine.ts`、`src/routes/shared/`、`src/routes/admin/policy-guard.ts`、`src/config-schema.ts`、`config/default.yaml`、`web/src/components/PolicyGuardSettings.tsx`、`shared/i18n/translations.ts`）

- 支持定时从 LiteLLM 与 OpenRouter 自动同步模型计费价格表，支持多源 CDN/镜像动态拉取（`pricingTableURLs`）：服务端与客户端运行时无需升级版本即可动态加载最新模型价格，优先保证本地官方模型定价；支持解析 LiteLLM 原生格式与本项目格式，并自动持久化本地缓存。（`src/auth/pricing-sync.ts`、`src/auth/usage-pricing.ts`、`src/config-schema.ts`、`src/index.ts`、`.github/workflows/sync-model-pricing.yml`、`.github/scripts/sync-model-pricing.mjs`）

- Antigravity 支持模型列表新增 `gemini-2.5-pro` 支持。（`src/auth/antigravity-models.ts`）

- 桌面端服务设置新增「允许局域网访问」开关，无需手动编辑配置文件；开启前校验管理密钥，保存后提示重启，并展示可复制的多网卡 API 地址及实际运行端口。

- Electron 桌面端新增应用内更新流程：打包模式下（macOS 除外）自动发现新版本并静默下载，更新状态经 Node 桥接层暴露给服务端；Dashboard 顶栏实时显示桌面端更新进度（发现版本 / 下载百分比，文案覆盖 en / zh / zh-TW / zh-HK / ja），下载完成后点击顶栏提示或更新入口即可就地重启安装，无需手动打开 Release 页，应用失败时顶栏显示错误。`GET /admin/update-status` 新增 `desktop` 字段，`POST /admin/check-update` 同时触发桌面端检查，`POST /admin/apply-update` 在桌面端更新已下载时直接重启安装并返回 `{restarting: true}`。移除旧的弹窗提示（update dialog）与「已下载后退出时安装」逻辑，改为一律从页面内触发；桌面模式下设置页隐藏随之失效的「自动下载安装包」「显示更新对话框」开关（配置字段保留以兼容旧配置解析）。（`packages/electron/electron/auto-updater.ts`、`packages/electron/electron/main.ts`、`packages/electron/src/electron-entry.ts`、`src/desktop-updater.ts`、`src/routes/admin/update.ts`、`shared/hooks/use-update-status.ts`、`shared/i18n/translations.ts`、`web/src/App.tsx`、`web/src/components/GeneralSettings.tsx`）

- API Keys 支持自定义代理路由分配：可在添加与列表管理中为第三方 Key 单独绑定代理策略（全局默认、直连 bypass、自动轮询或指定具体代理节点），并新增 `PATCH /auth/api-keys/:id/proxy` 端点。（`src/auth/api-key-pool.ts`、`src/proxy/proxy-pool.ts`、`src/proxy/adapter-factory.ts`、`src/routes/api-keys.ts`、`web/src/components/ApiKeyManager.tsx`）

- 首页新增 Antigravity OAuth 账号管理和用量展示，按模型显示独立额度，并展示账号邮箱、套餐与模型数量；支持账号启停及按套餐选择 Cloud Code 请求端点。（`src/auth/api-key-pool.ts`、`src/proxy/antigravity-upstream.ts`、`src/routes/auth.ts`、`web/src/components/AntigravityAccounts.tsx`）

- 本地请求日志可镜像持久化到 `data/request-log.jsonl`，终态上游错误记录截断后的响应详情；错误文本与响应体中的凭据会脱敏并限制单条记录大小。日志仍受 `logs.enabled` 控制，清空日志时也会删除活动及轮转文件。（`src/logs/request-log-file.ts`、`src/logs/store.ts`、`src/logs/error-log.ts`、`src/routes/shared/direct-request-handler.ts`、`src/routes/shared/proxy-error-handler.ts`）

- 上游传输弱网韧性三件套（状态码 0 重试、流空闲看门狗、原生层请求取消）：其一,上游建流阶段的状态码 0 传输失败（连接被重置/拒绝等）现在按指数退避自动重试（默认 2 次,客户端断开即停止,`PreviousResponseWebSocketError` 续链错误不适用）,重试耗尽后以 502 干净报错,不再直接把传输失败当作"无可用账号";其二,新增 `tls.stream_idle_timeout_ms`（默认 120s,0 关闭）上游无进度看门狗,同时覆盖两阶段——响应 header 迟迟不到（预 header 挂起,超时后取消上游 send 并按可重试传输失败处理）与 body 字节间静默（首个 body 字节起计时,首 token 前的合法思考停顿不会被误杀）,触发后按流提前断开暴露给客户端并归因日志;其三,rustls 原生层新增 inflight 注册表与 `httpCancel(requestId)` 绑定（tokio watch 通道贯穿 header 与 body 两阶段）,看门狗触发/客户端断开/下游流取消/预 header 超时四条路径都会终止上游请求并回收连接,旧版 addon 无此导出时自动降级为原行为。netlab 弱网实验环境（`tests/netlab/`,mock 上游 + toxiproxy 注入 + 隔离 runtime）提供可重复场景与"连接回收"验收（mock `openConnections` 归零断言）,新增 `npm run netlab:baseline` 命令与 `scripts/native/smoke-addon.mjs` ABI 冒烟,`.github/workflows/native-ci-matrix.yml` 支持 fork 侧 win-msvc/linux-musl/darwin-arm64 三平台 addon 矩阵验证。（`src/tls/native-transport.ts`、`native/src/lib.rs`、`src/routes/shared/`、`src/config-schema.ts`、`config/default.yaml`、`tests/netlab/`、`scripts/native/`、`.github/workflows/native-ci-matrix.yml`）

> 暂无其他已记录的变更。

- 首页新增 Antigravity OAuth 账号区，支持按账号启用、停用和整组移除；授权成功后自动登记 Sub2API 支持的 Claude 与 Gemini 模型，添加弹窗显示模型清单和操作结果。（`src/auth/antigravity-models.ts`、`src/routes/auth.ts`、`web/src/App.tsx`、`web/src/components/AntigravityAccounts.tsx`、`web/src/components/AddAccount.tsx`）

- 主页「添加账户」弹窗新增 Antigravity Google OAuth 登录：使用 PKCE 生成授权链接，登录后粘贴浏览器的完整 localhost 回调 URL 即可交换并保存刷新令牌；默认绑定 Claude Sonnet 模型，也可填写多个模型 ID。（`src/auth/antigravity-oauth.ts`、`src/routes/auth.ts`、`web/src/components/AddAccount.tsx`）

- 新增 Antigravity OAuth Provider：通过刷新令牌接入，支持自动发现 Google Cloud Project ID、手动配置模型，并按 `antigravity:<model-id>` 路由聊天请求。（`src/proxy/antigravity-upstream.ts`、`src/auth/api-key-pool.ts`、`web/src/components/ApiKeyManager.tsx`）

- 模型列表支持 Codex 后端富元数据：运行时抓取的模型条目现在保留此前被丢弃的后端字段（`visibility`、`priority`、`supported_in_api`、`shell_type`、`service_tiers` / `default_service_tier`、`prefer_websockets`、`model_specialty`、`tool_mode`、verbosity 支持、`effective_context_window_percent`、truncation 策略 mode 等），并适配当前后端的对象形 `upgrade`（归一化为升级目标 slug + 完整迁移信息）。`/v1/models` 与 `/v1/models/:modelId` 在 OpenAI 标准字段之上以 snake_case 超集附带这些元数据（含 `display_name`、`description`、`supported_reasoning_efforts`、输入/输出模态），OpenAI 客户端忽略未知字段不受影响；Dashboard 的 `/v1/models/catalog` 与 `/v1/models/:modelId/info` 自动获得新字段。新增 `runtime` 模型来源标记运行时发现的 API Key 模型。（`src/models/model-store.ts`、`src/routes/models.ts`、`src/types/openai.ts`）

- 新增 Codex CLI 富目录端点 `GET /v1/models/catalog/codex`：返回下游 Codex CLI 可原生解码的 `{models: [ModelInfo]}` 形状（必填键 `slug` / `display_name` / `supported_reasoning_levels` / `shell_type` / `visibility` / `supported_in_api` / `priority` / `support_verbosity` / `truncation_policy` 恒有值，后端未上报的字段按 CLI fallback 语义补默认值）。把 provider 配置的 `model_catalog_url` 指向该端点即可让下游 Codex CLI 获得经代理的全量模型元数据；端点遵循 client key `allowed_models` 过滤，并并入静态目录与运行时发现的模型。（`src/models/codex-catalog.ts`、`src/routes/models.ts`、`README.md`）

> 暂无其他已记录的变更。

- `/v1/images/edits` 补齐账号登录模式支持（JSON 协议）：请求体为 Codex CLI `images/edits` JSON 协议——`{model, prompt, images: [{image_url: "data:image/...;base64,..."}], size?, quality?, background?, output_format?, output_compression?, moderation?, partial_images?}`，参考图 1–16 张（data: 或 https URL），`n` 仅支持 1，PNG 输出仅允许压缩值 100；代理将其转换为 Codex Responses Edit mode 请求（参考图以 `input_image` 内容块进入 user 消息 + `image_generation` 工具）经账号池执行，宿主模型取 `model.image_host_model`，响应仍为 OpenAI Images JSON 形状。API-key wire 行为不变（逐字节透传给上游 `/images/edits`，字段校验由上游决定）。（`src/routes/shared/image-generation.ts`、`src/routes/images.ts`、`tests/e2e/images.test.ts`、`API.md`）

- `/v1/images/edits` 接受 multipart/form-data 文件上传（OpenAI Images edits 标准格式）：`image`/`image[]` 文件段（可重复）、`prompt`/`model` 必填，可选 `size`/`quality`/`background`/`output_format`/`output_compression`/`moderation`/`partial_images`/`n`/`response_format`（仅 `b64_json`）。代理在入口将上传统一转换为 JSON 协议体后进入模型分发，API-key 透传与账号模式转换共享同一转换结果；`mask` 蒙版上游后端不支持、显式 400 拒绝（避免客户端误以为蒙版生效）；`/v1/images/generations` 收到 multipart 时返回 400 并提示仅 edits 支持。（`src/routes/shared/image-generation.ts`、`src/routes/images.ts`、`tests/e2e/images.test.ts`、`API.md`）

> 暂无其他已记录的变更。

- 新增 npm 分发渠道 `@icebear0828/codex-proxy`（#813）：`npm install -g @icebear0828/codex-proxy` 后以 `codex-proxy` 命令启动，功能与桌面版一致（Web 面板、账号管理、Ollama 桥接）；要求 Node.js 22.13+（内置 `node:sqlite`）。主包含 esbuild 单文件 bundle、前端资源与默认配置，各平台 TLS native addon（win32-x64/arm64-msvc、linux-x64/arm64 的 glibc+musl、darwin-x64/arm64）拆分为 `@icebear0828/codex-tls-<triple>` 平台包（与主包同 scope，loader 按 `CODEX_NPM_SCOPE` 解析），经 `optionalDependencies`（os/cpu/libc 字段）按系统自动选择，其他系统的二进制不下载（GitHub Packages 例外，见下文）；运行数据默认存于用户数据目录（与 Lite 非便携模式一致），`--portable` / `CODEX_PROXY_DATA_DIR` 可迁移。新增 `scripts/npm/stage-npm-packages.mjs` 打包脚本（主包 + 平台包，manifest 由 `packages/npm/package.json` 模板生成）与 `.github/workflows/npm-publish.yml`（tag 触发；6 平台矩阵构建（arm64 平台跑在免费 arm64 runner 上原生编译）+ 双架构 alpine 容器 musl 构建（含 cargo target 缓存）+ 打包冒烟 + 仅在上游仓库凭 `NPM_TOKEN` 发布，fork 运行时跳过发布并上传 tarball 产物）。npm 安装在后端被准确归类为 npm 分发模式：共享的 portable 启动器从所在包的 `manifest.json` 读取分发标识（Lite 清单无此字段、行为不变），`/admin/apply-update` 据此给出 `npm install -g @icebear0828/codex-proxy@latest` 升级指引，Web 更新弹窗提供一键复制该命令的按钮。预发布 tag（`vX.Y.Z-beta.*`）发布的包使用 npm `beta` dist-tag、不占 `latest`，`npm i -g` 始终安装最新稳定版。稳定 tag 现在由 bump 工作流显式 dispatch `npm-publish.yml`（bot 推送的 tag 不会触发下游工作流），未配置 `NPM_TOKEN` 时发布 job 绿色跳过、不打扰。 `napi build` 每次都会重新生成 loader、覆盖 scope 化的 require，构建后自动运行幂等脚本 `native/patch-loader.mjs` 恢复（本地与 CI 均得到与提交版一致的 loader）。包默认发布到 GitHub Packages（`npm.pkg.github.com`，用内置 GITHUB_TOKEN、无需外部 npm 账号；新包默认 private，而 GitHub 不提供更改包可见性的 API，需维护者在每个包的设置页手工一次性转 public，workflow 会输出 9 个直达链接；该 registry 的 npm 包即使 public 也必须用带 `read:packages` 的 token 认证安装，且会剥离 `libc` 元数据——Linux 上 glibc/musl 两个 addon 都会下载，loader 运行时按 `isMusl()` 选用正确的一个）。配置 `NPM_TOKEN` 后同步发布到 npmjs（免认证安装、平台过滤正常，仍是推荐的公开分发渠道）。tag 发布时还会把 9 个 tarball 与平台自识别安装脚本 `install.mjs` 打成 `codex-proxy-npm.zip` 附到该 Release（免认证下载、运行 `node install.mjs` 即全局安装，作为 npmjs 上线前的公开安装路径；README 通过 `/releases/latest/download/` 固定链接引用）。（`packages/npm/`、`scripts/npm/`、`scripts/portable/server.mjs`、`src/paths.ts`、`src/self-update.ts`、`src/routes/admin/update.ts`、`web/src/components/UpdateModal.tsx`、`.github/workflows/npm-publish.yml`、`.github/workflows/bump-electron.yml`、`tests/unit/npm/`、`native/patch-loader.mjs`、`scripts/npm/offline-install.mjs`、`tests/unit/self-update.test.ts`）

- Alpine 镜像（`latest-lite`）新增 linux/arm64 平台，补齐 #800 发布时披露的 amd64-only 缺口：`linux-arm64-musl` TLS addon 在 arm64 runner 的 Alpine 容器内原生构建（不交叉编译，避免 #805 类链接污染），与 x86_64 走同一套 readelf 校验；`Dockerfile.lite` 按目标架构只保留本架构可加载的 musl addon；lite 镜像发布改为 amd64+arm64 双平台 buildx，推送前对两个平台分别执行 dlopen + 空卷启动 + `/health` 冒烟。顺带两项构建优化：移除仅为 glibc 宿主机冒烟而构建的 gnu addon（打包冒烟改在 `node:22-alpine` 容器内直接使用 musl addon，每次发布少一次完整 Rust 构建），musl 容器构建接入 cargo target 缓存（命中时全量构建降为增量重建）。（`Dockerfile.lite`、`scripts/docker/stage-lite.mjs`、`.github/workflows/docker-publish.yml`、`native/package.json`）

> 暂无其他已记录的变更。

- API Keys 新增「备忘录」：保存第三方供应商的 API Key / Base URL / 协议 / 能力作为添加模板，模型清单随模板保存并可一键刷新；添加条目时点选备忘录即可预填表单并勾选模型（支持筛选），无需重复输入凭据，条目添加后与备忘录解耦（自持 key 快照，不影响现有路由与轮询）。提供「从现有条目生成备忘录」一键迁移（仅当存在未被覆盖的凭据组合时显示）。（`src/auth/api-key-memo-store.ts`、`src/routes/api-keys.ts`、`web/src/components/ApiKeyManager.tsx`、`shared/hooks/use-api-keys.ts`）

- API Keys 添加面板支持每日后台自动刷新备忘录模型清单（串行、逐备忘录强制直连上游，不同 token 的模型列表差异不会被 URL 级缓存污染），可通过 `api_keys.memo_auto_refresh: false` 关闭。（`src/memo-model-refresher.ts`、`src/config-schema.ts`）

- 新增基于 Alpine 的 Docker 镜像变体 `ghcr.io/icebear0828/codex-proxy:latest-lite`（及 `:sha-*-lite`、`<版本>-lite` tag；标签名 lite 仅为内部变体标识）：**功能与现有 Debian 镜像完全一致**，镜像只包含应用本体与运行时必需内容——`node:22-alpine` 基底、esbuild 单文件 bundle、前端资源、仅 Linux musl TLS addon（不含 gnu/Windows/macOS 文件、node_modules 与构建工具链），压缩拉取体积约为 Debian 镜像的 1/12.6（GHCR manifest 实测 57.2MB vs 722MB）；sqlite 使用 Node 22 内置 `node:sqlite`（node:20 alpine 未内置），健康检查用 Node fetch（无 curl）；与 Debian 镜像保持相同的 `/app` 目录布局、`./data`/`./config` 卷契约及空 config 卷自动播种（entrypoint 从 `/defaults` 拷贝），stock `docker-compose.yml` 仅替换 image tag 即可互换；发布流水线在 glibc runner 上借 gnu addon 完成冒烟测试后将其移出镜像构建上下文。（`Dockerfile.lite`、`scripts/docker/stage-lite.mjs`、`.github/workflows/docker-publish.yml`）
- No-Node Lite 在 Windows 缺少 WebView2 运行时且显式指定 `--mode=webview2` 时，新增经用户确认后的按需安装路径：从微软官方端点下载 Evergreen Bootstrapper（约 2MB），校验 Windows 可执行格式与 Authenticode 签名（须为 Microsoft 签发）后以 `/silent /install` 静默安装，下载器缓存于系统临时目录并复用；下载或校验失败时回退为打开官方安装页，仍支持 `CODEX_PROXY_WEBVIEW2_BOOTSTRAPPER` 指定本地安装器。（`scripts/portable/server.mjs`）

- 新增 Linux x64 musl TLS native addon 构建与验证流程，并将 `codex-tls.linux-x64-musl.node` 接入 No-Node Lite 的构建和发布包，使 Lite 可在 Alpine 等 musl Linux 环境中使用。（`native/package.json`、`scripts/native/`、`scripts/portable/`、`.github/workflows/native-musl-ci.yml`）

- 新增可选 No-Node Lite Browser/Server 发行版：保留现有 Electron 安装包不变，额外提供 `codex-proxy-<版本>-no-node-lite-all-platforms.tar.xz`，包含后端、前端资源、各平台 native addon 和启动器，支持无图形界面的 server 模式以及浏览器模式；Windows 通过 MSYS2 MinGW 构建 x86/x64 WebView2 host，并可选携带 Evergreen Bootstrapper。（`scripts/portable/`、`.github/workflows/lite-ci.yml`、`.github/workflows/release.yml`）

- 支持 OpenAI GPT-6 Astra 系列（`gpt-6-astra`、`gpt-6-astra-aeon` 及别名 `gpt-6`）与 GPT-Reserve（`gpt-reserve`）：内置静态模型元数据与推理级别定义（`/v1/models/catalog` 可见），`gpt-6` 别名解析到 `gpt-6-astra`，可路由性已由 #776 的名称形态放行覆盖；同步适配 1,050,000 上下文窗口、Ollama 桥接架构系列识别与官方定价估算（`src/models/model-store.ts`、`src/ollama/bridge.ts`、`config/model-pricing.yaml`、`README.md`）。

- 重构 Dashboard UI 视觉体系与设置交互逻辑：
  - 移除窗口顶部菜单栏，并将窗口标题统一为「Codex Proxy」（`packages/electron/electron/main.ts`、`web/index.html`）。
  - 全局优化浅色与深色色彩体系及统一系统/等宽字体层级渲染（`web/src/index.css`、`web/tailwind.config.ts`）。
  - 新增独立「信息」Tab 页（`#/info`），归拢 API 配置、Anthropic SDK 配置、代码示例及连通性测试只读卡片（`web/src/pages/InfoPage.tsx`、`web/src/navigation.ts`、`shared/i18n/`）。
  - 改版设置界面（`#/settings`）：重新组织分类设置项，升级为项级即时生效机制（修改后行内显示 `✅` 保存按钮，点击转圈加载，生效后平滑淡出，需重启项显示 `🔄 等待重启` 徽章），移除底部全局保存按钮（`web/src/components/`）。

- 请求日志新增「账号 / 后备」列：展示每条请求实际服务的账号（label / 邮箱 / ID 短标识），走了后备（备用账号重试或后备上游 apikey）时显示橙色「后备」徽章；详情抽屉同步展示账号信息（`src/logs/`、`src/routes/shared/proxy-*.ts`、`shared/hooks/use-logs.ts`、`web/src/pages/LogsPage.tsx`、`shared/i18n/`）。

- 首页「后备上游 (API Key)」卡片新增运行状态指示：请求切到后备（备用账号或后备上游）时卡片橙色高亮并脉冲闪动，显示「后备中」徽章；停止走后约 60 秒内自动恢复（`src/auth/fallback-state.ts`、`src/routes/accounts.ts`、`shared/hooks/use-accounts.ts`、`web/src/components/FallbackUpstreamCard.tsx`）。

- 通用设置新增「更新到测试版 (Beta)」选项（默认关闭）：开启后自动更新检查将包含测试版（GitHub Releases 预发布版本与 Docker `-beta.` 标签），Electron 客户端同步开启测试版通道（`config/default.yaml`、`src/routes/admin/`、`src/self-update.ts`、`web/src/components/GeneralSettings.tsx`、`shared/i18n/`）。

- 控制台新增日語 (ja)、繁體中文 (台灣, zh-TW)、繁體中文 (香港, zh-HK) 完整語言字典與本地化支援，並將頂部導航列語言切換升級為多語言下拉選擇器（`shared/i18n/`、`web/src/components/Header.tsx`、`shared/utils/format.ts`）。

- 新增「后备上游 (API Key)」账户类型：配置一个 baseUrl + apiKey，固定走 Responses 接口，仅在所有账号均不可用时作为最后兜底启用；添加账户弹窗可添加，账户列表末尾独占一行展示，支持卡片上编辑/删除，仅允许配置一个。（`src/auth/fallback-upstream.ts`、`src/routes/accounts.ts`、`src/routes/shared/proxy-handler.ts`、`web/src/components/FallbackUpstreamCard.tsx`、`web/src/components/AddAccount.tsx`）

### Fixed

- 修复 VS Code Copilot 等 Responses API 客户端在老 session 续聊时因失效 `previous_response_id` 持续报错的问题（#903）：当 `store: false` 物理 WebSocket owner 丢失/过期/跨账号不匹配或上游返回 `previous_response_not_found` 时，即使 `stream: true` 也返回标准 HTTP 400 JSON（`error.code: "previous_response_not_found"`）以便客户端自动清除旧标记并重发完整历史；同时在透传 `event: error` 与客户端 WebSocket 错误帧中补齐顶层 `code`/`message` 字段。（`src/routes/shared/proxy-retry-classifier.ts`、`src/routes/shared/proxy-error-response.ts`、`src/routes/shared/proxy-handler.ts`、`src/routes/shared/direct-request-handler.ts`、`src/routes/responses-passthrough.ts`、`src/routes/responses-websocket.ts`、`src/proxy/ws-transport.ts`、`src/proxy/ws-pool.ts`）

- 保留 Anthropic `tool_choice.disable_parallel_tool_use` 并在内部请求与 Anthropic 上游之间传递单工具调用限制；OpenAI 的 `parallel_tool_calls` 已可端到端透传。Gemini GenerateContent API 没有等价字段，现对显式 `parallel_tool_calls: false` 请求返回 400，而不是静默丢弃该限制。（#824）
- 保留 Anthropic 工具上的 `allowed_callers` 限制与 `strict` 校验标记，并在回发 Anthropic 上游时原样带回，不再静默丢失。（#818）
- 正确转换 Anthropic base64 与 URL 图片、将 Gemini URL 图片作为 `fileData` 发送；对当前不支持的 OpenAI 文件内容、Anthropic 文档/上传内容及无效图片块返回明确的 400，避免静默丢弃用户输入。（#825）

- 修复 `/v1/responses` 与 `/v1/responses/compact` 接口中 `string` 类型 `input` 被丢弃置空的问题，自动将其规范化包装为包含 `input_text` 的 user message，提升与 LiteLLM 等客户端的兼容性；修复 `/v1/responses` 在客户端省略 `stream` 参数时错误默认使用流式 SSE 的问题，使其按规范默认保持非流式 JSON 响应。Closes #866。

- 修复 npm 离线包 `codex-proxy-npm.zip` 从未附加到 Release 的问题：上传步骤的触发条件要求事件为 `push` 且 ref 为 tag，但稳定版发布是通过 `workflow_dispatch --ref <tag>` 触发的（bot 推送的 tag 不会触发工作流），条件永不成立，步骤被静默跳过，导致 v2.1.16 / v2.1.17 等稳定版 Release 缺少该资产、README 推荐的 `/releases/latest/download/codex-proxy-npm.zip` 链接返回 404。改为仅依据 ref 是否为 tag 判断。（`.github/workflows/npm-publish.yml`）

- 全局 Fetch Dispatcher 默认旁路回环地址（`localhost`、`127.0.0.1`、`::1`）并遵循 `NO_PROXY` 规范，解决断网或代理客户端开启时发往本机本地模型的请求被错误转发至代理导致连接失败的问题。（`src/proxy/fetch-dispatcher.ts`）

- 修复首页账户列表忽略 Antigravity 账户导致的空状态提示和账户数量统计不准确：仅有 Antigravity 账号时不再显示「暂无已连接的账户」，顶部「启用数 / 总数」与「全部」筛选计数也会同时统计 Codex 与 Antigravity 账号。（`web/src/components/AccountList.tsx`、`web/src/App.tsx`、`web/src/components/AccountList.test.tsx`）

- 修复日志窗口「出口模型」列显示本地处理后缀的问题（#848）：带 `-high` / `-fast` 等本地后缀的请求（如 `gpt-6-high`）此前在出口日志中显示为「解析后模型名 + 后缀」（`gpt-6-astra-high`），与实际请求上游的模型 ID 不符。现在出口模型一律取翻译层实际写出的模型 ID，复用既有模型解析逻辑（未新增后缀正则）；入口模型仍保留客户端原始请求名，客户端回显、推理等级、快速模式与路由行为均未改动。（`src/routes/shared/proxy-egress-log.ts`、`src/routes/shared/direct-request-handler.ts`、`src/routes/shared/streaming-handler.ts`、`src/routes/shared/non-streaming-helpers.ts`、`src/routes/shared/response-processor.ts`、`src/routes/shared/proxy-handler-utils.ts`、`tests/unit/routes/shared/direct-egress-model.test.ts`）

- dev→main 晋升现在可安全验证自动生成的 changelog-only 同步提交：仅当其父提交通过质量门禁且同步提交仅修改发布日志时，才继承 CI 绿灯并纳入已同步的 v2.1.x 发布说明；同秒的质量门禁记录按 run 编号确定最新结果。（`.github/scripts/check-promote-ci.sh`）

- Gemini / Antigravity 工具参数及结构化输出 schema 会剥除 Gemini 不支持的 JSON Schema 关键字；清理 Claude Code 工具定义中的 `prefixItems` 后，为缺少 `items` 的数组补充宽松 schema，避免上游 400。（`src/translation/codex-request-to-gemini.ts`）

- 修复原生 `/v1/responses` 带 `{"type":"message","role":"system"}` 的 input 被 Codex 上游以 `System messages are not allowed`（400）拒绝的问题；非流式下该 400 还会被误报为 `Codex returned empty responses`。现在 `CodexApi.createResponse()`（HTTP / WebSocket / WS→HTTP 降级共用）与 `createCompactResponse()` 在发往上游前把 input 中的 `system` 角色改写为 `developer`，不修改调用方对象，第三方 Responses/OpenAI/Anthropic/Gemini adapter 不受影响。（`src/proxy/codex-input-normalizer.ts`、`src/proxy/codex-api.ts`）

- 修复 Anthropic Messages 转 Gemini/Antigravity 时复杂工具声明被拒绝、工具选择配置被覆盖、工具结果丢失名称和原生 ID、图片被降为文本、工具结果与后续文本顺序错误的问题；保留工具调用签名（含前置思考 part），在缺失签名时使用 Gemini 官方兼容值，并明确拒绝畸形参数和无法配对的结果。（`src/translation/anthropic-to-codex.ts`、`src/translation/codex-request-to-gemini.ts`、`src/proxy/gemini-upstream.ts`）

- 修复 Codex 请求转发至 Anthropic Messages 时图片 data URI、函数工具定义和工具选择格式不匹配的问题：base64 图片改为 `source` 数据块，函数参数改为 `input_schema`，`required` 与指定函数选择分别映射为 `any` 与 `tool`。（`src/translation/codex-request-to-anthropic.ts`）

- 修复 Anthropic Messages 扩展思考预算达到或超过 `max_tokens` 时请求被拒绝的问题：新型号扩大输出上限，旧型号将思考预算限制在输出上限以内。（`src/translation/codex-request-to-anthropic.ts`）

- 修复 Responses 请求转发到 OpenAI Chat Completions 上游时的工具格式错配：函数工具定义与指定工具选择转换为 Chat Completions 包络，保留并行调用设置；自定义工具的调用、结果及流式事件保持对应；网页搜索工具映射到 `web_search_options`，不受支持的工具明确返回错误；结构化输出 schema 使用 Chat Completions 的 `json_schema` 包络。

- 修复 Gemini `functionCallingConfig.allowedFunctionNames` 未限制可调用函数，以及 Gemini 响应遗漏函数调用 ID 的问题；指定单个必选函数时保留该选择，并在流式与非流式响应中返回调用 ID。（`src/translation/gemini-to-codex.ts`、`src/translation/codex-to-gemini.ts`）

- Gemini 请求入口保留原生工具调用 ID，并在跨轮和并行同名工具调用时稳定匹配无 ID 的工具结果，避免错误关联或重复 ID。（`src/types/gemini.ts`、`src/translation/gemini-to-codex.ts`）

- 修复 OpenAI Chat Completions 请求的旧版 `function_call` 选择和 `parallel_tool_calls` 设置在转译为 Codex Responses 请求时丢失的问题。（`src/translation/openai-to-codex.ts`）

- Anthropic Messages 入站请求现在接受 `tool_choice: { type: "none" }` 和 URL 图片来源，并将其正确转为 Codex Responses 的工具选择与图片输入；工具结果中的 URL 图片也会保留。（`src/types/anthropic.ts`、`src/translation/tool-format.ts`、`src/translation/anthropic-to-codex.ts`）

- 修复显式 `previous_response_id` 会话在拥有它的池内 WebSocket 死亡后被本地永久判死的问题（#789）:此前 `acquireForResponse` 以 `missing_owner` / `dead` / `expired` / `transport` 旁路后直接抛 `PreviousResponseWebSocketError`,而显式续传既被排除在 strip-retry 之外(剥离会丢历史)、也不适用状态码 0 传输重试,错误一路落到兜底 502——同一会话后续每一轮都复用同一个死 id 反复 502,换模型也无法恢复,只能新开会话。现在这类"本地 owner 丢失但上游链可能完好"(响应通常在池连接死亡前已建成)的旁路会在全新 recovery WS 上原样重试同一次请求(不改动 prev id / 输入 / 账号),由上游裁决 id 是否仍有效;若上游返回 not-found,既有失效逻辑照常清除本地映射。`busy`(活兄弟分支串行化护栏)与 `account_mismatch` / `disabled` / `no_key`(跨账号 fail-closed 护栏)维持原语义不重试;每个请求最多重连一次,防止循环。(`src/routes/shared/proxy-retry-classifier.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-retry-classifier.test.ts`)

- 修复 Docker 部署下已有配置卷永远拿不到镜像新增默认文件的问题（#837）:标准版与 Lite 版 entrypoint 此前只在配置目录**完全为空**时从镜像 `/defaults` 复制一次，配置卷一旦被播种过，后续镜像升级新增的配置文件（如 `model-pricing.yaml`）就再也不会进入运行时配置目录——表现为 token 统计正常但估算成本恒为 0，旧版 `models.yaml` 等默认值同样不会更新。现在每次启动都按文件补种:递归 `cp -rn`（no-clobber）只补齐缺失文件，用户改过的文件与旧默认值一概不覆盖，嵌套新增文件（如 `prompts/` 目录内新增的提示词）同样补齐，并输出本次补种文件数;补种失败（目录不可创建或不可写）只告警、不阻断启动。路径可用 `CODEX_ENTRYPOINT_DEFAULTS_DIR` / `CODEX_ENTRYPOINT_CONFIG_DIR` 覆盖。（`docker-entrypoint.sh`、`scripts/docker/lite-entrypoint.sh`、`tests/unit/ci/docker-entrypoint-seed.test.ts`）

- 修复价格表加载失败完全静默、且失败产生的空价格表被进程永久缓存的问题（#837）:`src/logs/metrics.ts` 的 `getCatalog()` 捕获异常后静默把价格表设为 `{}` 并永久缓存，`annotateUsageCost()` 也特意吞掉 ENOENT 警告，用户容易把「价格表没加载」误认为「成本真的是 0」。现在加载失败会带实际文件路径与原因告警（按路径+原因去重、5 分钟冷却，避免每请求刷屏），空表只缓存 60 秒后重试，把缺失文件补进配置卷后无需重启即可恢复计价并输出恢复日志。（`src/auth/usage-pricing.ts`、`src/logs/metrics.ts`、`src/routes/shared/proxy-handler-utils.ts`、`tests/unit/logs/metrics.test.ts`）

> 暂无其他已记录的变更。

- 修复流式 API-key 上游错误被包装成 HTTP 200 的问题，保留真实错误状态；上游返回 429 时透传 `Retry-After`，让 Claude Code 等客户端按配额恢复时间退避。（`src/routes/shared/direct-request-handler.ts`）

- 修复流式请求失败时 HTTP 状态码被吞成 200 的问题：共享的 SSE 错误响应路径（`src/routes/shared/stream-error-response.ts`）只写了 `Content-Type` 等响应头，从未设置状态码，Hono 于是保留默认 200。上游拒绝、令牌过期、账号池耗尽等失败因此以“成功”状态返回，客户端与反向代理会把它当作正常完成，仅靠 SSE 错误帧无法触发重试或退避。现在状态码在响应体开始前写入上下文，三个调用点一并修正：直连上游的通用异常（502）、`respondWithProxyError` 的流式错误（原本按 500/503 传入却返回 200）、`respondWithNoAccount` 的流式无账号（503）。（`src/routes/shared/stream-error-response.ts`）

- Antigravity/Gemini 流只有在上游报告终止原因且产生文本或工具调用后才标记成功；提前结束和空输出会作为流错误返回，避免 Claude Code 收到伪成功的空响应。（`src/proxy/gemini-upstream.ts`）

- Antigravity OAuth 按 Google Cloud Code 返回的套餐选择请求端点：Pro / Ultra 账号使用 daily 端点，Free 账号仍使用 production 端点；loadCodeAssist 在生产端点遇到连接失败或 408 / 404 / 429 / 5xx 时回退到 daily，显式配置的 Base URL 保持优先。修复 CRLF SSE 分块解析，避免上游返回 HTTP 200 但下游收到空响应。（src/proxy/antigravity-upstream.ts、src/proxy/codex-sse.ts）

- Antigravity 遇到 Cloud Code 端点级 `Resource has been exhausted` 限流时自动切换备用 daily 端点重试；模型容量限流保持原样。

- Antigravity 请求会按上游兼容方式处理中性化后的 Claude Code / Codex 身份提示，并始终携带 Cloud Code 所需的工具配置和稳定会话 ID。（`src/proxy/antigravity-upstream.ts`）
- Antigravity OAuth 授权码换取令牌时使用程序自动探测到的代理；Google 网络不可达时提示检查代理或网络。（`src/proxy/fetch-dispatcher.ts`、`src/routes/auth.ts`）

- 修复 `/v1/images/generations` 被同名路由静默遮蔽的问题：API-key 辅助端点引入后，`responsesRoutes` 先于 `imagesRoutes` 挂载且 Hono 同路径先注册者胜出，导致账号登录模式下该端点恒返回 400 `unsupported_codex_auxiliary_route`，与 API.md 文档描述的账号模式生图流程不符。现在 Images 两条路由（generations / edits）由 `createImagesRoutes` 独家注册并按模型路由分发：模型命中声明 Codex JSON 辅助能力的 API-key provider 时继续逐字节透传给上游 `/images/*`（行为与原 aux 通道一致），其余可路由模型走账号模式 `image_generation` 工具转换；未路由模型返回 404 `model_not_found`。（`src/routes/images.ts`、`src/routes/responses.ts`、`src/index.ts`、`tests/e2e/images.test.ts`、`tests/unit/routes/responses-compact.test.ts`）

- 修复 OpenCode（Console Go，`opencode.ai/zen/go`）上游因缺少 `x-opencode-session` 请求头而拒绝请求的问题（#814）：Codex / Kilo Code 等客户端直连时会携带该头与真实 User-Agent，经代理转发后被丢弃或覆盖。现由代理识别 OpenCode 上游，透传客户端原始 `x-opencode-session` 与 User-Agent；客户端未提供会话头时，以每个对话稳定的标识符自动补上（`src/proxy/opencode-headers.ts`、`src/proxy/codex-responses-upstream.ts`、`src/proxy/responses-upstream.ts`、`src/proxy/openai-upstream.ts`）。

- 修复 `latest-lite` 等 Alpine 镜像在 x86_64 上启动即崩溃（`Error loading shared library ld-linux-x86-64.so.2: No such file or directory`，#805）：镜像发布流水线此前在 glibc runner 上以 musl target 交叉编译 `codex-tls.linux-x64-musl.node`，aws-lc 等 C 依赖仍被链接到 glibc，产出名为 musl 实为 glibc 的二进制，在 Alpine 中无法加载。现改为在 `napi-rs/nodejs-rust:lts-alpine` 容器内原生构建（与 Lite zip / Release 流水线一致），并新增 readelf glibc 依赖断言与**推送到远程仓库前**的本地冒烟门禁测试（镜像自带 Node 下 dlopen addon + 空卷启动 + `/health`）。（`.github/workflows/docker-publish.yml`）


- 完善 Token 刷新错误与过载流关闭处理：将 `refresh_token_invalidated` 纳入永久失效错误避免无效轮转；流关闭事件中可重试的 `server_is_overloaded` 不再持久化到错误日志（`src/auth/refresh-scheduler.ts`、`src/logs/stream-close-event.ts`）。
- 废弃的 `/api/v2/auth/login` 与 `/api/v2/app/version` 端点改为返回 410 响应及迁移提示，便于区分旧客户端探测并避免误记为服务端故障（`src/routes/web.ts`）。

- 修复发布 Docker 镜像内根 `package.json` / `package-lock.json` 仍保留旧版本的问题：构建时将解析出的 `PROXY_VERSION` 同步写入包元数据，并让 Docker smoke test 校验运行时版本与包元数据一致（`Dockerfile`、`.github/scripts/sync-package-version.mjs`、`.github/workflows/ci-docker.yml`）。

- 修复第三方供应商模型列表长期不更新导致新模型（如 gpt-6）最长 7 天不可见的问题：原缓存按 URL 共享、TTL 7 天且无任何刷新入口，现默认 1 小时 TTL 并提供手动强制刷新与每日自动刷新。（#802）

- **确定性的工具 schema 校验错误不再被当成可重试的 5xx。** 真实复现：Claude Code 内置 Artifact 工具的 JSON Schema 用了上游校验器不认的正则语法，上游报 `Invalid schema for function 'Artifact': ... is not a 'regex'.`；这类错误重放多少次都是同一个结果，不是传输抖动，但上游把它报成 5xx，而 `withRetry` 只按 `status >= 500` 判定可重试（Claude Code 客户端自己的 502 退避重试同理），于是交互式会话被无限重试拖住、用户拿不到任何回答。新增 `isDeterministicSchemaOrParamErrorBody()` / `classifyRawUpstreamError()`（`src/proxy/error-classification.ts`）：命中这类文本特征时把 5xx 改写成 400，`withRetry` 因此不再重试；只对 5xx 生效，不影响真正的传输层 5xx，也不把 4xx（401/402/429…）的既有语义压平成 400。接入点：原始 HTTP 错误路径（`codex-api.ts` 的 `createResponseViaHttp` / `createCompactResponse`、`anthropic-upstream.ts`、`gemini-upstream.ts`、`openai-upstream.ts`、`responses-upstream.ts`、`codex-responses-upstream.ts`）与 SSE/WS 事件错误路径（`codex-api-error-from-event.ts` 的 `codexApiErrorFromEvent`）共用同一份判据，不再各自维护。
- **转发工具 schema 前清掉上游正则引擎编译不了的 `pattern`，不再因此被上游拒收整个请求。** 真实复现：Claude Code 2.1.265+ 内置 Artifact 工具的 `field` 参数 pattern 同时含 `\p{Cc}` 这类 Unicode 属性转义和 `(?!__.*__$)` 负向前瞻，`collection` / `doc_id` 参数也各带一条 `(?!`；GPT 系上游用 RE2（从设计上不支持前瞻），多数厂商的 JSON Schema 校验器则把 `\p{...}` 判成 `is not a 'regex'`，于是上游在收到请求那一刻就拒收整个请求——Artifact 是默认自带工具，每一轮正常对话都失败。新增 `sanitizeSchemaPatterns()`：复用既有的 `walkSchema` 递归管线（不另写第二份遍历器），对含 `\p{` / `\P{` / `(?=` / `(?!` / `(?<=` / `(?<!` / `(?>` / `(?(` 的 `pattern` **整键删除**，`patternProperties` 的**键名**是正则、命中同样删掉整个条目；覆盖位置包括 `properties` / `patternProperties` / `$defs` / `definitions` / `items`（对象与 draft-07 数组两种写法）/ `prefixItems` / `oneOf` / `anyOf` / `allOf` / `if`-`then`-`else`-`not`，以及既有遍历器从不进入、但值同样是 schema 的 `additionalProperties` / `unevaluatedProperties` / `unevaluatedItems` / `propertyNames` / `contains` / `dependentSchemas` 条目（这些扩展位置只在清 pattern 时下钻、且下钻时不带 `additionalProperties` 注入，以免改变结构化输出的既有行为）。选择整键删除而非改写：`(?!__.*__$)` 在 RE2 里无法等价表达，而 `pattern` 只是校验约束、不是工具的功能定义，删掉不影响工具可用性；也**不按上游模型区分**（实测 claude-* / qwen3.8 / kimi-k3 本可通过）——清洗发生在路由之前、拿不到最终命中的上游（换号/降级都可能改），模型白名单必然过时，能保留的合法 `pattern` 仍然保留。三条协议的工具参数路径（Anthropic / OpenAI / Gemini）统一经 `normalizeSchema()` 接入。（`src/translation/shared-utils.ts`、`src/translation/tool-format.ts`）

- 修复 Docker 镜像版本号显示错误（容器内始终回退到过期的 `package.json` 版本而非实际发布版本，#794）：#673 重构 `docker-publish.yml` 时移除了产生 `outputs.version` 的步骤，而 #677 引入的 `--build-arg PROXY_VERSION` 仍引用该输出，导致注入值为空。恢复 "Resolve image tags" 步骤的 `version` 输出（tag 构建取 tag 本身，分支构建取 `package.json` 与最新 stable tag 的较大者），并在 checkout 中启用 `fetch-tags` 以保证分支构建能读到历史 tag；新增 workflow 输出引用完整性测试防止同类回归。（`.github/workflows/docker-publish.yml`、`tests/unit/ci/workflow-outputs.test.ts`）
- 修复 No-Node Lite zip 制品全部条目以 STORE（不压缩）模式写入的问题：传给 `writestr()` 的 `ZipInfo` 会忽略归档级压缩配置并默认 `ZIP_STORED`，导致制品体积约为正常 deflate -9 的两倍以上（实测 18.8MB → 3.6MB 量级）；现在为每个文件条目显式设置 `compress_type = ZIP_DEFLATED` 与 `compresslevel=9`，归档级测试新增"文件条目必须为 deflate 且压缩率有效"的防回归断言（`scripts/portable/build-portable.mjs`、`scripts/portable/test-portable.mjs`）。
- 修复 Dashboard 底栏在更新状态尚未缓存时无法显示 Codex Desktop 版本的问题，并更新 2026 年版权文案。

- 修复速率限制重置卡（Reset Cards）在请求转发后从控制台消失的问题：被动响应头更新 quota 时保留已知的 `reset_credits_available`，并在重置卡查询与消耗逻辑中同步更新账号配额缓存（`src/auth/account-registry.ts`、`src/auth/active-quota-refresher.ts`、`src/routes/accounts.ts`）。

- 修复 Dashboard 顶部导航栏与侧栏「Codex Proxy」左侧品牌图标错误的问题：将手绘六边形 SVG 替换为官方 Logo 图片（`web/public/icon.png`），与桌面端 / Web 应用图标保持一致。（`web/src/components/Header.tsx`、`web/src/components/Sidebar.tsx`）

- 修复上一条改动后在桌面 / 生产构建中品牌图标与 favicon 仍显示裂图的问题：后端 Web 路由对非哈希资源改为显式读文件返回（此前挂载在精确路径上的 `serveStatic` 无法推导相对路径，`/icon.png`、`/favicon.ico` 始终 404）。（`src/routes/web.ts`）

- 修复并统一桌面端与 Web 端应用图标与 Logo：生成包含 Windows 完整多分辨率的 `icon.ico`、Web `favicon.ico` / `icon.png`，Electron 主进程窗口配置中注入应用图标并移除 `electron-builder` 的 `signAndEditExecutable: false` 以确保可执行文件与任务栏/桌面快捷方式正确嵌入图标；统一 Dashboard 顶部导航栏 Logo 为品牌立方体图标。（`packages/electron/`、`web/`、`scripts/build/generate-ico.ps1`）

- 移除 Dashboard 顶部导航栏与侧栏重复展示的「服务运行中」状态徽标（`web/src/components/Header.tsx`）。

### Removed

- No-Node Lite 包内不再携带 Evergreen Bootstrapper（`tools/MicrosoftEdgeWebView2Setup.exe`，约 2MB）：WebView2 安装改为运行时按需下载（见 Added）；删除 `scripts/portable/download-webview2-bootstrapper.mjs` 与 `npm run download:webview2-bootstrapper`，CI 不再下载、签名校验或打包该安装器。（`scripts/portable/`、`package.json`、`.github/workflows/lite-ci.yml`、`.github/workflows/release.yml`）

## [v2.0.x](https://github.com/icebear0828/codex-proxy/releases?q=2.0) - 2026-03-25 至 2026-08-31

### Added

- 为 `/v1/responses` 端点添加客户端 WebSocket 支持：接受 `ws://<host>:<port>/v1/responses` 的升级请求并用 Bearer 令牌鉴权，将客户端的 `response.create` 帧代理到现有上游 Codex WebSocket 并把响应事件以 JSON 流式回传；HTTP POST + SSE 仍作为回退保持不变，并在关闭路径中一并关闭该 WS 服务器。（#681）

- 新增 E2E 测试覆盖账号 CRUD、管理员设置、Dashboard 登录三条关键 HTTP 路径（47 个新用例）：`tests/e2e/accounts.test.ts`（list / add / delete / reset-usage / label / cookies / batch-delete / batch-status / export / quota-warnings）、`tests/e2e/admin-settings.test.ts`（rotation / settings / general / quota 四组 GET+POST）、`tests/e2e/dashboard-login.test.ts`（login / logout / status + 速率限制）。（closes #376 partial）

- Dashboard 新增侧栏导航布局，并支持在设置中切换回顶部标签栏旧版布局（`web/src/App.tsx`、`web/src/components/Sidebar.tsx`）。

- `codex-responses` API-key wire 补齐 Codex 客户端 JSON 辅助端点：standalone Web Search `/v1/alpha/search`、远程压缩 `/v1/responses/compact`、图片生成/编辑 `/v1/images/generations|edits`（同时支持无 `/v1` 别名）。所有请求按 body `model` 走现有 UpstreamRouter，仅允许声明该能力的 adapter，使用固定 method/path 白名单并替换为上游 API key；JSON body、状态码和响应体透明转发，过滤 hop-by-hop 与 `Set-Cookie` 响应头，未知路径 fail-closed。

- 自定义 API Key 新增可选 `codex-responses` wire：针对要求 Codex 客户端上下文的标准 Responses API 上游，使用 Bearer API key、Codex 会话/窗口/安装实例元数据与 SSE；不改变现有 `chat` / `responses` 默认行为，也不支持 Embeddings。

- 新增按账号显式启用的 Codex `session_id` 指纹收敛模式，默认保持关闭；启用后仅将 HTTP/WebSocket 的上游 `session_id` 收敛为账号级稳定值，不合并 installation、conversation、window、turn 或 prompt-cache identity。Dashboard 提供风险确认开关，账号切换、空响应重试与 failover 均继承各自账号配置，旧持久化数据和非法模式安全回退为 `off`。（`src/auth/`、`src/proxy/codex-api.ts`、`src/routes/shared/`、`web/src/components/AccountCard.tsx`）

- 日志可观测性与性能监控增强：为项目日志页面与数据链路添加全方位的可观测性指标捕获，包括首字延迟（TTFT）、单次预估金额（USD Cost）、Token 吐字生成速率（tok/s）、总执行耗时（Latency/Duration）及详细 Token 用量（Prompt / Completion / Reasoning / Cache Hit Rate）。在 Dashboard Logs 页面新增顶部可观测性概览看板（平均首字延迟、平均吐字速率、平均总耗时、总预估金额、Token 吞吐及请求成功率）、增强型列表表格列与 4 宫格性能详情抽屉；支持一键清空内存日志；补齐中英双语国际化支持。（`src/logs/metrics.ts`、`src/logs/store.ts`、`src/logs/entry.ts`、`src/routes/shared/streaming-handler.ts`、`src/routes/shared/non-streaming-handler.ts`、`src/routes/shared/direct-request-handler.ts`、`web/src/pages/LogsPage.tsx`、`shared/hooks/use-logs.ts`、`shared/i18n/translations.ts`）

- Release Notes 改为 LLM 双语生成（替换并删除此前的逐词替换字典 `translate-notes.js`，机翻词盐根因）：新增 `summarize-release-notes.mjs` 调 OpenAI-compatible endpoint（secrets：`RELEASE_NOTES_BASE_URL/API_KEY/MODEL`）按 Electron 用户视角输出「✨ 本次更新」中文亮点 + 英文对照 + 折叠完整 commit 清单；输出强校验（JSON 契约、必须含 CJK、条数上限），LLM 不可用/校验失败时回退按 type 分组的纯英文列表，脚本永不非零退出（notes 问题不阻塞发版）；notes 过滤规则对齐 bump 的 `SKIP_RELEASE_PATTERN`（排除 chore/docs/ci/test/refactor/style）；已用真实 gateway 连调 3 次验证双语产出（`.github/scripts/summarize-release-notes.mjs`、`.github/scripts/generate-release-notes.sh`、`tests/unit/ci/summarize-release-notes.test.ts`、`tests/unit/ci/release-notes-script.test.ts`）

- CI 发版通知 webhook：release 成功/失败、promote 成功/ff 前提破坏时 POST 纯文本到 `NOTIFY_WEBHOOK_URL` secret（ntfy 开箱可用）；secret 未配置时静默跳过、永不阻塞流水线（`.github/scripts/notify-webhook.sh`、`.github/workflows/release.yml`、`.github/workflows/promote-dev-to-master.yml`）

- 自定义 API Key 的 Upstream protocol 新增 Anthropic Messages / Gemini generateContent 选项，并支持对应 base URL、模型列表获取与底层转发（`shared/hooks/use-api-keys.ts`、`src/auth/api-key-model-cache.ts`、`src/proxy/adapter-factory.ts`、`web/src/components/ApiKeyManager.tsx`）。

- 修复并支持自定义 Anthropic & Gemini Upstream Base URL 与 ProxyPool 健康检查 URL（硬编码审计与修复）：在 `config-schema.ts` 的 `providers.anthropic` 和 `providers.gemini` 中添加可选的 `base_url` 字段，且在 `tls` 中添加 `health_check_url`（默认为 `https://api.ipify.org?format=json`）。通过构造函数将配置传入 `AnthropicUpstream` 和 `GeminiUpstream` 并在请求中动态调用；修改 `ProxyPool` 的 `healthCheck` 获取动态的健康检查 URL。新增 `tests/unit/proxy/adapter-factory.test.ts` 与 `tests/unit/config-schema.test.ts` 相关测试以保障 TDD。（`src/config-schema.ts`、`src/proxy/anthropic-upstream.ts`、`src/proxy/gemini-upstream.ts` 、`src/proxy/adapter-factory.ts`、`src/index.ts`、`src/proxy/proxy-pool.ts`、`tests/unit/config-schema.test.ts`、`tests/unit/proxy/adapter-factory.test.ts`）

- Web 前端测试接入 CI 门禁:`web/` 是独立 package(非 root workspace)、用自己的 vitest(jsdom),其组件测试此前不被 root `npm test` 收录、不在任何自动化里跑。新增 root `test:web` 脚本(`cd web && npx vitest run`)和 `ci-quality.yml` 独立 `frontend-tests` job(`cd web && npm ci` + vitest),把现存 7 个 web 测试文件 16 用例纳入 PR 门禁;并给 `web/vite.config.ts` 补 `preact/devtools` / `preact/debug` alias——`@preact/preset-vite` 会把这两个 import 注入 `shared/` 文件,干净 `npm ci`(CI)从 web/ 外解析不到会在 import 阶段直接炸(本地因根 node_modules 有 preact 兜底而测不出)(`package.json`、`.github/workflows/ci-quality.yml`、`web/vite.config.ts`)

- 第三方 API key 新增上游协议(wire)选择：OpenAI-family provider(`openai` / `openrouter` / `custom`)默认走 Chat Completions(`/chat/completions`，DeepSeek/Kimi/GLM 等只支持这一种),可显式 opt-in 走原生 Responses API(`/responses`，OpenAI 官方及支持 Responses 的网关用,保真度更高、少一次有损转换)。`ApiKeyEntry` 新增 `wire: "chat" | "responses"` 字段(旧数据 / anthropic / gemini 迁移为 `chat`);新增 `ResponsesUpstream` 适配器(近透传——内部表示本就是 Responses 形态,POST `/responses`,parseStream 直接透传原生 SSE);请求体按**白名单**只转发标准 Responses 生成字段(model/input/instructions/reasoning/tools/tool_choice/parallel_tool_calls/text/service_tier/prompt_cache_key/store),codex 内部路由字段、`client_metadata` 以及 OpenAI org 绑定的 `include: reasoning.encrypted_content` 一律不外发,`store:false` 保留(禁止第三方留存)。**已知限制**:`previous_response_id` 不转发(它是 chatgpt.com 作用域的 `resp_*`,第三方无法解析,直连路径本就无 affinity),即第三方 Responses 后端不支持服务端续链,与 Chat Completions 一致。转发集 = `CodexResponsesRequest` 上的生成字段全集;codex-proxy 内部模型从不携带的标准 Responses 控制项(temperature/top_p/max_output_tokens/stop/seed/response_format 等)因此不外发,与 chat wire 行为一致。`adapter-factory` 按 `wire` 在 `OpenAIUpstream` / `ResponsesUpstream` 间分流,anthropic/gemini 忽略 `wire`;**明确不做自动 fallback**(首请求延迟翻倍 + 各家错误语义不一 + 流式中途切不回)。Dashboard 添加 key 表单对 OpenAI-family 显示 Upstream protocol 选择器(默认 Chat Completions),并提示多数第三方只支持 Chat Completions。新增 `tests/unit/proxy/responses-upstream.test.ts`(5)、`tests/unit/proxy/adapter-factory.test.ts`(3,wire 路由)、`api-key-pool` wire 默认 + 旧数据迁移用例、`ApiKeyManager.test.tsx` wire 选择器用例(`src/proxy/responses-upstream.ts`、`src/proxy/adapter-factory.ts`、`src/auth/api-key-pool.ts`、`src/routes/api-keys.ts`、`shared/hooks/use-api-keys.ts`、`web/src/components/ApiKeyManager.tsx`)

- CORS allowlist 配置：新增 `server.cors` 配置项和 `CORS_ALLOWED_HOSTS` 环境变量，允许指定外部 hostname 访问 API 兼容路由；配置支持纯 hostname 或带 scheme 前缀两种写法；loopback 始终放行不受 allowlist 影响。（#596，感谢 [@aeltorio](https://github.com/aeltorio)）

- Docker entrypoint 自动检测 `CODEX_ARCH`：`uname -m` 映射 `aarch64→arm64`、`x86_64→x64`，未知架构直通；已预设时不覆盖。（#595，感谢 [@aeltorio](https://github.com/aeltorio)）

- TLS 改用 OS 证书库（`rustls-tls-native-roots`）：corporate SSL inspection / Cloudflare Access Zero Trust 环境下 proxy 可直接使用系统信任的 CA 而无需额外配置。（#599，感谢 [@FlavienKlr](https://github.com/FlavienKlr) 提供 Windows + Cloudflare Access 实测验证）

- 代理配置面板新增"粘贴 URL"模式：添加代理时可直接粘贴完整 URL（`http://user:pass@host:port` 或 `socks5://...`），无需逐字段填写；前端切换按钮中英双语；修复 `handleAdd` `useCallback` 缺失 `urlMode`/`newRawUrl` 依赖导致 URL 模式完全无法提交的问题；`resetForm` 现在同时重置 `urlMode` 状态（`web/src/components/ProxyPool.tsx`、`shared/hooks/use-proxies.ts`、`shared/i18n/translations.ts`）

- Dashboard 新增 Plus / Pro / PAYG 账号的 credit 余额可视化与账号池总览（Phase 1，零新增上游 traffic）：`CodexUsageResponse.credits` 此前被打成 `unknown` 全量丢弃，现在 `toQuota()` 把 `has_credits / unlimited / overage_limit_reached / balance` 解析进新 `CodexQuota.credits` 槽，并把 `balance` 从 upstream 的十进制字符串转成 number（malformed payload 防御性返回 null 而不是 NaN）；`AccountRegistry.updateCachedQuota` 在收到不带 credits 字段的 quota（passive header path）时保留之前已知的 credit 余额，防止每次 `/codex/responses` 响应抹掉初始 warmup 拿到的余额；新增 `usage_stats.credits_per_usd` 配置项（默认 25，即 1000 credits = $40），dashboard 端按此换算 USD 显示。前端 `AccountCard` 在 `has_credits=true` 或 `unlimited=true` 的账号上新增一行 Credit Balance（balance + USD 换算 或 "Unlimited" 标签 或 overage 红字提示），Plus 账号 has_credits=false 时整行不渲染；新增 `PoolOverview` 卡片在 `/` 主页 AccountList 上方汇总账号池：active / quota_exhausted 数量、所有携带 credits 的账号余额合计与 USD 折算、secondary used% 最高的账号 + 重置时间。新增 `formatCredits` / `creditsToUsd` / `formatUsd` 共享格式化工具，shared 类型 `AccountQuota.credits` 透传到前端。新增 `tests/unit/auth/quota-utils.test.ts` 5 个 credits 用例、`tests/unit/auth/account-pool-quota.test.ts` 2 个 updateCachedQuota credits-preserve 用例、`shared/utils/__tests__/format-credits.test.ts` 11 个格式化工具用例、`tests/unit/web/pool-overview-stats.test.ts` 7 个聚合算法用例、`tests/unit/config-schema.test.ts` 补 `credits_per_usd` 默认值断言。i18n 中英新增 8 个新键（`src/proxy/codex-types.ts`、`src/auth/types.ts`、`src/auth/quota-utils.ts`、`src/auth/account-registry.ts`、`src/config-schema.ts`、`src/proxy/codex-api.ts`、`shared/types.ts`、`shared/utils/format.ts`、`shared/i18n/translations.ts`、`web/src/App.tsx`、`web/src/components/AccountCard.tsx`、`web/src/components/PoolOverview.tsx`）

- 第三方 API key 增加 capability 分层与 OpenAI-compatible embeddings 代理：旧 key 自动按 `chat` 迁移，新增/导入/导出支持 `capabilities`，`/v1/embeddings` 只使用显式标记 `embeddings` 的 OpenAI/OpenRouter/custom key 并直连上游 `/embeddings`；Dashboard API Keys 表单新增 Chat / Embeddings 复选框和手动模型输入，避免静态 catalog 卡住 embedding/custom model。启动时无持久 key 也会创建 runtime router，后续在面板添加的 key 无需重启即可参与 chat 直连；chat 直连模型在配置 `proxy_api_key` 时补齐代理 key 校验。新增单元、前端表单和真实 OpenRouter embeddings 3 连 E2E 验证（`src/auth/api-key-pool.ts`、`src/routes/api-keys.ts`、`src/routes/embeddings.ts`、`src/proxy/upstream-router-bootstrap.ts`、`src/routes/chat.ts`、`web/src/components/ApiKeyManager.tsx`、`tests/unit/routes/embeddings.test.ts`、`web/src/components/ApiKeyManager.test.tsx`）

- Account transfer compatibility with Cockpit Tools / Sub2API / CPA: normalized quota windows now include `remaining_percent` while preserving `used_percent`; successful `GET /auth/accounts/:id/quota` calls update cached quota; account import accepts Cockpit Tools portable objects, direct `accessToken` / `refresh_token`, Sub2API exports, raw arrays, and `text/plain` token lines; account export adds `format=cockpit_tools|sub2api|cpa` alongside existing `full|minimal`; Dashboard import/export now sends JSON or token-line files without forcing `{ accounts: [...] }` and exposes the export format selector. Docs now record the `/backend-api/wham/usage` active quota path and compatibility formats (`src/auth/quota-utils.ts`, `src/proxy/rate-limit-headers.ts`, `src/routes/accounts.ts`, `src/services/account-transfer-formats.ts`, `shared/account-transfer-client.ts`, `shared/hooks/use-accounts.ts`, `web/src/components/AccountImportExport.tsx`, `docs/architecture/auth/quota.md`, `docs/architecture/auth/import-export.md`, `docs/todo/cockpit-tools-quota-import-export.md`).

- 支持 Dashboard 配置模型映射与本地自定义模型目录：`data/local.yaml` 可把客户端模型名映射到 Codex 模型、带 provider 前缀的第三方模型或已有 `model_routing` 目标；Dashboard → Settings → 模型映射可直接增删 alias 并热加载后端；`model.custom_models` 可把自定义 Codex-compatible ID 加入 `/v1/models/catalog` 并支持 `-fast` / `-high` 等后缀。ModelStore 会用本地 alias 覆盖静态 `config/models.yaml` alias，UpstreamRouter 会在内置 Claude/Gemini 自动路由前解析 alias，并在直连 provider 请求中把 outgoing `model` 改写为映射目标。新增 schema / model-store / upstream-router / route direct guard / Dashboard 组件测试覆盖配置默认值、静态 alias 覆盖、custom catalog、provider target 路由、四类直连接口（Chat / Messages / Responses / Gemini）的目标模型透传和 UI 持久化（`src/config-schema.ts`、`src/models/model-store.ts`、`src/proxy/upstream-router.ts`、`src/routes/admin/settings.ts`、`src/routes/chat.ts`、`src/routes/messages.ts`、`src/routes/responses.ts`、`src/routes/gemini.ts`、`web/src/components/ModelAliasSettings.tsx`、`tests/unit/config-schema.test.ts`、`tests/unit/models/model-store.test.ts`、`tests/unit/proxy/upstream-router.test.ts`、`tests/unit/routes/general-settings.test.ts`、`tests/unit/routes/upstream-auth-bypass.test.ts`、`web/src/components/ModelAliasSettings.test.tsx`）

- Stream-close 事件结构化落盘到 Errors tab + 审计 log：`premature stream close` / `stream-client-abort` / `stream-client-disconnect` / `stream-error` 此前只走 `console.warn` 进 `dev-YYYY-MM-DD.log`，需要 grep 才能定位，且生产模式没有 tee；新增 `src/logs/stream-close-event.ts` 把这些事件同时写到 `data/error-log.jsonl`（Errors tab 按签名分组 + 角标计数）和 `logStore`（`/admin/logs` 审计流）。覆盖 7 个调用点：`proxy-handler.ts` 两处 client abort + 一处 `UpstreamPrematureCloseError`（带 eventCount / hadReasoning / responseId / variantHash）、`response-processor.ts` 两处（`client-write-failed` 带 writtenChunks/Bytes/lastSentEvent；`upstream-error` 带 upstreamStatus）、`responses.ts` 两处 `streamPassthrough` 内部 EOF（rid / accountEntryId / variantHash 通过 `FormatAdapter.streamTranslator` 的 `streamContext` option 由 `response-processor` 透传，其它 adapter 兼容性接收并忽略）。顺手修 `error-log.ts:readAppVersion` 在 config 未加载时崩溃（unit-test 路径会撞到），改为 try/catch 兜底回退 "unknown"。新增 `tests/unit/logs/stream-close-event.test.ts` 6 个单测覆盖 4 种 kind + 缺失 rid 兜底 + numeric upstreamStatus → audit status 透传 + direct upstream provider/path；Errors tab 展开分组时会显示 sample context。下次复现 premature close 直接看 Errors tab 按 `StreamUpstreamPrematureClose` 分组拉 rid + account + closeCode，不用再 grep dev 日志（`src/logs/stream-close-event.ts`、`src/logs/error-log.ts`、`src/routes/shared/proxy-handler.ts`、`src/routes/shared/response-processor.ts`、`src/routes/responses.ts`、`tests/unit/logs/stream-close-event.test.ts`）

- Opt-in 上游请求/响应 dumper：新增 `src/utils/debug-dump.ts`，环境变量 `CODEX_PROXY_DEBUG_DUMP=1` 启用时把每次上游请求 + 流式 chunk + 终止状态 + 错误写入 `/tmp/codex-proxy-dump-<startupMs>.jsonl`（一行一事件）；未启用时所有 hook 是 `if (debugDumpEnabled())` 守护下的纯 boolean check，零开销。在 `src/routes/shared/proxy-handler.ts` 加 1 个 hook（`request`，含 rid/tag/entryId/conv/implicitResumeActive/resumeReason/payload），在 `src/routes/shared/response-processor.ts` 加 3 个 hook（`upstream-chunk` 截断到 16KB、`stream-finish` 含 chunks/bytes/sawTerminal、`stream-error` 含 status/msg/body 截断到 4KB）。**privacy 警告**：dump 文件包含完整 request payload（含用户 prompt）和上游响应，路径在启动时打印一次提示 sensitive 性质。日常排查"账号轮换重试风暴" / "premature stream close" 等偶发错误时 opt-in 启用，问题复现后再 opt-out

- Pre-publish artifact smoke 拦在 stable 之前（#479）：`release.yml` 把 4 个平台（mac arm64 / mac x64 / win / linux）的 Pack step 从 `--publish always` 改成 `--publish never`，新增跨平台 smoke step 用 `.github/scripts/electron-smoke.sh` 启动打包好的 binary、tail 日志拿 `Server started on port N`、curl `/health`、清进程；smoke 失败直接阻塞 `gh release upload`，artifact 不会进 GitHub Release（坏的就不发）。Linux 装 `libfuse2 + xvfb` 起虚拟显示，Windows 用 `win-unpacked/*.exe` 跳过 NSIS 安装；smoke 失败时通过 `actions/upload-artifact@v4` 把日志保留 7 天给排查。新增 `tests/unit/ci/electron-smoke-script.test.ts` 6 个单测，覆盖脚本的 fail-loud 路径（缺 RUNNER_OS / RELEASE_DIR / AppImage / 不支持的 OS），保证脚本本身坏掉时不会沉默通过。CI 时间增量约 +5 分钟（Linux 最快，Windows 需研究 GHA windows-latest 的 GUI 启动行为，首次 PR 可能要回炉）（`.github/scripts/electron-smoke.sh`、`.github/workflows/release.yml`、`tests/unit/ci/electron-smoke-script.test.ts`）

- Dashboard Errors tab + Header 浮起 badge + 渲染进程错误捕获（observability，#480 PR-2）：新增 `Errors` tab（按 `name + first stack frame` 聚合，按 last_seen 降序，可展开看 sample stack；折叠后只显示一行）；Header 右侧多一个红色 pulsing badge 显示未读错误数（>99 显示 `99+`），点击跳 `#/errors`；渲染进程注册 `window.addEventListener('error')` + `unhandledrejection` 在 `main.tsx` `render()` 之前，每条事件 fetch POST `/admin/error-logs/report`（不走 IPC，复用同源 dashboardAuth）；`useErrorLogs` / `useErrorLogsCount` hook 30s 轮询；i18n 中英双语；`mark all read` 按钮调 `/admin/error-logs/seen` 推进 cursor；新增前端 web bundle +8KB gzipped（`web/src/error-capture.ts`、`web/src/pages/ErrorsPage.tsx`、`shared/hooks/use-error-logs.ts`、`web/src/App.tsx`、`web/src/components/Header.tsx`、`web/src/main.tsx`、`shared/i18n/translations.ts`、`tests/unit/web/error-capture.test.ts`、`shared/hooks/use-error-logs.test.ts`）

- 本地 uncaught error log（observability foundation，#480 PR-1）：进程级 `uncaughtException` / `unhandledRejection` 自动落盘到 `data/error-log.jsonl`，单 backup 滚动（默认 10MB → `error-log.1.jsonl`），`context` 经 `redactJson` 脱敏 token / cookie / api_key / oauth；新增 4 个 admin 端点 `/admin/error-logs`（按 `name + first stack frame` 聚合）/ `/admin/error-logs/raw`（裸 JSONL tail）/ `/admin/error-logs/count`（含 unread）/ `/admin/error-logs/seen`（推进读游标）/ `/admin/error-logs/report`（renderer / 外部 POST 上报）；`uncaughtException` 走 `setImmediate(throw)` 保留 Node 默认崩溃语义，不会静默吞掉 fatal；新增 schema 节 `observability: { local_error_log: bool=true, max_log_bytes: int=10485760 }`；前端 Errors tab + 浮起 badge 由 PR-2 跟进（`src/logs/error-log.ts`、`src/routes/admin/error-logs.ts`、`src/config-schema.ts`、`src/index.ts`、`tests/unit/logs/error-log.test.ts`、`tests/unit/routes/admin/error-logs.test.ts`）

- Dev 默认把 stdout/stderr tee 到 `logs/dev-YYYY-MM-DD.log`（`src/utils/log-file.ts` + `src/utils/install-dev-logger.ts`，`src/index.ts` 顶部 side-effect 引入）：之前 dev 日志只活在 `tsx watch` terminal 的 scrollback 里，关窗或滚出去就找不到，排查上游偶发 422 之类的错误拿不到证据。新模块按天打开 append fd，patch `process.stdout.write` / `process.stderr.write` 同步写入文件 + 调原函数；prod (`NODE_ENV=production`) / 测试 (`VITEST` / `NODE_ENV=test`) / `CODEX_PROXY_FILE_LOG=0` 三档 opt-out，`logs/` 已被 `*.log` gitignore 覆盖。`tests/unit/utils/log-file.test.ts` 7 个用例覆盖 stdout/stderr tee、目录递归创建、uninstall 还原、append 不截断、默认文件名格式

- Dashboard 用量页新增「时段命中率（Range Hit Rate）」卡片：基于当前选中时间窗口聚合 `cached_tokens / input_tokens`，与原本的全局累计「Cache Hit Rate」卡并列，方便对比近窗口与历史命中率（`web/src/pages/UsageStats.tsx`、`shared/i18n/translations.ts`）

- Dashboard 用量页新增独立的「Hit Rate Over Time」图：每个 bucket 渲染命中率折线 + 数据点 dot，hover 可见 `cached / input`；`input=0` 的 bucket 自动跳过（不渲染 0% 假命中），单数据点也用 dot 保证可见性（`web/src/components/UsageChart.tsx`）

- Usage history `five_min` granularity（5 分钟桶）+ Dashboard 新增「5 min」粒度选项与「Last 1h / 6h」时间窗：snapshot 默认 5 分钟一记，新粒度等同于一桶一快照，方便排查刚发生的请求；旧的 hourly/daily 不变，按 granularity 自动收敛兼容窗口（`src/auth/usage-stats.ts`、`src/routes/admin/usage-stats.ts`、`shared/hooks/use-usage-stats.ts`、`web/src/pages/UsageStats.tsx`）

- 共享纯函数 `formatHitRate` / `sumWindow` / `formatUsageNumber` 抽到 `shared/utils/usage-stats.ts`，配套 vitest 单测覆盖边界（input=0 → "—"、<0.01% 截断、windowed 求和等），UsageChart 与 UsageStats 复用同一份格式化逻辑（`shared/utils/usage-stats.ts`、`shared/utils/__tests__/usage-stats.test.ts`）

- WebSocket 连接池新增 keepalive ping + liveness 检测（`src/proxy/ws-pool.ts`）：每个 `PersistentWs` 默认 25 s 发一次 WS ping 帧（`DEFAULT_PING_INTERVAL_MS`），抵消上游 LB / NAT / 防火墙的 idle timeout 静默 RST；同时跟踪 `lastActivityAt`（pong 或任何 message 都算 proof of life），超过 `livenessTimeoutMs`（默认 = 2.5 × ping interval ≈ 62.5 s）无上游信号则主动 `markDead`，避免下次 acquire 复用一个已经"OPEN 但实际死了"的连接。E2E 验证（设备 a → 本机 8080）：单 WS 撑满 10 轮 + 70 s idle gap，turn 6 跨越 gap 后 hit 仍 99.6%（与 turn 5 持平），0 次 `liveness timeout` 误杀。Busy 时跳 ping（streaming data frame 已 keepalive）。`pingIntervalMs: 0` 或 `livenessTimeoutMs: 0` 各自独立可禁用（`tests/unit/proxy/ws-pool.test.ts` 共 11 个新单测覆盖：ping 节奏 / dead 后停 / readyState 守卫 / busy 跳过 / 错误吞咽 / liveness 误杀 / pong 重置 / message 重置 / 默认值边界等）

- `promote-dev-to-master.yml` 新增 `force_skip_soak` 手动 input（`.github/workflows/promote-dev-to-master.yml`）：原本 soak 检查取的是 dev HEAD 的 commit timestamp ≥ 24 h，正常 merge 节奏下每次新 commit 都会 reset 时钟，导致 master 长期卡死收不到 dev 的更新（实测多个 PR 堵了一周没晋升）。新 input 仅在手动 `workflow_dispatch` 时可用、默认 false（保持原 soak 行为）；schedule cron 走默认 false 不受影响。仅在 sync-back / merge commit "时间新但内容稳定" 的紧急晋升场景使用

- 图像生成请求计数（成功 / 失败分流）：`AccountUsage` 新增 `image_request_count` / `image_request_failed_count`（含 window 维度）。请求时检测 `tools[].type === "image_generation"`，release 时按 `tool_usage.image_gen.output_tokens` 是否 > 0 分流到成功 / 失败计数；Free 账号被静默剥工具、上游 4xx/5xx、EmptyResponse 等失败路径也会写入 failed 计数。`/admin/usage-stats/summary` 新增 `total_image_request_count` / `total_image_request_failed_count`，Dashboard 用量页新增「Image Requests」卡片显示 `N ok · M failed`，AccountCard 在有图像活动时显示窗口请求成功 / 失败行

- 图像生成 token 独立计数：上游 `tool_usage.image_gen.{input_tokens, output_tokens}`（`gpt-image-2` 单独账）从前一直被丢弃，现在贯穿全链路 —— `parseResponseData` / `extractImageGenUsage` 解析、`AccountUsage` 累加（含 window 维度）、`UsageSnapshot` / `UsageBaseline` 持久化、`/admin/usage-stats/summary` 暴露 `total_image_input_tokens` / `total_image_output_tokens`、Dashboard 用量页新增「Image Tokens (in/out)」卡片，AccountCard 在该账号有图像消费时多显示一行窗口图像 token；老 `usage-history.json` 缺新字段以 0 兜底，向后兼容

- 图像生成真实压测：`tests/real/image-generation.test.ts`（vitest, `npm run test:real`）跑 `{gpt-5.4-mini, gpt-5.5} × {1024×1024, 3840×2160}` 矩阵，每组合 2 并发 × 2 轮断言 SSE 完整事件链 + 图片 base64 长度阈值 + `tool_usage.image_gen.output_tokens > 0`，最后校验 `/admin/usage-stats/summary` 的 image token 增量；`tests/bench/image-gen-bench.ts` 提供同矩阵的 p50/p95/min/max + 图像与主模型 token 均值 markdown 表

- Dashboard 用量统计新增「缓存命中率」卡片：聚合所有账号 `cached_tokens / input_tokens` 比例，附带绝对值提示。后端 `AccountUsage` 与 `UsageSnapshot` 持久化 cached tokens（含 window 维度），`/admin/usage-stats/summary` 与 `/history` 同步暴露 `total_cached_tokens` / `cached_tokens` 字段；老数据以 0 兜底

- 发版流程引入 `dev` 分支 + beta channel：`bump-electron-beta.yml` 在 dev push 时打 `vX.Y.Z-beta.SHA` tag 出预发布包；`promote-dev-to-master.yml` 每天 14:00 UTC 检查 dev soak ≥24h + CI 绿后 fast-forward 到 master，再由现有 `bump-electron.yml` 出 stable tag (`.github/workflows/`)

- `update.allow_prerelease` 配置项（默认 `false`）：开启后本地 Electron 通过 electron-updater 接收 beta channel 推送的预发布版本，便于自己的安装实测 dev 改动 (`src/config-schema.ts`、`packages/electron/electron/auto-updater.ts`、`config/default.yaml`)

- `config/models.yaml`: `gpt-5.5` (Plus-only general-purpose chat) and `gpt-image-2` (Plus-only image-generation backend) entered the static catalog

- `CodexModelInfo.outputModalities` optional field on the model catalog interface to flag image-gen models apart from chat models (`src/models/model-store.ts`, `BackendModelEntry.output_modalities` also added for backend passthrough). `/v1/models/catalog` defaults missing values to `["text"]` so API output matches the documented contract.

- README 新增图像生成小节 + 模型表 Output 列；`API.md` / `API_CN.md` 补 `image_generation` 工具参数矩阵、事件流、编辑模式文档

- Dashboard: new Logs tab to inspect ingress/egress requests, with enable/pause controls, filters, search, and details panel.

- 控制台新增日志页面：支持启用/暂停、方向筛选、搜索与详情查看，便于排查请求流向。

- `auth.tier_priority` 配置项：按 plan 类型排序账号选择优先级（如 `["plus", "pro", "team", "free"]`），高优先级 tier 的账号在有可用时始终优先选择；默认 `null`（不启用），与所有轮转策略兼容 (#348)

- `server.trust_proxy` config option (default `false`): when enabled, the real client IP is read from `X-Forwarded-For` / `X-Real-IP` headers instead of the raw socket address. Required for users who expose codex-proxy via tunnel software (frp, ngrok, etc.) so that dashboard auth works correctly — previously all tunnel traffic appeared as `127.0.0.1` and bypassed authentication even when `proxy_api_key` was set (#350)

- 第三方 API Key 管理：支持 Anthropic / OpenAI / Gemini / OpenRouter 预设模型 + 自定义 provider，每个 key 绑定一个具体模型，运行时动态路由（优先于 config 固定 key），LRU 轮转多 key 负载均衡
  - REST API：`GET/POST /auth/api-keys`、`GET /auth/api-keys/catalog`、`POST /auth/api-keys/import`、`GET /auth/api-keys/export`、批量删除、label/status 管理
  - Dashboard 新增 API Keys tab：表单添加（御三家下拉选模型 / custom 手填）、import/export、toggle 启停、删除
  - 持久化 `data/api-keys.json`，UpstreamRouter 优先级 0 匹配 pool entry

- 加强伪装：Rust native transport（reqwest + rustls），TLS 指纹精确匹配真实 Codex Desktop；补齐 `x-openai-internal-codex-residency`、`x-client-request-id`、`x-codex-turn-state` 请求头

- 账号探活：`POST /auth/accounts/health-check` 批量健康检查 + `POST /auth/accounts/:id/refresh` 单账号刷新，通过 OAuth refresh 探测存活状态，带 stagger 延迟和并发控制

- Session affinity：同一对话链路由到同一账号，修复 `previous_response_id` 跨账号失效问题

- `prompt_cache_key`：每个对话链生成唯一 UUID 传递给后端，启用 prompt cache

- WebSocket 请求新增 `include: ["reasoning.encrypted_content"]`（reasoning 开启时自动设置）

- 请求级监控日志：affinity hit/miss、payload 大小、usage 统计、大 payload 告警

- E2E 测试：proxy-routes（36 cases）、dashboard-auth（9）、batch-label（11）、admin-general（11）、debug-routes（5）—— 覆盖率从 51% 提升至 ~75%

- 单元测试：config-loader（16 cases）、config-schema（10）、codex-models（9）

- account-import service 测试补充 RT rotation/fallback 2 cases

- Claude Code Setup 卡片：Dashboard 按 Opus/Sonnet/Haiku/自定义 层级一键复制环境变量（推荐模型 gpt-5.4 / gpt-5.3-codex / gpt-5.4-mini）

### Fixed

- 修复 `/v1/responses` 与 `/v1/responses/compact` 在客户端指定未收录模型时静默回退默认模型、响应 `model` 字段误报为默认模型的问题：与 `/v1/chat/completions` 行为一致，未识别模型返回 `404 model_not_found`；`codex` 哨兵与配置默认模型仍正常回退默认。（`src/routes/responses.ts`、`src/routes/responses-compact.ts`、`src/models/model-store.ts`，关联 issue #660）

- 修复 GPT-5.6 的 `-max` / `-ultra` 推理后缀未被模型解析器识别的问题，并同步更新中英文 README 的 Pi 配置示例。

- Docker 镜像版本号显示错误（始终显示 2.0.77 而非实际发布版本）：`docker-publish.yml` 构建时通过 `--build-arg PROXY_VERSION` 将版本注入镜像，`Dockerfile` 将其写入 `ENV PROXY_VERSION`，`getProxyInfo()` 优先读取该环境变量，容器内无 `.git` 时也能正确报告版本。（#677，关联 issue #676）

- 修复首页已连接账户卡片的代理选择器在窄屏下横向溢出（`web/src/components/AccountCard.tsx`）

- 用量统计页面的折线图改为平滑曲线，提升趋势查看体验（`web/src/components/UsageChart.tsx`）

- 代理选择器不再显示已禁用的代理，批量均分仅使用 active 代理（`web/src/components/{AccountCard,AccountTable,BulkActions,RuleAssign}.tsx`）

- 修复默认 hosted tools 的协议兼容：按工具 `type` 通用判重，保留 Anthropic Messages 在全局默认列表为空时的 Web Search fallback，基于最终注入后的工具统计图片请求，并将默认 `image_generation` 结果分别转换为 Anthropic `tool_use` 与 Gemini `inlineData`；新增路由、翻译、集成测试及真实上游 Web Search / 图片生成连续 3 次验证。（`src/routes/shared/default-tools.ts`、`src/routes/{chat,gemini,messages,responses}.ts`、`src/translation/codex-to-{anthropic,gemini}.ts`、`tests/{unit,integration,real}`）

- Retry early upstream `server_error` responses once on a different account before streaming, while preserving already-started streams and formatting errors according to client protocol.

- 修复 `promote-dev-to-master` 将同一 commit 上历史 Electron release 失败记录误当作当前 CI 失败的问题：晋升门禁现在只读取该 commit 最新的 `ci-quality.yml` 结果，并支持分页读取 workflow runs，避免一次临时发布下载错误在成功重试后永久阻塞 `dev → master`，并补充回归测试（`.github/scripts/check-promote-ci.sh`、`.github/workflows/promote-dev-to-master.yml`、`tests/unit/ci/promote-ci-gate.test.ts`）

- 修复上游 WebSocket 首帧 `server_is_overloaded` 被当作普通 SSE 错误透传、最终表现为 `stream disconnected before completion` 的问题：现在在 HTTP 响应提交前映射为 503，进入账号切换/有限重试；已产生输出后不重放请求，且 `response.completed` 后的异常关闭不再误报未完成流。（`src/proxy/error-classification.ts`、`src/proxy/ws-pool.ts`、`src/proxy/ws-transport.ts`、`src/routes/shared/proxy-error-handler.ts`、`src/translation/codex-api-error-from-event.ts`）

- 修复 Dashboard Errors tab 的“全部标记已读”和“删除”操作被 Settings Bearer-token middleware 拦截成 401 的问题；`/admin/error-logs*` 统一交给 dashboard session auth，避免 cookie 登录会话被误判失效并跳回登录页。（`src/routes/admin/settings.ts`、`tests/integration/error-logs-dashboard-auth.test.ts`）

- 修复 release notes 生成脚本在 LLM endpoint 不可达时可能被 60s 默认请求超时拖慢测试的问题；新增 `RELEASE_NOTES_REQUEST_TIMEOUT_MS` 仅用于覆盖该脚本请求超时，生产默认仍为 60s。（`.github/scripts/summarize-release-notes.mjs`、`tests/unit/ci/summarize-release-notes.test.ts`）

- 修复并强化 WebSocket 消息流的生命周期管理：通过缓冲早期元数据帧（如 `response.created`），延迟解析 HTTP 响应，从而解决由于内部限流事件导致的提前解析和挂起问题，并在重构中排除了首字时间（TTFT）超过 20s 会引发超时的隐患。（#678，感谢 [@zyycn](https://github.com/zyycn)）

- 修复 promote soak 饿死：旧规则要求 dev HEAD 本身 ≥24h，活跃开发期每个新 commit 重置时钟导致 master 长期不晋升；新增 `select-promote-candidate.sh` 改为晋升「最新的、已泡满 24h 的 dev first-parent commit」（新鲜提交留在 dev 继续 soak、次日跟进），CI 门禁逐候选回退找绿；`force_skip_soak` 仍直接取 dev HEAD（`.github/scripts/select-promote-candidate.sh`、`.github/workflows/promote-dev-to-master.yml`、`tests/unit/ci/select-promote-candidate.test.ts`）

- 修复 Docker 版本镜像被覆盖：`docker-publish.yml` 此前在 master 分支 push 时用 `max(package.json, 最新 stable tag)` 决定版本号，14:00 promote 后会用「晚于 tag 的代码」重打 `ghcr.io/...:vX.Y.Z` 镜像（镜像内容 ≠ git tag）；现在分支 push 只打 `latest` + `sha-<short>`，版本镜像仅由 `bump-electron.yml` dispatch 带 `tag` 输入、从 tag 源码构建（`.github/workflows/docker-publish.yml`、`.github/workflows/bump-electron.yml`）

- 修复 release 空 body 窗口：`release.yml` notes 生成从最后一个 job 提前为第一个 job，此前 upload 步骤先 `gh release create --notes ""`、notes job 挂掉则 release 永久空 body（更新弹窗里用户看到空白）；stable release 创建时 `--latest=false`，全部平台 smoke 通过后才翻 `--latest`（构建窗口内 `/releases/latest` 始终指向上一个完整版本，auto-updater 不会撞到零资产 release）；构建全挂时自动删除零资产 release（保留 tag 可重试），防止 beta 渠道解析到空版本；顺带 release/build job Node 版本统一到 22（与 ci-quality 一致）（`.github/workflows/release.yml`）

- 修复自定义 API Key 原生 wire 的 provider/wire 一致性问题：后端拒绝 built-in provider 的无效 wire/baseUrl 组合，custom 模型缓存按 wire 隔离，Anthropic 模型发现改用 x-api-key，Anthropic 上游请求接入 fetch dispatcher，Embeddings 路由拒绝 custom Anthropic/Gemini wire，并在前端切换 custom wire 时清空旧模型列表（src/routes/api-keys.ts、src/auth/api-key-model-cache.ts、src/proxy/anthropic-upstream.ts、src/routes/embeddings.ts、web/src/components/ApiKeyManager.tsx）。

- 修复 Windows 本地缺少 POSIX shell 时 CI 脚本单测失败、Electron bundle 动态导入路径以及 `full-update` 子进程启动路径含空格的问题（`tests/unit/ci/*`、`packages/electron/__tests__/build.test.ts`、`scripts/build/full-update.ts`）。

- 修复 Settings → API 配置默认模型下拉混入写死、别名和过期权限模型的问题：模型目录改为使用当前成功拉取的账号/plan 快照与缓存快照，成功刷新后不再增量保留已失效模型；缓存按 plan 持久化以保留未刷新 plan 的冷启动 fallback，并避免本地 custom models 被写入 backend cache；同时过滤非文本 chat 模型（`config/models.yaml`、`src/models/model-store.ts`、`src/routes/models.ts`、`shared/hooks/use-status.ts`）。

- 修复了 Electron 强制覆盖 `server.host` 配置的问题：不再于启动 server 时硬编码 `host: "127.0.0.1"`，使其能正常使用配置文件 `local.yaml` 以及环境变量 `CODEX_PROXY_HOST` 的设置（`packages/electron/electron/main.ts`、`tests/unit/config-local-override.test.ts`）

- 修复了当启用 `skip_exhausted` 模式时可能造成配额耗尽账号”死锁假死”以及本地被动重置引发”重置时间漂移”的隐患：通过新增 `ActiveQuotaRefresher` 后台主动心跳服务，对耗尽或重置前后的账号定期带 Jitter 主动校验；同时引入 “Drift-Defense” 防漂移验证，在本地脑补清零后，强制触发一次上游验证后再安全放行。（`src/auth/active-quota-refresher.ts`，`src/routes/shared/proxy-handler.ts`，`tests/integration/proxy-handler.test.ts`）

- 修复了在会话亲和降级或账号切换时可能触发上游”连锁封号（cascading ban）”的安全隐患：当由于首选账号（拥有上一个 `previous_response_id` 对应的会话）不可用而发生 Failover 切换到新账号时，现在会主动在请求发送前剥离 `previous_response_id` 和 `turnState`，并清理旧的 Affinity 关系，避免将带有其他账号的会话标识发往上游导致连锁关联封号风险。（`src/routes/shared/proxy-handler.ts`，`tests/integration/proxy-handler.test.ts`）

- 修复大上下文会话流式响应卡死（#597）：客户端经 ngrok / cloudflared 等隧道访问时，大上下文（~32-50K）下 gpt-5.x 在 reasoning 阶段可能数十秒不产出任何 output 字节，期间 SSE 连接全程静默，被隧道 / LB / NAT 的 idle 超时静默 FIN（日志表现为 `client-abort`），客户端表现为卡死、重启代理无效、只能砍历史降低上下文。`response-processor.ts` 的 `streamResponse` 现在在静默间隙按 `HEARTBEAT_INTERVAL_MS`（默认 15s，远低于常见 30-60s idle 超时）写入 SSE 注释行 `: ping\n\n` 保活——注释行被所有 SSE 解析器忽略，不污染 OpenAI/Anthropic/Gemini/Responses 任一格式的内容，也不计入 stream trace；活跃推流期间因 idle 判定不触发，零额外字节。两条流式路径（账号池 `streaming-handler.ts` + 直连 `direct-request-handler.ts`）一并补 `X-Accel-Buffering: no` 头，防止 nginx 类反代缓冲住心跳/增量。新增 `tests/unit/stream-heartbeat.test.ts` 5 个单测覆盖静默间隙触发、活跃不触发、流结束停表、`heartbeatMs=0` 关闭、默认间隔阈值（`src/routes/shared/response-processor.ts`、`src/routes/shared/streaming-handler.ts`、`src/routes/shared/direct-request-handler.ts`、`tests/unit/stream-heartbeat.test.ts`）

- 修复直连路由转换 `developer` 角色消息时未过滤并发送到 Anthropic 导致报错 400 的隐患，现在会正确将 `developer`/`system` 消息合并拼接进顶级 `system` 字段（`src/translation/codex-request-to-anthropic.ts`）

- 移除 README "最近更新" 区块的 CI 自动同步（删除 `sync-changelog.yml`，README 该小节静态化为指向 CHANGELOG.md 的链接）：该 workflow 每次在 master 上 push `docs: auto-sync changelog to README [skip ci]` commit 却从不回流 dev，是 `promote-dev-to-master.yml` 的 fast-forward 前提被持续破坏、promote 静默失败约 3 周的主因（master 13 个未回流提交里 6 个出自它）。改为静态链接从源头消除 master 单边漂移（`.github/workflows/sync-changelog.yml`、`README.md`）

- 修复 Beta / Prerelease 标签的发布日志生成逻辑：改用基于 Git 拓扑结构的 `git describe` 动态计算前一个最近可达的祖先 Tag（PREV_TAG），彻底杜绝由于 Git SHA 字符降序 Semver 排序（`--sort=-v:refname`）导致错乱引用更晚 Tag 进而日志归零的问题；同时使 Prerelease 版本能正确计算其相对于最新 Stable Tag 的增量 commit，解决由于只筛选 Prerelease Tag 而物理跳过已发布 Stable 版本、导致每次 Dev 构建都大范围重复累入旧版本历史日志的问题（`.github/scripts/generate-release-notes.sh`、`tests/unit/ci/release-notes-script.test.ts`）。

- 修复第三方后端并行 tool call 转 Anthropic 时 content_block index 碰撞导致工具入参丢失（#610）：第三方 OpenAI 兼容后端在一次响应里返回 ≥2 个 tool call 时，`openai-upstream.ts` 在流过程中逐个发 `output_item.added`、但把所有 `function_call_arguments.done` 憋到流结束后才统一发，导致事件顺序变成 `start(A) → start(B) → done(A) → done(B)`；而 `codex-to-anthropic.ts` 的流式状态机只有单个 `contentIndex` 计数器、`functionCallStart` 开 `tool_use` 块时不自增，两个 start 连续到达会抢占同一个 content block index，deltas 混入同一块、第二个工具调用入参被损坏/丢失（Claude Code 等多工具并行场景必现）。现在 `streamCodexToAnthropic` 维护 `callId → 块索引` 映射，`functionCallStart` 时分配并自增 `contentIndex`，`functionCallDelta` / `functionCallDone` 按 callId 路由到正确 index，支持多个同时打开的 `tool_use` 块（并对 done-without-start 做防御性兜底）。非流式 `collectCodexToAnthropicResponse` 路径本就按数组收集、不受影响。新增 `tests/unit/translation/codex-to-anthropic-parallel-tools.test.ts` 3 个单测覆盖：各 tool_use 块占独立 index、start/stop 一一配对无幽灵 index、交错 deltas 路由到正确块（`src/translation/codex-to-anthropic.ts`、`tests/unit/translation/codex-to-anthropic-parallel-tools.test.ts`）

- Claude Messages 路径现在接受并保序透传 message-level system/developer role，未知 role 记录日志并降级为 user，避免新版 Claude Code 请求被 schema 拒绝或 role 顺序丢失（`src/types/anthropic.ts`、`src/translation/anthropic-to-codex.ts`）

- `collectPassthrough` 在 `response.completed.response` 不含 `output` 字段时无法回填：条件从 `Array.isArray && length === 0` 改为 `!Array.isArray || length === 0`，覆盖 output 完全缺失的上游 shape。（#602，感谢 [@williamjameshandley](https://github.com/williamjameshandley)）

- `/v1/chat/completions` 和 `/v1/messages` 路由在 `wantReasoning`/`wantThinking` 判断时现在读取翻译后的 `codexRequest.reasoning?.effort`，而非原始请求字段：此前仅当客户端显式传 `reasoning_effort` / `thinking.type` 时才向客户端透传推理摘要，通过 model suffix（如 `gpt-5.4-high`）或 `default_reasoning_effort` 配置注入的 effort 虽然正确发到上游，但 Codex 返回的 `response.reasoning_summary_text.delta` 被代理静默丢弃，导致客户端看不到任何推理内容、误以为 effort 无效（`src/routes/chat.ts`、`src/routes/messages.ts`、`tests/unit/translation/openai-to-codex.test.ts`）

- 代理 host 字段粘贴完整 URL 时不再 double-prefix：`POST /api/proxies` body 的 `host` 如果是形如 `http://...` 或 `socks5://...` 的完整 URL，后端直接使用而不再拼接 protocol + port，避免生成 `http://http://...` 的畸形 URL；name 为空时自动回退到 URL 前，先去掉 username/password 防止凭证写入代理名称（`src/routes/proxies.ts`）

- `SessionAffinityMap` 现在存储 instructions 的 SHA-256 hex hash 而非原始字符串，防止长 system prompt 请求在 affinity 记录里大量占用内存；implicit-resume 的 instructions 比对改为 hash 对比（`src/auth/session-affinity.ts`、`src/routes/shared/proxy-session-helpers.ts`、`src/routes/shared/proxy-session-context.ts`）；修复 null instructions（无 system prompt 的请求）通过 `?? undefined` 被转为 `undefined` 导致 hash 不落盘、下一轮 implicit-resume 比对必然失败的回归（`src/auth/session-affinity.ts`、`src/routes/shared/non-streaming-affinity.ts`、`src/routes/shared/streaming-handler.ts`）

- Codex `developer` role 消息在翻译到 OpenAI 兼容格式时现在正确映射为 `system` role，避免不接受 `developer` role 的 provider 返回 400（`src/translation/codex-request-to-openai.ts`、`src/proxy/codex-types.ts`）

- Release/promotion readiness fixes: `promote-dev-to-master.yml` now fails the workflow when `master` cannot fast-forward to `dev` instead of reporting a skipped success; `release.yml` runs stale asset cleanup under bash on every matrix runner and uses a dedicated PowerShell smoke script for Windows packaged Electron builds. Dashboard pool credit totals now use the persisted `usage_stats.credits_per_usd` value exposed by `/admin/general-settings`, and Anthropic cache-reporting tests now match the current contract where `input_tokens` excludes cached input while `cache_read_input_tokens` reports the hit count (`.github/workflows/promote-dev-to-master.yml`, `.github/workflows/release.yml`, `.github/scripts/electron-smoke.ps1`, `src/routes/admin/settings.ts`, `shared/hooks/use-general-settings.ts`, `web/src/App.tsx`, `web/src/components/PoolOverview.tsx`, `tests/unit/cache-reporting.test.ts`).

- Dashboard 的"刷新配额"按钮现在真正刷新账号 quota：`GET /auth/accounts/:id/quota` 此前只把 `/codex/usage` 结果返回给 caller、不写回 `pool.cachedQuota`。所以当 OpenAI 做 promo / window grant 把 `secondary_window.used_percent` 重置为 0% 时，proxy 仍然显示重置前的 98–100%，要等下一次真实 `/codex/responses` 请求才被动靠 `x-codex-*` 响应头追上。同一条死路也让 Pro / PAYG 账号 `credits` 块永远进不了 cachedQuota（header path 根本不带 credits）。修复：`/auth/accounts/:id/quota` 拉取上游后立刻 `pool.updateCachedQuota(id, toQuota(usage))` 写回；前端 `AccountList.onRefreshQuota` 直接调用单账号 `GET /quota`，失败时输出 warning 后刷新列表缓存（`src/routes/accounts.ts`、`web/src/components/AccountList.tsx`）

- `AccountRegistry.isAuthenticated()` 现在尊重 `quota.skip_exhausted` 配置：此前不论该开关如何配置，`isAuthenticated` 都会把 `cachedQuota` 已耗尽的活跃账号一律视作不可用，导致 `quota.skip_exhausted=false` 的部署在所有号都 `limit_reached=true` 但仍可被 `AccountLifecycle.acquire()` 取走的情况下，被 `accountPool.isAuthenticated()` 守门的路由（`/v1/chat/completions` / `/v1/messages` / `/v1/responses` / model 列表 / health）全部 401。现在 `isAuthenticated` 与 `hasAvailableAccounts` 用同一套规则：`skipExhausted ? !hasReachedCachedQuota(entry) : true`。配置默认值不变（默认仍跳过）。新增 5 个单测覆盖空池 / 默认 skip / 默认非 skip / `skip_exhausted=false` 配额耗尽路径 / disabled 账号 0 容忍（`src/auth/account-registry.ts`、`tests/unit/auth/account-pool-has-available.test.ts`）

- Claude Code 2.1.84 计费头 strip 行为新增 rotation 变体回归覆盖：实测 Claude Code 把 `x-anthropic-billing-header: cc_version=...; cc_entrypoint=cli; cch=<5hex>;` 作为 `system[0]` 独立块下发，`cc_version` 后缀和 `cch` 每请求 reroll；新增 `it.each` 覆盖 5 个真实 `cc_version` 后缀（c8e / 76b / f51 / 5b4 / 4f3）与"两次不同 cch 产出同一份 `instructions`"的不变性断言，防止后续改 strip（如改 `startsWith` → 正则、或加 inline 清洗）意外让 `cch` 漏进 `instructions` 污染上游 prompt cache（`tests/unit/translation/anthropic-to-codex.test.ts`）

- Dashboard Errors tab now has a real clear action: `DELETE /admin/error-logs` removes current + backup JSONL files and the read cursor so repeated `StreamUpstreamPrematureClose` groups can be cleared from the page instead of only marked read. Anthropic setup defaults now map Opus 4.7 → `gpt-5.5` and Sonnet 4.6 → `gpt-5.4`, and the built-in Anthropic API-key catalog lists Claude Opus 4.7 (`src/logs/error-log.ts`, `src/routes/admin/error-logs.ts`, `shared/hooks/use-error-logs.ts`, `web/src/pages/ErrorsPage.tsx`, `web/src/components/AnthropicSetup.tsx`, `src/auth/api-key-catalog.ts`).

- Claude Code 的 `Read` 工具参数里如果 `pages` 传成空字符串或空白字符串，会在 Codex → Anthropic 转换时被自动剔除，避免 GPT-5.5 反复触发 `Read tool validation error: Invalid pages parameter: ""` 并重试隔离工作树；对应单测覆盖流式与非流式两条路径，以及非空 PDF 页码范围保留（`src/translation/codex-to-anthropic.ts`、`tests/unit/translation/codex-to-anthropic-read-pages.test.ts`）。

- Dashboard egress log details now include Codex request `reasoning` and optional `service_tier`, so `/admin/logs` can show the actual reasoning effort sent upstream instead of only `model` / `stream` / `useWebSocket` (`src/routes/shared/proxy-egress-log.ts`, `tests/unit/routes/shared/proxy-egress-log.test.ts`).

- implicit-resume 区分"真 missing tool call"与"client 自包含 full replay"：`evaluateImplicitResume` 现在新增 `inlineFunctionCallIds` 入参，由 `buildProxySessionContext` 通过 `getInlineFunctionCallIds(codexRequest.input)` 在调用前收集 input 里所有 `function_call` 项的 call_id。当 input 里的 function_call_output 全部能在 input 内找到对应 function_call（典型 Codex CLI `/compact` 或客户端 fallback 自包含 replay 场景），返回 `reason: "self_contained_replay"` 而不是 `missing_tool_calls`，proxy 走正常透传不再触发 payload guard 413。混合场景（部分 inline 部分 storage 都找不到）仍判 `missing_tool_calls` 防真 runaway。新增 4 个 `evaluateImplicitResume`/`getInlineFunctionCallIds`/`isSelfContainedReplay` 单测覆盖纯 inline、混合、空 output、incremental turn 四类（`src/routes/shared/proxy-session-helpers.ts`、`src/routes/shared/proxy-session-context.ts`、`tests/unit/routes/shared/proxy-handler-implicit-resume.test.ts`、`tests/unit/routes/shared/proxy-session-context.test.ts`）。

- 放宽 `/v1/responses` 的 missing-tool-call full-history replay guard 阈值：从 250KB / 80 items 提到 2MB / 1000 items。原阈值会把 Codex CLI `/compact` 之后正常的 client-driven full replay（实测 300-800KB / 100-800 items）误判成 runaway 风暴，连续 413 卡死对话。新阈值仍能挡真正失控的 multi-MB 重试循环，但不再误伤合法 fallback；测试侧把 padding 从 80 提到 1010 items 让 guard 仍能在新阈值下触发（`src/routes/shared/proxy-handler.ts`、`tests/integration/proxy-handler.test.ts`）。

- 修复个别账号被 Cloudflare Bot Management `__cf_bm` cookie 反噬导致 `/codex/responses` 全 404、`/codex/usage` 仍正常的"配额没限却用不了"假死状态：根因是 proxy 此前在 warmup `GET /codex/usage` 时通过 `captureCookies` 把 CF 偶发下发的 `__cf_bm` 收进 jar，而 `__cf_bm` 是绑死 (IP + UA + TLS fingerprint + 时序) 的 30 分钟会话指纹 cookie——一旦 fingerprint 漂（proxy pool 切出口 IP / cookie 过期 / 时序变化），CF 在重保护路径就用空 body 404（CF "stealth deny" 模式）拒绝该 cookie 持有者，而轻保护路径继续放行，造成 `cachedQuota.rate_limit.limit_reached=false / used 78%` 但 `/codex/responses` 14 连 404 的诊断矛盾；24 个号里只这一个号偶然命中过 CF 下发，其它 cookie jar 全空的号反而都正常。修复两层：(1) `src/proxy/cookie-jar.ts` 加 `CAPTURABLE_COOKIE_NAMES = {cf_clearance}` 白名单，`captureRaw` 主动丢弃 `__cf_bm` 等非白名单 cookie，从源头不让毒 cookie 入 jar；admin API 的手动 `set()` 不受白名单约束方便调试。(2) `src/proxy/error-classification.ts` 新增 `isCfPathBlockError`（404 + trimmed body 为空）；`src/auth/cf-path-block-tracker.ts` 用 1 小时滑动窗口计数器追踪每个 entryId 的连续 CF block 次数；`src/routes/shared/proxy-error-handler.ts` 在 generic respond 之前加新分支——命中 CF block 时清这个号的 cookie jar、记录计数、`releaseBeforeRetry: true` 让请求 fail over 到不同号，同号 1h 内累计 ≥ 3 次自动 `markStatus("disabled")` 并 `appendErrorLog({ name: "CfPathBlockAutoDisable" })` 进 Errors tab；`src/services/account-mutation.ts` 在 dashboard re-enable 时 `resetCfPathBlock` 清计数避免历史欠账。新增 `tests/unit/auth/cf-path-block-tracker.test.ts`（4 个，计数 / 窗口过期 / reset / peek）、`tests/unit/proxy/error-classification.test.ts` `isCfPathBlockError` 一节（4 个分支）、`tests/unit/routes/shared/proxy-error-handler.test.ts` CF block retry/disable 路径（2 个，含非空 body 不误判），`tests/unit/proxy/cookie-jar.test.ts` 改写为白名单语义（+2，旧 `session_id` / `expired` 用例改用 `cf_clearance` 测通用 Max-Age 解析）。Full suite 2258 全绿（`src/proxy/cookie-jar.ts`、`src/proxy/error-classification.ts`、`src/auth/cf-path-block-tracker.ts`、`src/routes/shared/proxy-error-handler.ts`、`src/routes/shared/proxy-handler.ts`、`src/services/account-mutation.ts`、`tests/unit/proxy/cookie-jar.test.ts`、`tests/unit/proxy/error-classification.test.ts`、`tests/unit/auth/cf-path-block-tracker.test.ts`、`tests/unit/routes/shared/proxy-error-handler.test.ts`）

- `/v1/responses` passthrough streaming / non-streaming paths now collect `function_call.call_id` from `response.output_item.done` and forward it through response metadata so implicit resume can validate following `function_call_output` turns instead of falling back to full-history replay. Oversized missing-tool-call replays are guarded with 413, and regression coverage now proves the issue red/green across the Responses format adapter (`src/routes/responses.ts`, `src/routes/shared/proxy-handler.ts`, `tests/unit/routes/responses-passthrough-metadata.test.ts`, `tests/integration/proxy-handler.test.ts`).

- Release bump workflows now require runtime file changes in addition to meaningful commit subjects before tagging a beta or stable build. This prevents squash-promotion history divergence from re-counting old dev commits, and prevents workflow/docs/test-only fixes from producing empty Electron releases (`.github/workflows/bump-electron.yml`, `.github/workflows/bump-electron-beta.yml`, `tests/unit/ci/package-boundary.test.ts`).

- Release bump workflows now skip the release-notes workflow hotfix subject itself, so promoting the stable-notes CI fix to `master` does not create an empty desktop release on the next scheduled bump (`.github/workflows/bump-electron.yml`, `.github/workflows/bump-electron-beta.yml`, `tests/unit/ci/package-boundary.test.ts`).

- 修复 stable release notes 在手动 squash promotion 后只写 `fix: promote dev release fixes to master`、漏掉 dev 原始 PR 的问题：`release.yml` 改为调用 `.github/scripts/generate-release-notes.sh`，stable tag 若只有 promotion 内容且运行时代码树与 `origin/dev` 一致（忽略 README/package 版本文件），会回退使用 dev history 生成说明；新增单测覆盖正常 stable tag 与 squash promotion 两条路径（`.github/workflows/release.yml`、`.github/scripts/generate-release-notes.sh`、`tests/unit/ci/release-notes-script.test.ts`）。

- Lockfile tarball sources now point to the official npm registry instead of `registry.npmmirror.com`, and the CI package boundary guard fails if any root/web/native lockfile resolves npm packages from a non-`registry.npmjs.org` host. Root production dependency audit is also clean after non-breaking lockfile updates for `hono`, `@hono/node-server`, `undici`, `minimatch`, and `brace-expansion`; the remaining full-audit finding is the existing Electron major-version upgrade requirement (`package-lock.json`, `web/package-lock.json`, `tests/unit/ci/package-boundary.test.ts`).

- Update checker now keeps `config/default.yaml` in sync when it auto-applies a Codex Desktop appcast version, while still writing `data/version-state.json` for cold-start runtime overrides. When a matching `data/extracted-fingerprint.json` is present, the checker also carries `chromium_version` through to version state, YAML, and in-memory config so User-Agent and `sec-ch-ua` fingerprint fields do not drift. The checked-in default fingerprint is updated to Codex Desktop `26.506.31421` / build `2620` / Chromium `146` (`src/update-checker.ts`, `config/default.yaml`, `tests/unit/update-checker.test.ts`).

- Root package boundary now has a CI-enforced guard for proxy package metadata, root/workspace lockfile version sync, core npm entrypoints, local `tsx` script targets, and strict TypeScript coverage for public update scripts. This also restores the public update script entrypoints plus their extraction pattern config that `package.json` and `update-scripts-path.test.ts` already referenced, keeps them trackable by removing stale ignore rules, prevents `promote-dev-to-master` from treating missing checks as green, makes the runtime update checker fork `full-update` only when `CODEX_DESKTOP_PATH` / `CODEX_APP_PATH` points at a local Codex Desktop source, and broadens model extraction to current `gpt-*` IDs such as `gpt-5-codex` (`package-lock.json`, `.gitignore`, `.github/workflows/ci-quality.yml`, `.github/workflows/promote-dev-to-master.yml`, `.github/workflows/bump-electron.yml`, `tsconfig.scripts.json`, `config/extraction-patterns.yaml`, `src/update-checker.ts`, `scripts/build/check-update.ts`, `scripts/build/apply-update.ts`, `scripts/build/full-update.ts`, `scripts/build/types.ts`, `scripts/build/vendor-types.d.ts`, `tests/unit/ci/package-boundary.test.ts`, `tests/unit/update-checker.test.ts`, `tests/unit/update-scripts-path.test.ts`).

- Codex Desktop 指纹冷启动不再漂移：`loadMergedConfig()` 会把 `data/version-state.json` 合并进 `client.app_version/build_number`，并在匹配同版本的 `data/extracted-fingerprint.json` 可用时同步 `chromium_version`；显式 `data/local.yaml` 版本覆盖优先。`extract-fingerprint.ts` 也会优先解析 `desktopOriginator` 绑定并跳过 bundled plugin 的 `.app` 名称，避免把 `Codex Computer Use.app` 误当成 API originator（`src/config-loader.ts`、`scripts/build/extract-fingerprint.ts`、`tests/unit/config-loader.test.ts`、`tests/unit/update-scripts-originator.test.ts`、`tests/unit/update-scripts-path.test.ts`）

- 同账号 `previous_response_not_found` / `unanswered_function_call` 恢复逻辑从 `proxy-handler.ts` 拆到独立 `proxy-retry-recovery.ts`，集中处理错误分类、日志前缀、stale affinity 清理、implicit-resume restore、清 `previous_response_id` / `turnState`；主 handler 只保留 loop guard 与 continue 编排。新增 helper 行为测试和 AST/import 边界测试防止 recovery 细节回流到 orchestrator（`src/routes/shared/proxy-retry-recovery.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-retry-recovery.test.ts`、`tests/unit/routes/shared/proxy-retry-recovery-boundary.test.ts`）

- non-streaming empty-response retry 的 `/codex/responses` egress audit log 改复用 `proxy-egress-log.ts`，避免 `non-streaming-handler.ts` 直接拼 log-store entry；`recordProxyEgressLog` 新增可选 `error` 字段，补行为测试和边界测试防止 retry 分支重新硬编码 audit path（`src/routes/shared/proxy-egress-log.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/proxy-egress-log.test.ts`、`tests/unit/routes/shared/proxy-egress-log-boundary.test.ts`）

- non-streaming EmptyResponse retry 的副作用从 collect loop 抽到独立 `non-streaming-empty-response-retry.ts`，集中处理空响应计数、旧账号 usage release、implicit-resume restore、新账号 acquire / CodexApi rebuild、retry upstream 与 egress success/error audit；`non-streaming-handler.ts` 只保留 collect lifecycle 和 JSON 渲染。新增 helper 行为测试与 AST/import 边界测试，锁住现有“不传 excludeIds”账号选择语义、retry 成功不释放新账号、CodexApiError 返回 response plan、非 Codex 错误原样抛出（`src/routes/shared/non-streaming-empty-response-retry.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-empty-response-retry.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`、`tests/unit/routes/shared/proxy-egress-log-boundary.test.ts`）

- non-streaming UpstreamPrematureClose fail-fast 副作用从 collect loop 抽到独立 `non-streaming-premature-close.ts`，集中处理账号邮箱日志、`StreamUpstreamPrematureClose` 结构化事件、release guard 与 image-generation 失败标记；`non-streaming-handler.ts` 继续只负责 504 JSON 渲染和 collect/retry 编排。新增 helper 行为测试和边界测试，锁住 `req.model` 归因、`variantHash` 透传、email fallback、已释放账号不重复 release（`src/routes/shared/non-streaming-premature-close.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-premature-close.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`）

- streaming response chunk trace / terminal-event 判定 / diagnostic value / stream error status 从 `response-processor.ts` 抽到独立 `response-stream-trace.ts`，让 response processor 专注读写与事件记录编排；新增 helper 行为测试和边界测试锁住 `[DONE]`、`response.completed`、UTF-8 byte 计数与错误状态映射（`src/routes/shared/response-stream-trace.ts`、`src/routes/shared/response-processor.ts`、`tests/unit/routes/shared/response-stream-trace.test.ts`、`tests/unit/routes/shared/response-stream-trace-boundary.test.ts`）

- `/v1/chat/completions` now accepts Cursor Agent / Responses-style compatibility payloads before validation: `input` is normalized into chat `messages`, flat function tools and named `custom` tools are converted to OpenAI function tools, and nested `reasoning.effort` maps to `reasoning_effort`. This prevents Cursor Agent provider mode from failing with `messages: Required` or `tools[].function: Required` before the proxy can translate the request (`src/types/openai.ts`, `tests/unit/types/openai-schemas.test.ts`, `tests/e2e/chat.test.ts`)

- `accounts.json` 读取失败时再也不会把空账号池写回磁盘：`loadPersisted`（`src/auth/account-persistence.ts`）此前对 `readFileSync` / `JSON.parse` / `Array.isArray` 三种失败一律 `console.warn` + 返回 `{ entries: [], needsPersist: false }`，registry 用空 Map 起步后任意一次 mutation（refresh-scheduler tick、dashboard 操作、release()）就让 1s debounce 的 `schedulePersist` 把 `{ "accounts": [] }` 原子覆盖到正本——一次读盘抖动（杀软扫描锁定文件、NSIS 升级强杀进程的 `renameSync` race、AV 干扰）就够静默删库，Windows 用户从 2.0.72 升 2.0.73 时已经踩到。修复成三段：(1) `quarantineCorruptFile` 把不可解析的 `accounts.json` 重命名成 `accounts.json.corrupt-<ISO>.bak` 保留原始字节给 debug，并 `appendErrorLog({ source: "server", name: "AccountsFileLoadFailed", context: { reason, accountsFile, quarantined, backupPath, rawByteLength } })` 让 Errors tab 弹红色 badge——`loadPersisted` 把 JSON 先解成 `unknown` 再校验非空对象，覆盖 `null` / 数字 / 顶层数组 这些会让 `data.accounts` 直接抛的 payload；`createFsPersistence` 同时持一个 `quarantineActive` 闩，即便有 caller 跳过 registry 拿到 persistence 直接调 `save()` 也会被拒绝写盘，是 registry 持久化开关的二道防线。`src/logs/error-log.ts` 的 `readAppVersion` 也补上 `getConfig` 抛错的 try/catch，避免 quarantine 在 `loadConfig()` 之前触发时整条 `appendErrorLog` 被外层吞掉、事件从 `error-log.jsonl` 消失；(2) `AccountPersistence.load()` 返回新增 `loadFailed?: boolean` 与 `health?: { quarantined, backupPath }`，`AccountPool` 透传给 `new AccountRegistry(..., { persistDisabled: true })`，`schedulePersist` / `persistNow` 在 disabled 状态下提前 return，本会话内 in-memory CRUD 照常工作但 disk 不再被任意覆盖；(3) `GET /auth/accounts` 响应新增 `persistence_health: { ok, reason, message, quarantined, backupPath }` 字段，rename 成功走 `load_failed_quarantined` 提示用户从 `.bak` 恢复，rename 失败（杀软长锁 / 权限不足）走 `load_failed_unquarantined`，提示中不再承诺一个不存在的 `.bak`。`useAccounts` hook 拉出来后 `AccountManagement` 页面顶部渲染琥珀色 "Auto-save paused" 横幅指引恢复路径。文件缺失（首次启动）不算失败，`loadFailed=false`。配套测试：`tests/unit/auth/account-persistence-load-failsafe.test.ts` 10 个覆盖 malformed JSON / 0-byte / 错误 shape / 缺失文件 / 健康文件 / 时间戳避免冲突 / 顶层 `null` / 顶层非对象 / `save()` 在 quarantine 后短路 / `health.quarantined+backupPath` 透传；`tests/unit/auth/account-registry-persist-disabled.test.ts` 6 个覆盖 schedulePersist no-op / addAccount 仍在内存生效 / pool.isPersistDisabled() 透传 / 健康路径回归；`tests/unit/routes/accounts-persistence-health.test.ts` 4 个覆盖路由响应字段（健康 / 隔离成功 / 隔离失败 message 不带 .bak / 旧 persistence 实现未带 health 时回退到 quarantined reason）；`tests/unit/logs/error-log.test.ts` 加 1 个用例确认 `getConfig` 抛错时 `version: "unknown"` 也能完成写盘。i18n 中英文新增 `persistDisabledTitle` / `persistDisabledBody`（`src/auth/account-persistence.ts`、`src/auth/account-registry.ts`、`src/auth/account-pool.ts`、`src/routes/accounts.ts`、`src/logs/error-log.ts`、`shared/hooks/use-accounts.ts`、`web/src/pages/AccountManagement.tsx`、`shared/i18n/translations.ts`）

- Dashboard 主题 token 改为 contrast-safe 语义色：把 `primary` 文本/选中色与 `primary-action` 实心按钮色拆开，补齐 success/warning/danger/info 与 avatar 的 foreground/container token，统一账号、代理、日志、错误、设置页的按钮和状态 chip 用法；`TabBar` 在移动端允许换行，避免账号管理页窄屏横向溢出；`AccountList` 改读 `window.localStorage`，规避 Node/Vitest 全局 localStorage 与 jsdom 冲突。新增 `DESIGN.md` 自包含设计系统文档与主题 contrast 回归测试（`DESIGN.md`、`web/src/index.css`、`web/tailwind.config.ts`、`web/src/App.tsx`、`web/src/components/AccountList.tsx`、`tests/unit/web/theme.test.ts`、`web/src/App.test.tsx`、`web/src/components/AccountList.test.tsx`）

- Logs 页面窄屏布局改为移动端纵向堆叠，日志表格保留内部横向滚动，不再让整页在 390px viewport 下产生页面级横向溢出；补 `LogsPage` 回归测试锁住表格滚动容器与详情面板响应式宽度（`web/src/pages/LogsPage.tsx`、`web/src/pages/__tests__/logs.test.tsx`）

- 账号"已限速"状态与上游 cachedQuota 双真理漂移彻底修复（free 用户尤甚，本地锁可长达一周不释放）：proxy 此前同时维护 `entry.usage.rate_limit_until` + `entry.status === "rate_limited"`（来自 429 retry-after 的本地锁）和 `entry.cachedQuota.<bucket>.limit_reached/reset_at`（来自上游 rate_limits header 被动收集）两套独立信号。`refresh-scheduler.ts:196/236/291` 和 `services/account-mutation.ts:59` 的 `markStatus(_, "active")` 调用会把 status 从 "rate_limited" 翻回 "active" 但不动 `rate_limit_until`，导致后者成为孤儿字段——dashboard 显示"已限速 / 5h 0% 已使用"自相矛盾，且对 free 账号"7d 主窗口"语义下，孤儿 lock 可比上游真实重置时间晚出整整一个周期。修复：(1) 删除 `markRateLimited` / `clearRateLimit` / `markQuotaExhausted` 三个旧方法，新增 `applyRateLimit429(entryId, { retryAfterSec?, resetsAtSec?, countRequest? })`，把 429 retry-after 直接写到 `cachedQuota.rate_limit.{limit_reached=true, reset_at}`，永不缩短已有 reset_at（下一次 passive header 采集会修正 bucket），不再 mutate `entry.status`；(2) `AccountStatus` 枚举去掉 `"rate_limited"`（只剩 `active / expired / quota_exhausted / refreshing / disabled / banned`，纯轮转状态机）；(3) 重写 `proxy-error-handler.ts:91` / `proxy-handler.ts:545` 走新方法；(4) `refreshStatus` 删掉 rate-limit 清理分支（`resetExpiredQuotaWindow` 已 cover 窗口到期自动清 `limit_reached`）；(5) `isAuthenticated` / `getPoolSummary` 加 `hasReachedCachedQuota` 检查，避免全 quota 耗尽时误报 authenticated；(6) `accounts.json` 一次性 migration：`migrateLegacyRateLimit` 在 `loadPersisted` 里把 `status="rate_limited" + rate_limit_until` 老条目转成 `status="active" + 合成 cachedQuota.rate_limit`（仅当本地 lock 比 cachedQuota 新鲜时才覆盖），下一次 persist 自动丢字段；(7) `web/src/lib/accountStatus.ts` 新增 `derivedStatus(account)`，dashboard `AccountCard` / `AccountList` 都按 cachedQuota → "rate_limited" 派生 badge，"已达上限"账号现在如实显示而不是错标"活跃"；新增 `tests/unit/auth/account-pool-rate-limit-429.test.ts`（9 个）+ `tests/unit/auth/account-persistence-migration.test.ts`（7 个），改写约 20 处旧 `markRateLimited` / `markQuotaExhausted` 断言用 `applyRateLimit429` + `isQuotaExhausted(account.quota)`，full suite 1927 全绿（`src/auth/account-registry.ts`、`src/auth/account-pool.ts`、`src/auth/account-persistence.ts`、`src/auth/types.ts`、`src/auth/quota-skip.ts`、`src/routes/shared/proxy-error-handler.ts`、`src/routes/shared/proxy-handler.ts`、`web/src/lib/accountStatus.ts`、`web/src/components/AccountCard.tsx`、`web/src/components/AccountTable.tsx`、`web/src/components/AccountList.tsx`、`web/src/pages/AccountManagement.tsx`）

- `src/routes/shared/proxy-handler.ts` 对 `EmptyResponseError` 与"上游 reasoning 中途断流"两类错误未区分，前者会 cross-account retry（吃 3 个号），后者重试也一定会再次撞同样的上游 120s 硬上限——一次"上游 reasoning 没在 ~120s 内 emit 任何 output_text"会消耗整池 360s 的号。新增 `UpstreamPrematureCloseError`（`src/translation/codex-event-extractor.ts`），`collectCodexResponse`（`src/translation/codex-to-openai.ts`）检测到 stream 无 `response.completed`/`response.failed`/`error` 任一 terminal 事件时抛新类型，proxy-handler 接住直接 504 fail-fast 不跨号重试。背景：调查中观察到上游 chatgpt.com 在 HTTP/1.1 chunked encoding 的 chunk 之间硬切 TCP，不发 0-length 终止 chunk 也不发 SSE `[DONE]`（hyper 透出 `error decoding response body: unexpected EOF during chunk size line`），触发条件为模型在 `effort=xhigh` 下推理超过 ~120s 仍未开始 output——属于上游 backend 行为不是 proxy bug；proxy 现在做的是不让该故障吃光账号池（`src/translation/codex-event-extractor.ts`、`src/translation/codex-to-openai.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/translation/codex-to-openai.test.ts`、`tests/integration/proxy-handler.test.ts`）

- `src/utils/debug-dump.ts` 把 dump 文件路径硬编码 `/tmp/codex-proxy-dump-*.jsonl`，Windows 没有 `/tmp` 目录，`fs.appendFileSync` ENOENT 直接被外层 try/catch 吞掉——Windows 用户即使设了 `CODEX_PROXY_DEBUG_DUMP=1` 也拿不到任何 dump 输出，且没有任何 warning。改用 `os.tmpdir()` 解析（macOS `/var/folders/.../T`、Linux `/tmp`、Windows `C:\Users\<u>\AppData\Local\Temp`），跨平台一致。新增 `tests/unit/utils/debug-dump.test.ts` 把"dump path must live under os.tmpdir()"freeze 成显式断言，防止以后再有人为了"看着短"重新硬编码 `/tmp`

- v2.0.73 用户在 8080 端口被占时弹 `Uncaught Exception: Error: listen EADDRINUSE: address already in use 127.0.0.1:8080`：根因是 `@hono/node-server.serve()` 同步返回 Server 对象但 `listen()` 是异步，`startServer()` 在 socket 真正 bind 之前就 resolve 了，main.ts 那个`try { await startServer(...) } catch { startServer({ port: 0 }) }` 的随机端口 fallback 永远不触发——EADDRINUSE 在 `await` 之外异步抛，逃出 catch 范围变成 uncaughtException 弹给 Electron 用户。同一个 race 在 #486 smoke 健康探测里以另一种形态出现过（grep 命中 "Server started" 后 curl 立刻 connect refused），当时只在外层 retry 上吸收了，没动产品代码；这次把根因修在 src 层。新增 `src/utils/await-listening.ts` 暴露 `awaitServerListening(server)`，监听 `listening` / `error` 二选一并自清 listener；`startServer()` 在 `serve()` 后插一行 `await awaitServerListening(server)` 把 bind 错误真正变成 startServer 的拒绝。配套 `tests/unit/utils/await-listening.test.ts` 5 个单测覆盖 listening / error / 已 listening / 双向不泄漏 listener。修复后 main.ts 的随机端口 fallback 真正生效，8080 被占时会自动换一个端口（`src/utils/await-listening.ts`、`src/index.ts`、`tests/unit/utils/await-listening.test.ts`）

- Electron auto-updater 真正尊重 `autoUpdate` 选项：`packages/electron/electron/auto-updater.ts` 里 `const isAutoUpdate = options.autoUpdate ?? true` 这个变量声明了但**从来没被使用过**——后续的 `setTimeout(initial check, 30s)` 与 `setInterval(periodic check, 4h)` 直接无条件运行，于是用户即便配了 `autoUpdate: false` 也照样后台 ping 上游 latest release 检查更新。把这两个定时器包到 `if (isAutoUpdate)` 内才让开关真的生效。补 `packages/electron/__tests__/auto-updater.test.ts` 两个 case：(1) `autoUpdate: false` 时 advance fake timer 不会触发任何 `checkForUpdates`；(2) `allowPrerelease: true` 真的写到 `mockAutoUpdater.allowPrerelease`

- 清掉 web 前端几处 type 与 prop 不一致：(1) `web/src/App.tsx` 给 `<AccountList>` 传了 `onAddByRefreshToken={accounts.addByRefreshToken}`，但 `AccountList.tsx` 根本没接受这个 prop —— dead prop，删掉避免误导未来读者；(2) `web/src/components/SettingsTab.tsx` 的 `modelFamilies` prop 标成 `Record<string, string[]>`，但调用方传入的是 `useStatus()` 返回的 `ModelFamily[]`（`shared/hooks/use-status.ts:11` 已 export 该接口），prop 类型与实参不一致——改为 `ModelFamily[]`；同时把 `selectedSpeed` / `onSpeedChange` 拓宽到 `string | null` 与实际语义对齐；(3) `shared/hooks/use-accounts.ts` 的导入解析里 `parsed.accounts` 直接访问 unknown 字段，在 strict 模式下不安全，先窄化成 `Record<string, unknown>` 再读 `accounts`，避免 runtime 拿到非对象 JSON 时炸；(4) `web/src/components/AccountList.test.tsx` 第 111 行 `[...makeAccounts(12, "active"), makeAccounts(2, "expired")]` 漏了 spread —— 把第二组 helper 的返回值（数组）当成单个元素塞进列表，直接破坏断言前提。改成 `...makeAccounts(2, ...)`（`web/src/App.tsx`、`web/src/components/SettingsTab.tsx`、`web/src/components/AccountList.test.tsx`、`shared/hooks/use-accounts.ts`）

- `scripts/build/extract-fingerprint.ts` 的 `ROOT` 解析比 sibling 脚本（`apply-update.ts` / `check-update.ts` / `full-update.ts`）少一层 `..`，原写法是 `resolve(import.meta.dirname, "..")`，得到的是 `scripts/` 而不是 repo root，导致后续 `data/extracted-fingerprint.json`、`data/extracted-prompts/`、`config/extraction-patterns.yaml` 这些路径全部锚错位置——脚本表面上能跑，但读写的全是 `scripts/data/...` 这种"幽灵目录"，真实 repo 根下的 `data/` 拿不到任何更新。改为 `resolve(import.meta.dirname, "..", "..")` 与 sibling 一致；新增 `tests/unit/update-scripts-path.test.ts` 把"`scripts/build/*` 必须用 `..,..` 解析 ROOT"这条隐式约定 freeze 成显式断言，防止以后再有人复制粘贴漏一层

- Electron 端 WS transport 触发时抛 `Dynamic require of "events" is not supported`：`packages/electron/electron/build.mjs` 把 backend bundle 成 ESM `server.mjs` 时 esbuild 把 CJS `ws` 整个打进来，包内 `require("events")` / `require("https")` 等被改写成内部 `__require` shim；ESM 模块里 `require` 是 undefined，shim 走「typeof require === undefined」分支直接 throw。WS path 只有 `previous_response_id` 才走，#468 拆分 sub-agent prev_id 链后 WS 触发频率上来才暴露这个一直存在的 bundling bug。修复：build.mjs 给 ESM build 加 `banner.js` 注入 `import { createRequire } from "module"; const require = createRequire(import.meta.url);`，让 `__require` 命中真 `require` 路径，Node builtins 正常解析；新增 `packages/electron/__tests__/build.test.ts` 中 banner 回归断言（`packages/electron/electron/build.mjs`、`packages/electron/__tests__/build.test.ts`、`src/proxy/ws-transport.ts` 注释订正）

- Anthropic（Claude Code）路径 cache 命中率长期被 sub-agent / 并行 tool call 拖低：根因是同一个 `x-claude-code-session-id` 下不同 system + tools 的请求共享同一个 WS pool slot 与 prev_response_id 链，sub-agent 抢不到 pool 里的 WS（`per-WS strict serial`）→ `ws=bypass(busy)` → 新 WS 被上游 LB hash 到不同后端实例 → `previous_response_not_found` → strip-and-retry → 全冷重发，sub-agent 每一轮都是冷启动。修复：(1) 新增 `src/routes/shared/variant-hash.ts`，用 `sha256(instructions + JSON.stringify(tools)).slice(0,12)` 算 12 字符 variantHash 作为请求"形状指纹"；(2) WS pool key 从 `entryId:convId` 扩成 `entryId:convId:variantHash`，同 conv 内不同 variant 各自独占 WS / 后端实例，互不挤占；(3) `SessionAffinityMap.record` / `lookupLatestResponseIdByConversationId` 增加可选 `variantHash` 维度（不传保持原行为，兼容 `[Responses]` / `[Chat]` / `[Gemini]` 路径），让 sub-agent 续到自己的 prev id 链而不是误读主对话的；(4) implicit-resume 查 affinity 时同时传 `IMPLICIT_RESUME_MAX_AGE_MS = 55 * 60 * 1000`（贴 `ws-pool` 自身 55min `max_age_ms` 上限），超过这个时间窗的 prev id 直接当 null，避免发已被上游驱逐的 id 触发必败 round-trip。客户端可见的 `prompt_cache_key` 不变，variantHash 只在 proxy 内部用于隔离。实测 36 个 Claude Code 请求覆盖 4 个 variant：`previous_response_not_found` 从一日 35 次 → 0、`ws=bypass(busy/factory_error)` 从一日 76 次 → 0、命中率 < 50% 的请求占比从 7% → 0%（`src/routes/shared/proxy-handler.ts`、`src/auth/session-affinity.ts`、`src/routes/shared/variant-hash.ts`、`tests/unit/routes/shared/variant-hash.test.ts`、`tests/unit/auth/session-affinity.test.ts`、`tests/unit/routes/implicit-resume-from-derived-key.test.ts`）

- 同一 session 下多个 subagent / 并行 agent 的隐式续链隔离再加固：`variantHash` 现在纳入本地-only `variantIdentity`（`x-codex-window-id`，以及显式 session / `prompt_cache_key` 场景下的首条 user anchor），保证上游 `prompt_cache_key` 仍共享同一缓存键，但 proxy 本地 `previous_response_id` 链和 WS pool slot 不会把同形 subagent 串到一起。补回归测试覆盖单对话多轮、多个对话交错、无显式 session、同 session 同 system/tools 不同任务，以及“请求内容完全相同、仅 Codex window id 不同”的 subagent 隔离（`src/routes/shared/proxy-handler.ts`、`src/routes/shared/variant-hash.ts`、`tests/unit/routes/implicit-resume-from-derived-key.test.ts`、`tests/unit/routes/shared/variant-hash.test.ts`）

- `/v1/responses` streaming 提前断流时不再让客户端只看到裸 EOF：HTTP/WS passthrough 现在追踪 `response.completed` / `response.failed` / `error` 终止事件；上游在终止事件前结束或 WebSocket 首帧后中断时，会合成 `response.failed`（`code=stream_disconnected`）或让上层转换为该失败事件，避免 Codex CLI 报 `stream disconnected before completion: stream closed before response.completed` 且没有结构化错误

- 恢复模型名 `-fast` 后缀的上游出口语义：`gpt-5.4-high-fast` / `codex-fast` 仍先解析为标准模型名 + `service_tier=fast`，最终发往 Codex backend 时再映射成官方接受的 `service_tier="priority"`（HTTP SSE 与 WebSocket 路径一致）；补回单测和 `/v1/responses` E2E，防止 PR #453 的 review quota plumbing 再次把 `service_tier` 丢掉

- Dashboard 更新状态兼容旧响应：`/admin/update-status` 尚未返回 `settings` 字段时，前端默认按 `show_update_dialog=false` 处理，避免读取 `settings.show_update_dialog` 抛错导致页面白屏

- Official Codex app-server bridge 审计加固：首批并发请求现在复用同一个 WebSocket 连接与 `initialize` 流程，避免 CONNECTING 阶段重复建连/覆盖 `this.ws`；并发 turn SSE 改为串行执行，避免共享 notification queue 把 A/B 两个 turn 的 delta/completed 交叉发错；`/official-agent/*` 改用独立 `official_agent.api_key`，不再复用通用 `server.proxy_api_key`，并限制 `approvalPolicy` 只能是 `untrusted` / `on-request` / `on-failure` / `never`

- 隐式续链反向校验缺失导致客户端持续看到上游 `invalid_request_error: No tool output found for function call call_X`：`evaluateImplicitResume` 此前只做 forward 检查（新输入里的 `function_call_output.call_id` 必须命中上一轮 stored function_call），漏了反向（上一轮 stored function_call 必须在新输入里有 output）。当上一轮模型并发吐 N 个 tool_use、客户端只回 N-1 个 tool_result 时，proxy 仍然 resume + `previous_response_id` 发出去，上游存的 context 里那个未回复的 function_call 触发 400。新增反向检查 → 走完整重放（`reason: "unanswered_tool_calls"`），同时 `error-classification.ts` 加 `isUnansweredFunctionCallError`，proxy-handler catch 块兜底：strip `previous_response_id` + 完整历史重放 + 同账号重试一次（与 `previous_response_not_found` 同款），避免 ws/sse 路径上的 400 静默吞掉变成 502

- `codex-to-anthropic.ts` / `codex-to-openai.ts` / `codex-to-gemini.ts` 非流式 collect 路径里把上游错误事件抛成 `new Error(...)`，丢失 status 信息，handleNonStreaming 的 collectErr 再通过正则匹配 `HTTP/X.X NNN` 状态码必然失败 → 一律 502 兜底，客户端拿到的是模糊的 502 而不是上游真实的 400/429。改为统一 `codexApiErrorFromEvent(evt.error)` 抛 `CodexApiError(status, body)`，按 error code 映射到 400/401/402/403/429（默认 502）；handleNonStreaming 的 collectErr 也加一条 `instanceof CodexApiError` 分支直接透传 status，不再走正则降级

- `streamResponse` 流式路径里上游错误此前只往 SSE 写一条 `stream_error` 事件、零日志，客户端能看到错误但 proxy `dev-YYYY-MM-DD.log` 里完全没记录，排查时无证据链。catch 块加 `console.warn` 打 `status / msg / body`，留下 call_id 等关键现场

- `promote-dev-to-master.yml` 与 `bump-electron.yml` 末尾各补一步 `gh workflow run docker-publish.yml --ref master`：GitHub Actions 安全策略禁止默认 `GITHUB_TOKEN` 触发的 push 事件再触发其他 workflow（防递归），导致 promote 把 dev fast-forward 到 master、bump 提交版本号 commit + tag 之后，`docker-publish.yml` 的 `on: push: branches: [master]` 全部静默不跑——表象就是 ghcr.io 上的 `:latest` / `:vX.Y.Z` 长期停留在最后一次"人手 push master"的时刻（最近一次是 2026-04-30，期间 master 已经吃下 4 天的 promote）。`workflow_dispatch` 是 GITHUB_TOKEN 允许触发的少数事件之一，所以两条管道收尾各 dispatch 一次即可衔接；docker-publish 已有 `concurrency: cancel-in-progress: true`，promote + bump 两次 dispatch 在窗口期重叠时后者直接接管，最终镜像反映 bump 后的新版本号。配套把 promote 的 `permissions: actions` 从 `read` 升到 `write`（dispatch 需要）

- **WebSocket 连接池**（`src/proxy/ws-pool.ts` + `src/proxy/ws-transport.ts` + `src/routes/shared/proxy-handler.ts`）：上游 chatgpt.com 的 WS gateway 按"连接 ID"做负载均衡 hash，过去 codex-proxy 对每个 WS 请求都 `new WebSocket(url)`，导致同一会话同一账号的 prompt cache 命中率在 5%~99% 之间剧烈抖动（同一逻辑会话被路由到不同 backend，每个 backend 各自缓存了不同长度的前缀；实测 cached_tokens 反复出现 1920/2432/24448/40320/47488 等离散"checkpoint"）。引入 per-`(entryId, conversationId)` 的持久 WS 连接池：
  - 单 WS 上 strict request/response 串行（codex 协议要求），busy 时旁路开新一次性 WS 而非排队（避免死锁）
  - 无 idle TTL，连接保持开放直到自然死亡 / `max_age_ms`（默认 55 min，留 5 min 缓冲，比 server 60 min 硬限制提前关）/ 账号状态变化（`evictByEntryId`）级联清理
  - 复用失败（pre-response close）抛 `WsReusedConnectionError`，自动单次 fallback 到一次性新连接；流中段失败保持原语义抛给客户端（不重试，client 已收到部分数据）
  - account-pool 在 `markRateLimited` / `markStatus(non-active)` / `removeAccount` / `updateToken`（refresh 完成）时级联 `evictByEntryId`，避免老 WS 携带的 access_token 被复用
  - 新增配置 `ws_pool: { enabled: true, max_age_ms: 3300000, max_per_account: 8 }`；可 `enabled: false` + 重启回滚到旧行为
  - SIGTERM/SIGINT 进程退出钩子追加 `wsPool.shutdown()` 优雅关闭所有池中连接
  - 入口日志加 `ws=reuse:<id>` / `ws=new:<id>` / `ws=bypass(<reason>)` / `ws=retry-after-stale-reuse:<id>` 字段，配合 `rid` 可对照 cache 命中率
  - 集成测：`tests/integration/ws-pool-reuse.test.ts` 起本地 `ws.Server` 验证 5 turn 同会话只触发 1 次 `connection`

- Self-update 双重安全护栏（`src/self-update.ts`）：`applyProxySelfUpdate` 之前会无条件 `git checkout -- .` + `git pull origin master`，导致 ① 工作目录任何未提交改动被静默丢弃；② 在 `dev` 等非 master 分支上把 master 合进来，破坏 dev→master promote 流程。本地 dev 服跑着的时候每次 tsx watch 重启都会触发：新进程启动 → 10s 后 update check → `auto_update: true` → 把开发者刚保存的代码当垃圾扫掉。修复：进入 `applyProxySelfUpdate` 先校验 ① 当前分支必须是 `master`/`main`，② `git status --porcelain` 必须为空；任一失败立刻 abort 并返回错误，**不再调用** `git checkout -- .`

- Anthropic → Codex 工具 schema 转换：检测到 `name === "Read"` 时，在 `pages` 字段的 description 末尾追加 "Omit this field entirely for non-PDF files; do not pass an empty string."。上游 gpt-5.x 在生成 Read tool_use 时倾向于把可选 string 字段填成 `""` 而非省略，Claude Code harness 把 `pages: ""` 当作"已传入"走到 PDF 分支报错；改 description 是最轻量的引导（不破坏忠实转发原则、对其他工具零影响），幂等可重复调用

- `bump-electron.yml`：checkout 时显式 `ref: master`。default branch 切到 `dev` 之后，schedule 触发的 stable bump 落到 dev 工作树，`git push origin master --follow-tags` 报 `src refspec master does not match any` 连续 fail，stable 卡在 v2.0.66（2026-04-24）补不上来。修复后下一次 16:00 UTC 自动续上

- 多后端流量的 cache 命中率被低估到 0%：`OpenAI` / `Anthropic` / `Gemini` 上游适配器在合成 `response.completed` 时全都硬编码 `input_tokens_details: {}`,丢掉了上游原本返回的缓存字段。`openai-upstream.ts` 现在抽 `usage.prompt_tokens_details.cached_tokens`,`anthropic-upstream.ts` 抽 `message_start.usage.cache_read_input_tokens`(也兜底从 `message_delta.usage` 读),`gemini-upstream.ts` 抽 `usageMetadata.cachedContentTokenCount`。修复后 `/admin/usage-stats/summary` 的 `total_cached_tokens` 在多后端模式下不再常驻 0,Dashboard 缓存命中率卡片可以正常工作

- Dashboard 缓存命中率显示精度自适应:`formatHitRate` 在 < 1% 时切两位小数(`0.02%`),< 0.01% 显 `<0.01%`,= 0 显 `0%` —— 以前 `pct.toFixed(1)` 把 < 0.05% 全压成 "0.0%",看不到真实值

- 上游返回 `previous_response_not_found`(response 由别的账号创建 / `SessionAffinityMap` 过期或重启丢失 / 跨账号轮转)时端到端恢复:
  - `ws-transport.ts:36` `ROTATABLE_ERROR_CODES` 增补 `previous_response_not_found: 400`，让 WS 首帧 in-stream error 转成 `CodexApiError` reject —— 之前因为不在白名单里直接被流式透传到客户端，绕过了 catch
  - `proxy-handler.ts` catch 块新增 strip-and-retry：剥掉 `previous_response_id` + `turnState`，在同一账号上重试一次，并把 ID 从 affinity map 清掉防止后续请求继续命中错路由；重试仍失败时降级返回原错误
  - 隐式续链场景通过已有的 `restoreImplicitResumeRequest()` 路径回放完整 input，无损恢复；显式续链（客户端传 `previous_response_id`）会丢服务端历史，但请求仍能完成
  - 新增分类器 `isPreviousResponseNotFoundError` + `SessionAffinityMap.forget()`（`src/proxy/error-classification.ts`、`src/auth/session-affinity.ts`、`src/routes/shared/proxy-handler.ts`、`src/proxy/ws-transport.ts`）

- `release.yml` 让 electron-builder 用 tag 名当版本（`--config.extraMetadata.version="${TAG#v}"`），不再依赖 `package.json`。修复 `bump-electron-beta.yml` 故意不写 `package.json` 时 beta 包被跳过上传的问题（"existing type not compatible with publishing type"）；同步在 `release` job 给 prerelease tag 兜底 `--prerelease` flag (#413)

- `release.yml` 的 `Pack` 步骤强制 `shell: bash`，让 Windows runner（默认 pwsh）正确解析 bash 多行续行符 `\` (#414)

- WebSocket 路径首帧若为上游 `usage_limit_reached` / `rate_limit*` / `quota_exhausted` / 鉴权类终止错误，转换为 `CodexApiError` 抛出，复用 HTTP 路径已有的账号轮转逻辑；恢复 2.0.62 的"智能切换"行为（`src/proxy/ws-transport.ts`）。错误若发生在已有内容流出之后，仍按当前行为透传给客户端

- 无可用账号时不再执行无意义的重试，直接返回描述性错误信息（含各状态账号计数：rate-limited / expired / banned / disabled）(#362)

- API Key 路由（OpenAI/Anthropic/Gemini）上游返回错误时，透传原始 JSON 响应体，而非包装为代理自有格式；Codex 账号路由仍使用代理格式 (#367)

- `least_used` 策略不再将 `window_reset_at = null` 的新账号（从未收到限速响应头）视为 Infinity 而永久排在已有窗口账号之后；现在两者都进入 `request_count` 比较，新账号（0 请求）可正确轮转到，`__cf_bm` cookie 也能正常写入 (#342)

- 默认不再发送 `reasoning.effort`：移除 `modelInfo.defaultReasoningEffort` 自动兜底，`default_reasoning_effort` 默认改为 `null`，彻底消除简单对话触发 medium 推理导致的 token 暴涨；Dashboard 新增 "Disabled (no reasoning)" 选项，用户可按需开启

- 上游 401 时立即触发 RT→AT 刷新，而非等待定时器（修复 token 被提前作废后账号一直显示 expired 的问题）

- Dashboard session 滑动窗口续期：每次有效请求自动延长过期时间，不再固定 TTL 后断连

- Dashboard 前端全局 401 拦截：session 过期后自动跳回登录页，不再卡死在空白页

- Add Account 对话框新增 Cancel 按钮，OAuth 流程中可随时关闭对话框 (#319)

- Electron 打包前清空旧 public/ 目录，防止残留旧版前端资源导致显示异常 (#320)

- 修复 `service_tier` 在 WebSocket 和 HTTP 两条路径均被丢弃的 bug — 现在正确转发给后端

- 修复 `PUT /api/proxies/settings` 被 `PUT /api/proxies/:id` 路由参数 shadow 的 bug（Hono 按注册顺序匹配）

- 导入/导出按钮图标反了——导入改为下箭头、导出改为上箭头（#191）

- Windows 桌面端按钮溢出——Electron 最小宽度从 680px 提高到 800px，覆盖 Tailwind md: 断点（#192）

- `local.yaml` 的 `server.host` 覆盖已有测试验证，Electron 模式下正确生效（#190）

### Changed

- Dashboard 日志页面完善深色模式适配，补齐筛选控件、统计卡片、详情抽屉和 JSON 代码块的深色状态；复制 JSON 成功后改为绿色反馈（`web/src/pages/LogsPage.tsx`）。

- 默认模型与 Claude/Anthropic 推荐档位切换到 GPT-5.6 家族：`config/default.yaml` 默认模型改为 `gpt-5.6-sol`；Dashboard Anthropic Setup 预设与 Claude Code 指南改为 Opus → `gpt-5.6-sol` / Sonnet → `gpt-5.6-terra` / Haiku → `gpt-5.6-luna`；README / API 文档模型表与客户端示例同步更新（`config/default.yaml`、`web/src/components/AnthropicSetup.tsx`、`.github/guides/claude-code-setup.md`、`README.md`、`README_EN.md`、`API.md`、`API_CN.md`）

- 账号持久化从 `accounts.json` 主存储迁移到 `accounts.sqlite`，启动时自动从旧 JSON 迁移并继续保留 `accounts.json` 镜像用于降级/回滚；批量导入改为持久化批处理，避免每个账号同步重写整份 JSON 导致大批量导入卡死。（#657）

- 重构：消除类型守卫 `isRecord` 的多处重复声明（收拢翻译层与路由层到 `shared-utils.ts`）

- 重构：合并推理预算映射表 `REASONING_EFFORT_BUDGET`（提取为 `shared-utils.ts` 的公共常量）

- 重构：精简别名（删除 `gemini-to-codex.ts` 里的 `flattenParts` 别名）

- 重构：治理并归并过度拆分的文件（收拢 `src/routes/shared/` 下的 `non-streaming-*.ts` 为统一的 `non-streaming-helpers.ts` 并更新对应测试）

- 重构：抽象路由层的 JSON 拦截与 API Key 校验（提取统一的 API Key 提取器 `extractProxyApiKey`；由全局 `errorHandler` 统一拦截 SyntaxError 带来的 JSON 解析失败并返回 400）

- 更新 `README_EN.md` 中过时的模型推荐说明以匹配最新的模型别名映射（`README_EN.md`）

- 修复局域网/非 HTTPS 环境下分发密钥创建后复制报错与第三方 API Key 探测误退出的问题：`ClientKeysPage` / `LogsPage` / `UpdateModal` 统一接入 `clipboardCopy` 安全剪贴板降级（含 `readOnly` 与字号保护适配移动端），解决 `navigator.clipboard` 在 non-secure context 下为 `undefined` 导致的 `TypeError: Cannot read properties of undefined (reading 'writeText')`；`dashboardAuth` 中间件注入并暴露 `X-Dashboard-Auth: required` 响应头，`use-dashboard-auth` 精确基于该响应头判定会话过期，彻底杜绝添加第三方 Key 或非会话 401 响应时被误踢回登录页。（`src/middleware/dashboard-auth.ts`、`shared/hooks/use-dashboard-auth.ts`、`shared/utils/clipboard.ts`、`web/src/pages/ClientKeysPage.tsx`、`web/src/pages/LogsPage.tsx`、`web/src/components/UpdateModal.tsx`）

- 修复分发 Key（Client Access Keys）页面创建与编辑弹窗背景透明问题：修正非标准 Tailwind 类名（`bg-surface-light`、`bg-surface-dark`、`border-border-light` 等），采用标准 `bg-white dark:bg-card-dark` 与 `border-slate-200 dark:border-border-dark` 确保弹窗遮罩及背景不透明显示。（`web/src/pages/ClientKeysPage.tsx`）

- `handleProxyRequest` / `handleDirectRequest` 改为 named options object 调用契约，顺带把 private `handleNonStreaming` 的 20 个位置参数收敛成内部 options object，避免后续新增可选上下文时错位；所有 route 调用与直接 handler 测试同步迁移，并补 direct upstream route guard 锁住 adapter/raw model/format tag 传递（`src/routes/shared/proxy-handler.ts`、`src/routes/chat.ts`、`src/routes/messages.ts`、`src/routes/gemini.ts`、`src/routes/responses.ts`、`tests/unit/routes/upstream-auth-bypass.test.ts`）

- `FormatAdapter.streamTranslator` / `collectTranslator` 改为 single options object 契约，替换原先 9 个 / 6 个位置参数，避免 `tupleSchema` / `usageHint` / `onResponseMetadata` / `streamContext` 后续扩展时错位；Chat / Messages / Gemini / Responses adapter wrapper 保持下游 translator 行为不变，并补 streaming、Codex collect、direct collect 三条 guard 测试锁住 options object 传递（`src/routes/shared/proxy-handler.ts`、`src/routes/shared/response-processor.ts`、`src/routes/chat.ts`、`src/routes/messages.ts`、`src/routes/gemini.ts`、`src/routes/responses.ts`、`tests/unit/routes/shared/response-processor.test.ts`、`tests/integration/proxy-handler.test.ts`、`tests/unit/routes/shared/error-forwarding.test.ts`）

- `streamResponse` 改为 named options object 调用契约，替换原先 11 个位置参数，避免 `tupleSchema` / `onResponseId` / `usageHint` / `onResponseMetadata` / `diagnostics` 后续继续错位；Codex streaming 与 direct streaming 两个 caller 同步迁移，并补 caller-level guard 锁住 `streamContext` 的 Codex vs direct provider/path 归因（`src/routes/shared/response-processor.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/response-processor.test.ts`、`tests/integration/proxy-handler.test.ts`、`tests/unit/routes/shared/error-forwarding.test.ts`）

- request diagnostics 输出从 `proxy-handler.ts` 收敛进 `proxy-request-diagnostics.ts`，主 handler 不再直接 `console.log` / `console.warn` summary 与 large-payload warning，只负责传入已解析的 session / resume / affinity 上下文；新增 logging wrapper 行为测试和边界测试锁住 warning 输出仍由 diagnostics 模块负责（`src/routes/shared/proxy-request-diagnostics.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-request-diagnostics.test.ts`、`tests/unit/routes/shared/proxy-request-diagnostics-boundary.test.ts`）

- 非流式 collect/retry 路径从 `proxy-handler.ts` 抽到独立 `non-streaming-handler.ts`，并把 `buildCodexApi`、image generation usage 标记、Codex error prefix 清理收敛到 `proxy-handler-utils.ts`，降低主 handler 对 empty-response retry / premature-close / affinity 逻辑的耦合；新增模块边界测试、collect 阶段 `previous_response_not_found` strip-retry guard、non-stream affinity metadata guard（`src/routes/shared/non-streaming-handler.ts`、`src/routes/shared/proxy-handler-utils.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`、`tests/integration/proxy-handler.test.ts`）

- non-streaming success usage 日志格式化从 `non-streaming-handler.ts` 抽到独立 `non-streaming-usage-log.ts`，先只收敛 cached/uncached/reasoning/hit-rate 与 high-input warning，不移动 affinity、release 或 HTTP rendering 边界；新增 helper 行为测试和 handler AST/import 边界测试，锁住现有日志格式（`src/routes/shared/non-streaming-usage-log.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-usage-log.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`）

- streaming / non-streaming usage log 格式化共用 `proxy-usage-log.ts`，streaming handler 不再内联 cached/uncached/hit-rate/image/high-input warning 拼接，non-streaming 继续通过 wrapper 保持原日志输出语义；新增 helper 行为测试和 streaming handler 边界测试锁住 image token 与 reasoning warning 仅在 streaming 路径启用（`src/routes/shared/proxy-usage-log.ts`、`src/routes/shared/non-streaming-usage-log.ts`、`src/routes/shared/streaming-handler.ts`、`tests/unit/routes/shared/proxy-usage-log.test.ts`、`tests/unit/routes/shared/non-streaming-usage-log.test.ts`、`tests/unit/routes/shared/streaming-handler-boundary.test.ts`）

- non-streaming success affinity record 从 `non-streaming-handler.ts` 抽到独立 `non-streaming-affinity.ts`，只负责把 responseId/entry/conversation/turnState/instructions/input_tokens/functionCallIds/variantHash 写入 `SessionAffinityMap`；保留 responseId/conversationId 缺失时不记录、function call id 去重、variant 隔离与 input_tokens=0 语义，不移动 usage log、release、retry 或 HTTP rendering 边界（`src/routes/shared/non-streaming-affinity.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-affinity.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`、`tests/integration/proxy-handler.test.ts`）

- non-streaming generic collect error response planning 从 `non-streaming-handler.ts` 抽到独立 `non-streaming-collect-error-response.ts`，只负责 `Error.message` / `Unknown error` 与 `HTTP/X.X NNN` 状态解析，handler 继续拥有 Hono status/json 渲染、retry 与账号生命周期；新增 helper 行为测试、handler AST/import 边界测试与集成测试锁住 embedded upstream status 透传（`src/routes/shared/non-streaming-collect-error-response.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-collect-error-response.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`、`tests/integration/proxy-handler.test.ts`）

- non-streaming EmptyResponse 最终耗尽路径从 `non-streaming-handler.ts` 抽到独立 `non-streaming-empty-response-exhausted.ts`，集中处理最终账号 release、email fallback warning、`recordEmptyResponse` 和 502 response plan；handler 继续拥有 collect loop 与 Hono status/json 渲染。新增 helper 行为测试锁住 release → log → record 顺序、image-generation 失败标记与 release 幂等，边界测试防止 exhausted 细节回流到 handler（`src/routes/shared/non-streaming-empty-response-exhausted.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-empty-response-exhausted.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`、`tests/integration/proxy-handler.test.ts`）

- non-streaming generic collect failure 终止处理从 `non-streaming-handler.ts` 抽到独立 `non-streaming-collect-failure.ts`，集中处理失败账号 release、image-generation 失败标记与复用 collect error response plan；handler 继续只负责 Hono status/json 渲染，不接管 retry、upstream send 或成功路径 release。新增 helper 行为测试和边界测试锁住 release 幂等、`Unknown error` fallback 与 embedded upstream status 透传（`src/routes/shared/non-streaming-collect-failure.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-collect-failure.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`、`tests/integration/proxy-handler.test.ts`）

- non-streaming collect 阶段的 `CodexApiError` 日志与原样 rethrow 从 `non-streaming-handler.ts` 抽到独立 `non-streaming-codex-api-error.ts`，集中处理 status 日志、`Codex API error (...)` 前缀剥离和 200 字截断；handler 继续只负责 `instanceof CodexApiError` 分支判断，不释放账号、不渲染 HTTP 响应，保持外层统一错误分类/重试路径接管。新增 helper 行为测试和边界测试锁住原对象 rethrow、日志格式与 helper 不接管 account lifecycle / retry / Hono 渲染（`src/routes/shared/non-streaming-codex-api-error.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-codex-api-error.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`）

- non-streaming 成功路径的账号 release 与 image-generation usage 标记从 `non-streaming-handler.ts` 抽到独立 `non-streaming-success-release.ts`；handler 继续保留 success 编排、affinity、usage log 与 JSON 返回，helper 只负责复用 release guard 并在成功 usage 上标记 image request outcome。新增 helper 行为测试和边界测试锁住 release 幂等、image usage clone 语义，以及 helper 不接管 HTTP 渲染、retry、日志或 affinity（`src/routes/shared/non-streaming-success-release.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-success-release.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`）

- streaming / non-streaming response metadata 的 function-call id 收集从两个 handler 内联 Set/callback 抽到共享 `response-metadata-collector.ts`，消除重复并让 handler 只负责把收集结果交给 affinity 记录；新增 helper 行为测试与 streaming / non-streaming 边界测试，锁住 function-call id 去重、缺失 metadata 容忍，以及 helper 不接管 response handling 或账号生命周期（`src/routes/shared/response-metadata-collector.ts`、`src/routes/shared/non-streaming-handler.ts`、`src/routes/shared/streaming-handler.ts`、`tests/unit/routes/shared/response-metadata-collector.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`、`tests/unit/routes/shared/streaming-handler-boundary.test.ts`）

- non-streaming collectTranslator 调用与 response metadata collector 绑定从 `non-streaming-handler.ts` 抽到独立 `non-streaming-collect-response.ts`；helper 只负责调用 adapter、透传 tupleSchema/usageHint、返回 result + function-call ids，错误原样抛回，handler 继续拥有 retry、Hono 渲染、affinity、usage log 与账号 release。新增 helper 行为测试和边界测试锁住 metadata 透传、错误原样 rethrow，以及 helper 不接管 HTTP 渲染、retry 或账号生命周期（`src/routes/shared/non-streaming-collect-response.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/non-streaming-collect-response.test.ts`、`tests/unit/routes/shared/non-streaming-handler-boundary.test.ts`）

- `proxy-handler.ts` 的共享类型契约抽到独立 `proxy-handler-types.ts`，route / helper / test helper 统一从类型模块导入 `ProxyRequest`、`FormatAdapter`、translator options 与 handler options，避免 `response-processor.ts` / `non-streaming-handler.ts` 为类型依赖反向指向运行时 orchestrator；新增 structural guard 锁住完整契约导出、handler 不再声明共享接口、以及禁止从 `proxy-handler.js` 混入这些共享类型（`src/routes/shared/proxy-handler-types.ts`、`src/routes/shared/proxy-handler.ts`、`src/routes/shared/response-processor.ts`、`src/routes/shared/non-streaming-handler.ts`、`tests/unit/routes/shared/proxy-handler-type-boundary.test.ts`）

- API-key direct upstream 路径从 `proxy-handler.ts` 抽到独立 `direct-request-handler.ts`，route 层直接导入 direct handler，`proxy-handler.ts` 专注账号池 acquire / retry / release 编排；流式错误 SSE helper 抽到 `stream-error-response.ts` 供 Codex proxy 与 direct upstream 共用，并新增 structural guard 防止 `handleDirectRequest` 回流到 `proxy-handler.js`（`src/routes/shared/direct-request-handler.ts`、`src/routes/shared/stream-error-response.ts`、`src/routes/shared/proxy-handler.ts`、`src/routes/chat.ts`、`src/routes/messages.ts`、`src/routes/gemini.ts`、`src/routes/responses.ts`、`tests/unit/routes/shared/direct-request-handler-boundary.test.ts`）

- prompt-cache identity、implicit-resume 判定、continuation input / function-call-output helper 从 `proxy-handler.ts` 抽到独立 `proxy-session-helpers.ts`，让主 handler 只保留编排与状态变更；原 implicit-resume 单测改为直接覆盖 helper 模块，并新增 structural guard 防止这些 session helper 回流到 `proxy-handler.js`（`src/routes/shared/proxy-session-helpers.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-handler-implicit-resume.test.ts`、`tests/unit/routes/shared/proxy-session-helpers-boundary.test.ts`）

- implicit-resume lifecycle 从 `proxy-handler.ts` 抽到独立 `proxy-implicit-resume-lifecycle.ts`，集中处理 resume eligibility、跳过原因日志、request apply/restore、usage hint 清理，以及 `PreviousResponseWebSocketError` 后完整历史回放；主 handler 只保留 acquire/retry/fallback 编排。新增 lifecycle 行为测试与边界测试，锁住 request mutation helper、session helper、fallback/retry/response handler 的模块边界（`src/routes/shared/proxy-implicit-resume-lifecycle.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-implicit-resume-lifecycle.test.ts`、`tests/unit/routes/shared/proxy-implicit-resume-request-boundary.test.ts`、`tests/unit/routes/shared/proxy-session-helpers-boundary.test.ts`）

- fallback account retry 从 `proxy-handler.ts` 抽到独立 `proxy-fallback-account-retry.ts`，集中处理 fallback availability、账号池耗尽响应计划、下一账号 acquire、CodexApi rebuild 与 fallback 日志；主 handler 只保留 release/restore、active account state 更新和 stagger 编排。新增 helper 行为测试与边界测试，防止 retry plan、account reacquire、response handler 和 implicit-resume restore 边界回流（`src/routes/shared/proxy-fallback-account-retry.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-fallback-account-retry.test.ts`、`tests/unit/routes/shared/proxy-fallback-account-retry-boundary.test.ts`）

- same-account retry recovery 的应用副作用从 `proxy-handler.ts` 收敛进 `proxy-retry-recovery.ts`，让 previous-response-not-found / unanswered-function-call 的日志、stale affinity 清理、implicit-resume restore、`previous_response_id` / `turnState` 清空与纯分类决策待在同一模块；主 handler 只保留 loop guard 与 continue 编排。新增行为测试与边界测试，防止这些 recovery side effects 回流到 orchestrator（`src/routes/shared/proxy-retry-recovery.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-retry-recovery.test.ts`、`tests/unit/routes/shared/proxy-retry-recovery-boundary.test.ts`）

- CodexApiError retry transition 从 `proxy-handler.ts` 抽到独立 `proxy-error-retry-transition.ts`，集中处理 terminal decision release、model-not-supported release-before-retry、implicit-resume restore、`modelRetried` 更新与 fallback account retry；主 handler 继续负责 HTTP error rendering、active account/codexApi 更新和 stagger。新增 helper 行为测试与边界测试，锁住 429/401/403 fallback 不额外 release、model-not-supported 只释放旧账号、fallback respond 只返回计划不渲染（`src/routes/shared/proxy-error-retry-transition.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-error-retry-transition.test.ts`、`tests/unit/routes/shared/proxy-error-retry-transition-boundary.test.ts`）

- 流式响应生命周期从 `proxy-handler.ts` 抽到独立 `streaming-handler.ts`，集中处理 Hono SSE header / client abort / affinity 记录 / usage 日志 / release guard，让主 handler 的 streaming 分支只负责路由到流式或非流式处理；新增行为测试覆盖 stream usage / response metadata affinity、final abort 与 release-with-usage，并用 AST/import 边界测试防止 `streamResponse`、stream close 记录逻辑回流到 orchestrator（`src/routes/shared/streaming-handler.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/streaming-handler.test.ts`、`tests/unit/routes/shared/streaming-handler-boundary.test.ts`）

- proxy 终端错误响应格式化从 `proxy-handler.ts` 抽到独立 `proxy-error-response.ts`，集中处理 no-account、stream-vs-json error、429 formatter 与账号池耗尽详情拼接，让主 handler catch 分支继续专注错误分类、释放与 fallback 编排；新增行为测试与 AST/import 边界测试防止 `stream-error-response` / `StatusCode` 渲染细节回流到 orchestrator（`src/routes/shared/proxy-error-response.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-error-response.test.ts`、`tests/unit/routes/shared/proxy-error-response-boundary.test.ts`）

- Codex 上游 rate-limit header / WS event 的账号池同步逻辑从 `proxy-handler.ts` 抽到独立 `proxy-rate-limit.ts`，集中处理 `ParsedRateLimit` → cached quota、primary window sync 与 exhausted-primary 的 `applyRateLimit429` side effect；新增行为测试锁住 future reset 才主动限速、无 primary reset 不同步窗口，并用 AST/import 边界测试防止 `rateLimitToQuota` 回流到主 orchestrator（`src/routes/shared/proxy-rate-limit.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-rate-limit.test.ts`、`tests/unit/routes/shared/proxy-rate-limit-boundary.test.ts`）

- 请求间隔 stagger helper 从 `proxy-handler.ts` 抽到独立 `proxy-stagger.ts`，让 Codex passthrough compact route 不再为了复用工具函数反向导入 runtime orchestrator；新增行为测试锁住 disabled/null/elapsed/remaining wait 与 `jitterInt(interval, 0.3)` 语义，并用 AST/import 边界测试防止 `getConfig` / `jitterInt` 回流到主 handler（`src/routes/shared/proxy-stagger.ts`、`src/routes/shared/proxy-handler.ts`、`src/routes/responses.ts`、`tests/unit/routes/shared/proxy-stagger.test.ts`、`tests/unit/routes/shared/proxy-stagger-boundary.test.ts`）

- WebSocket pool context builder 从 `proxy-handler.ts` 抽到独立 `proxy-ws-context.ts`，由主 handler 显式传入已解析的 chain conversation id、variantHash、当前 entryId、requestId 与 route tag，避免 helper 重新推导会话身份或提前创建 pool singleton；新增行为测试锁住 poolKey、延迟 `getWsPool()`、decision 日志标签，并用 AST/import 边界测试防止 `getWsPool` 回流到主 orchestrator（`src/routes/shared/proxy-ws-context.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-ws-context.test.ts`、`tests/unit/routes/shared/proxy-ws-context-boundary.test.ts`）

- 请求诊断日志格式化从 `proxy-handler.ts` 抽到独立 `proxy-request-diagnostics.ts`，集中生成账号/会话/prev/resume/payload summary 与大 payload per-item warning，让主 handler 继续只负责 acquire/retry/release 编排；新增行为测试锁住 explicit/implicit prev、affinity、reasoning、large payload warning，并用 AST/import 边界测试防止诊断字符串拼接回流到 orchestrator（`src/routes/shared/proxy-request-diagnostics.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-request-diagnostics.test.ts`、`tests/unit/routes/shared/proxy-request-diagnostics-boundary.test.ts`）

- opt-in request debug dump 从 `proxy-handler.ts` 抽到独立 `proxy-debug-dump.ts`，把 `debugDumpEnabled()` / `debugDump("request")` wiring 移出 retry loop；新增行为测试锁住 disabled no-op、payload 引用、conversation null 化与 caller-provided resume reason，并用 AST/import 边界测试防止 debug dump utility 回流到主 orchestrator（`src/routes/shared/proxy-debug-dump.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-debug-dump.test.ts`、`tests/unit/routes/shared/proxy-debug-dump-boundary.test.ts`）

- Codex upstream egress audit log 记录从 `proxy-handler.ts` 抽到独立 `proxy-egress-log.ts`，集中维护 `/codex/responses`、provider/status/latency 与 request metadata 字段，让 retry loop 只保留 timing 起点和 helper 调用；新增行为测试锁住 latency、stream/useWebSocket 元数据与 nullable status，并用 AST/import 边界测试防止 `enqueueLogEntry` 回流到主 orchestrator（`src/routes/shared/proxy-egress-log.ts`、`src/routes/shared/proxy-handler.ts`、`tests/unit/routes/shared/proxy-egress-log.test.ts`、`tests/unit/routes/shared/proxy-egress-log-boundary.test.ts`）

- 更新提示默认不再弹窗：新增 `update.show_update_dialog`（默认 `false`），Dashboard 设置页可手动开启“显示更新弹窗”。Web 自更新弹窗与 Electron 自动更新的系统对话框都受该开关控制；更新检查和托盘/菜单入口仍保留，避免默认后台检查打断使用

- `src/routes/api-keys.ts` 简化第三方 API key 绑定路由：合并 add/import 的重复 Zod schema，统一 JSON 解析与校验错误返回，复用按 `models` 展开写入的逻辑，并新增 `tests/unit/routes/api-keys.test.ts` 覆盖添加、导入、导出、custom provider 校验与批量删除，确保行为不变

- README / README_EN 的 Codex CLI + Codex Desktop 两节示例从 `env_key = "PROXY_API_KEY"` 改成 `[model_providers.proxy_codex.http_headers]` 内嵌 `Authorization = "Bearer ..."`：原写法在 GUI 客户端启动时会因为 macOS / Windows GUI 进程不继承 shell rc 的环境变量而报 `Missing environment variable: PROXY_API_KEY`，普通用户得额外学 `launchctl setenv` 或 LaunchAgent 才能让 Codex Desktop 看到环境变量；http_headers 把 key 直接写在 config 文件里，重启 Codex 即用。`env_key` 写法作为「需要密钥从配置文件解耦」（多人共享 / 仓库提交）场景的备选保留在文档说明里

- `src/routes/shared/proxy-handler.ts` 入口与 Usage 日志补充诊断字段：入口行新增 `rid` / `conv` / `key` / `prev=<src>:<tail8>` / `tools=N` / `resume=on|off:<reason>`（reason 含 `no_pref_entry`/`acct_mismatch`/`instr_diff`/`missing_tool_calls`/`cont_start_eq_len`），Usage 行带 `rid` 与 `hit=X.X%`，便于对照 prompt-cache 命中率为何偏低、或同一会话请求是否落到同一 cache key

- 上游请求补 `x-codex-installation-id` header 与 body 内 `client_metadata: { "x-codex-installation-id": <uuid> }`（HTTP + WS + compact 三条路径）：对齐真实 Codex CLI（`core/src/client.rs:874`），让上游 LB 能拿到稳定客户端身份做粘性路由提示。优先复用 `~/.codex/installation_id`，没有则在 `data/installation_id` 持久化新生成的 UUID（`src/proxy/installation-id.ts`、`src/proxy/codex-api.ts`、`src/proxy/codex-types.ts`、`src/proxy/ws-transport.ts`、`config/fingerprint.yaml`）

- `evaluateImplicitResume()` 取代 `shouldActivateImplicitResume()` 内部判定：返回 `{ active, reason }`，便于在拒绝时给出具体原因（`src/routes/shared/proxy-handler.ts`）。原 `shouldActivateImplicitResume()` 保持向后兼容，作为 `.active` 的薄包装

- `bump-electron-beta.yml` 触发改为定时 cron（每天 04:00 / 12:00 UTC，北京 12:00 / 20:00），不再随每次 dev push 即时打 beta tag。聚合多个 PR 进同一 beta，避免 beta channel 一天弹多次更新；紧急可手动 `gh workflow run bump-electron-beta.yml`

- Ollama bridge cleanup（#403 review followups, closes #405 #406 #407）：
  - `src/ollama/bridge.ts` 不再重复实现 `normalizeHostname` / `isLoopbackHostname`，统一从 `src/utils/host.ts` 引入；`shared/utils/host.ts` 改为薄 re-export 以兼容前端的现有 import (#405)
  - `proxyOpenAIRequest` 转发头扩展到 `Content-Type` / `Accept` / `User-Agent` / `X-Request-Id` / `traceparent` / `tracestate`（#403 review #2）；`/v1/*` 路径剥离改用 `path.replace(/^\/v1/, "")` 替代 `slice(3)`
  - `MAX_SSE_BUFFER` 重命名为 `MAX_SSE_BUFFER_CHARS` 并补注释，明确比较的是 String 的 UTF-16 code unit 数（#403 review #3）
  - `src/config-loader.ts` 5 段 `if (!raw.ollama) raw.ollama = {}` 合并为开头一次性兜底（#403 review #4）
  - `getOllamaBridgeStatus(config?)` 拆成 `getOllamaBridgeRuntimeStatus()` 与 `getOllamaBridgeStatusForConfig(config)`，调用方按需选择（#403 review #5）
  - `POST /admin/ollama-settings` 移除多余的 `checkApiKey`，与其他 admin POST 一致由 `dashboardAuth` 中间件统一鉴权（#406）
  - 删除根目录开发日志 `OLLAMA_BRIDGE_INTEGRATION.md`（Phase 1/2 scope 已并入 CHANGELOG，git 历史保留原文）

- Default model switched from `gpt-5.3-codex` → `gpt-5.4` (`config/default.yaml`, `config/models.yaml.isDefault`, Zod schema default in `src/config-schema.ts`). Removed the `codex` alias — clients must use full model IDs. Sonnet mapping in Anthropic preset/README 推荐表保持 `gpt-5.3-codex` 不变（编程场景更贴位）

- Static `isDefault` and `outputModalities` on `config/models.yaml` entries now survive the backend dynamic fetch merge (previously the spread of normalized `undefined`/`false` silently clobbered YAML-declared values)

- Dashboard session TTL 由 `session.ttl_minutes` 控制；当前默认配置为 60 分钟

- 删除冗余测试文件：`self-update-auto.test.ts`（superset 覆盖）、`account-import-refresh.test.ts`（迁移到 service 层）

- 重命名 `model-plan-routing.test.ts` → `plan-routing-integration.test.ts` 以区分作用域

- libcurl FFI 连接复用：macOS/Linux 自动构建 dylib，通过 CURLSH 共享连接缓存 + SSL session，消除每次请求的 TCP/TLS 握手开销（~2.9s → ~100-300ms）

- setup 脚本自动下载静态库、编译 C wrapper、生成 dylib + cacert.pem

- 自动更新（热更新）功能，默认开启，用户可在 Dashboard 设置中关闭
  - Git 模式：检测到更新后自动 pull → install → build → 重启
  - Electron (Win/Linux)：自动下载更新，退出时安装；dock/任务栏显示下载进度条
  - Electron (macOS)：自动打开 release 页面（平台限制无法自动安装）
  - 配置项 `update.auto_update`，持久化到 `data/local.yaml`

- 提取 `src/proxy/error-classification.ts`：`isBanError`/`isTokenInvalidError`/`isModelNotSupportedError`/`extractRetryAfterSec` 从 proxy-handler 和 usage-refresher 中去重，19 个新测试

- `scripts/` 按用途分类到 `infra/`、`build/`、`poc/`、`manual-test/` 子目录

- 新增 `src/context.ts`（AppContext 容器），fingerprint/manager、codex-api、codex-usage、codex-models 支持可选 DI 参数（fallback 到全局单例）

- `ModelStore` 从模块级单例重构为 class，自由函数 wrapper 保持后向兼容，新增 `getModelStore()` / `setModelStoreForTesting()`

- Transport 加入 AppContext，codex-api/codex-usage/codex-models/proxy-pool/curl-fetch 支持可选 transport 注入

- CookieJar critical cookie 写入从 `writeFileSync`（阻塞 10-50ms）改为 `writeFile`（async 非阻塞）

- `proxy-handler.ts`（353 LOC）拆分为 3 个独立可测试模块：`account-acquisition.ts`（acquire/release + 幂等 guard）、`proxy-error-handler.ts`（4 种错误分类 + 池状态变更）、`response-processor.ts`（流式/非流式响应），26 个新测试

- `AccountPool`（673 LOC）拆分为 `AccountRegistry`（状态 + CRUD + 查询，423 LOC）+ `AccountLifecycle`（锁 + 轮换，154 LOC），facade 219 LOC 编排。37 个 importer 零改动

- `model-fetcher.ts` 和 `usage-refresher.ts` 从模块级单例重构为 `ModelFetcher` / `UsageRefresher` class，自由函数 wrapper 保持后向兼容

- Dashboard 改为 4-tab 布局（概览/管理账号/代理分配/设置），设置面板从首页移至独立 tab，首页保留账号卡片 + 代理池

- AccountCard 响应式修复：窄屏时操作按钮自动换行不再溢出

- 版本号从 1.0.x 跳到 2.0.0，CI bump workflow 改为从 package.json 读取 major.minor 系列

### Removed

- 删除废弃的 `packages/electron/desktop/` UI（Electron 已直接加载 web/ UI），消除 18 个重复组件

- 删除 `public-desktop/` 构建产物目录及 `/desktop` 路由

- 删除 `web/src/` 中 6 个未被引用的死文件（hooks/utils/i18n/theme，~443 LOC）

## [v1.0.x](https://github.com/icebear0828/codex-proxy/releases?q=1.0) - 2026-03-04 至 2026-03-25

### Changed

- **Phase 3 — Service 层提取**：`src/routes/accounts.ts` 从 518 行降至 172 行（-67%），业务逻辑拆分到 `src/services/account-import.ts`、`account-query.ts`、`account-mutation.ts` 三个 service 类，全部通过 constructor DI，29 个新测试零 `vi.mock()`

- **Phase 2 — Config DI**：`src/config.ts` 新增 `setConfigForTesting()`/`resetConfigForTesting()`，AccountPool constructor 支持 `rotationStrategy`/`initialToken`/`rateLimitBackoffSeconds` 注入，translation 函数支持 `modelConfig` 可选参数。测试中 `vi.mock("config.js")` 从 9 处降至 2 处

- AccountList 头部重做：标题行 + 导航标签 + 操作工具栏三层分离，按钮带文字标签，分页信息更清晰（`10 / 908` + 展开全部）

- 暗色主题修复：图表 SVG 线条颜色改用 CSS 变量（dark mode 下更亮）、代码块 light mode 背景修正、Toggle 开关 thumb 对比度提升

- TLS 指纹对齐：curl-impersonate 升级支持 chrome144 profile（v1.5.1），`KNOWN_CHROME_PROFILES` 新增 133/142

- 默认协议从 HTTP/1.1 改为 HTTP/2，匹配真实 Codex Desktop 行为

- 指纹版本同步至 v26.318.11754（build 1100）

- 配额自动刷新默认关闭（`refresh_interval_minutes: 0`），用户在 Dashboard 自行设置

- 配额刷新改为有限并发（默认 10，可配 `quota.concurrency`），不再全量并发

- Token 刷新走账号分配的代理，永久错误需连续 2 次才标 expired

- **⚠️ 密钥变更**：首次启动自动创建 `data/local.yaml` 并设置默认密钥 `pwd`。所有自定义配置请通过 Dashboard 修改（自动保存到 `data/local.yaml`，更新不覆盖）

- `suppress_desktop_directives` 默认值改为 `false`

- 架构重构：降低模块耦合、改善可测试性
  - 提取 `codex-types.ts`：API 类型定义与类实现分离，20+ 文件只需类型不需类
  - 提取 `rotation-strategy.ts`：轮换策略从 AccountPool 解耦为纯函数模块（10 新测试）
  - 拆分 `web.ts`（605 LOC）→ `routes/admin/`（health/update/connection/settings 4 子路由）
  - 提取 `account-persistence.ts`：文件系统持久化逻辑从 AccountPool 分离为可注入接口（8 新测试）
  - 拆分 `codex-api.ts`：SSE 解析（`codex-sse.ts`）、用量查询（`codex-usage.ts`）、模型发现（`codex-models.ts`）独立为纯函数模块（10 新测试）
  - 所有提取模块通过 re-export 保持现有 import 路径兼容

- Electron 桌面端从独立分支迁移为 npm workspace（`packages/electron/`），消除 master→electron 分支同步冲突；删除 `sync-electron.yml`，release.yml 改为 workspace 感知构建

- `scripts/setup-curl.ts`：加入 GITHUB_TOKEN 认证避免 CI rate limit；Windows DLL 名适配 v1.5+（`libcurl-impersonate.dll`）；tar 解压 bsdtar/GNU tar 自动 fallback

- Light mode 背景色从 `#f6f8f6` 改为纯白 `#ffffff`，增大亮/暗主题视觉差异

- 提取管道强化：`extract-fingerprint.ts` 新增 fallback 扫描（`.vite/build/*.js` 全文件回退）和 webview 模型发现（`webview/assets/*.js`），pattern 失败不再中断整个流程

- 模型/别名自动添加降级为 semi-auto：后端已通过 `isCodexCompatibleId()` 自动合并新模型，`apply-update.ts` 不再自动写入 `models.yaml`（避免 `mutateYaml` 破坏 YAML 格式）

- Codex Desktop 版本更新至 v26.309.31024 (build 962)

- Dashboard 模型选择器去重：移除 Anthropic SDK Setup 的独立模型下拉框，统一使用 API Configuration 的 Default Model

- 模型管理从纯静态 YAML 迁移至静态+动态混合架构（后端优先，YAML 兜底）

- 默认模型改为 `gpt-5.2-codex`

- Dashboard "Claude Code Quick Setup" 重命名为 "Anthropic SDK Setup"

- `/health` 端点精简，仅返回 pool 摘要（total / active）

### Added

- 账号标签（label）：支持为每个账号设置自定义标签（如 "Team Alpha"、"个人"），解决同一邮箱加入多个 team 无法区分的问题。AccountCard 有标签时显示标签为主标题，hover 显示编辑按钮

- Refresh-token-only 导入：批量导入现在支持只传 `refreshToken`（无需有效 JWT），后端自动用 RT 换取 AT 后添加账号

- 导入模板下载：AccountImportExport 工具栏新增模板下载按钮，包含 token-only、RT-only、label 等示例格式

- 导入支持 label 字段：批量导入时可为每条记录指定 label

- 账号启用/禁用 toggle：AccountCard 和 AccountTable 新增 per-account 开关，无需批量操作即可快速切换账号状态

- Codex CLI 配置说明：README 新增 `~/.codex/config.toml` 配置示例

- Token 刷新并发控制（`auth.refresh_concurrency`，默认 2）：多账号同时到期时限制并发数，避免上游限流

- Dashboard 基础设置新增「刷新并发数」配置项

- README 添加局域网访问说明（`0.0.0.0` 配置 + Electron 路径）

- Dashboard「基础设置」面板：端口、代理、HTTP/1.1、默认模型、推理等级、注入/压制、Token 刷新开关

- Dashboard「配额设置」面板：新增并发数配置

- 代理池 YAML 导入导出（`/api/proxies/export`、`/api/proxies/import`）

- 账号列表分页（默认显示 10 个，可展开）

- Token 自动刷新开关（`auth.refresh_enabled`）

- HTTP/2 自动降级：curl 因 H2 错误失败时自动切换 HTTP/1.1（TTL 10 分钟后重试 H2）
  - exit code 16（H2 专属）无条件触发；其他 exit code 需 stderr 含 H2 关键词
  - `force_http11` 配置仍可手动强制 HTTP/1.1

- Dashboard 登录门（#141）：当 `proxy_api_key` 已配置且请求来自非 localhost 时，需输入密码才能访问控制台
  - Cookie-based session，TTL 由 `session.ttl_minutes` 控制（默认 60 分钟）
  - `POST /auth/dashboard-login`、`POST /auth/dashboard-logout`、`GET /auth/dashboard-status` 端点
  - API 路由（`/v1/*`）不受影响，Electron（localhost）自动跳过
  - 简单防暴力：同 IP 5 次/60s 限制
  - HTTPS 自动检测：反代 `X-Forwarded-Proto: https` 时 cookie 加 `Secure` flag
  - 远程 session 禁止清空 `proxy_api_key`（防止误操作导致登录门失效）
  - Header 显示条件性退出按钮

- 账号封禁检测：上游返回非 Cloudflare 的 403 时自动标记为 `banned` 状态
  - Dashboard 卡片/表格显示玫红色 `Banned`/`已封禁` 状态徽章
  - 状态筛选下拉新增 `Banned` 选项
  - 被封账号自动跳过（`acquire()` 仅选 active），请求时自动切换到其他账号
  - 后台额度刷新周期性重试 banned 账号，成功即自动解封

- 上游 401 token 吊销（"token has been invalidated"）自动标记过期并切换下一个账号
  - 之前 401 直接透传给客户端，不标记也不重试

- Usage Stats 页面（`#/usage-stats`）：累计 token 用量汇总 + 时间趋势图
  - 后台每 5 分钟记录用量快照，保留 7 天历史
  - `GET /admin/usage-stats/summary` 实时累计汇总
  - `GET /admin/usage-stats/history?granularity=hourly|daily&hours=N` 时间序列增量
  - 纯 SVG 折线图（input/output tokens + 请求数），无外部图表库
  - 支持按小时/按天粒度，24h/3d/7d 时间范围切换

- Account Management 页面（`#/account-management`）：批量删除、批量改状态（active/disabled）、导入导出
  - `POST /auth/accounts/batch-delete` 和 `POST /auth/accounts/batch-status` 批量端点
  - 状态摘要条可点击筛选，复用 AccountTable 选择/分页/Shift 多选

- Sticky rotation strategy（#107）：新增 `sticky` 账号轮换策略，持续使用同一账号直到限速或额度耗尽
  - `src/config.ts`：`rotation_strategy` 枚举新增 `"sticky"` 选项
  - `selectByStrategy()` 按 `last_used` 降序排列，优先复用最近使用的账号
  - `GET/POST /admin/rotation-settings` 端点：读取和更新轮换策略（支持 Bearer auth）
  - Dashboard：RotationSettings 组件（粘滞 vs 轮换两层 radio group）
  - i18n：中英文翻译（策略名称 + 描述）
  - 13 个新测试覆盖 sticky 选择逻辑 + 路由端点

- `POST /admin/refresh-models` 端点：手动触发模型列表刷新，解决 model-fetcher ~1h 缓存过时导致新模型不可用的问题；支持 Bearer auth（当配置 proxy_api_key 时）

- Plan routing integration tests：通过 proxy handler 完整路径验证 free/team 账号的模型路由（7 cases），覆盖 plan map 更新后请求解除阻塞的场景

- Dashboard 额度设置面板：可在 Web UI 直接调整额度刷新间隔、主/次预警阈值、自动跳过耗尽账号开关，无需手动编辑 YAML；API `GET/POST /admin/quota-settings` 支持鉴权 (#92)

- 额度自动刷新 + 分层预警：后台每 5 分钟（可配置）定时拉取所有账号的官方额度，缓存到 AccountEntry 供 Dashboard 即时读取；额度达到阈值（默认 80%/90%，可自定义）时显示 warning/critical 横幅；额度耗尽的账号自动标记为 rate_limited 跳过分配，到期自动恢复 (#92)

- Docker 镜像自动发布：push master 自动构建多架构（amd64/arm64）镜像到 GHCR（`ghcr.io/icebear0828/codex-proxy`），docker-compose.yml 切换为预构建镜像，支持 Watchtower 自动更新

- 双窗口配额显示：Dashboard 账号卡片同时展示主窗口（小时限制）和次窗口（周限制）的用量百分比、进度条和重置时间，后端 `secondary_window` 不再被忽略

- 更新弹窗 + 自动重启：点击"有可用更新"弹出 Modal 显示 changelog，一键更新后服务器自动重启、前端自动刷新，零人工干预（git 模式 spawn 新进程、Docker/Electron 显示对应操作指引）

- Model-aware 多计划账号路由：不同 plan（free/plus/business）的账号自动路由到各自支持的模型，business 账号可继续使用 gpt-5.4 等高端模型 (#57)

- Structured Outputs 支持：`/v1/chat/completions` 支持 `response_format`（`json_object` / `json_schema`），Gemini 端点支持 `responseMimeType` + `responseSchema`，自动翻译为 Codex Responses API 的 `text.format`；`/v1/responses` 直通 `text` 字段

- 模型列表自动同步：后端动态 fetch 成功后自动回写 `config/models.yaml`，静态配置不再滞后；前端每 60s 轮询模型列表，新模型无需刷新页面即可选择

- Tuple Schema 支持：`prefixItems`（JSON Schema 2020-12 tuple）自动转换为等价 object schema 发给上游，响应侧还原为数组；OpenAI / Gemini / Responses 三端点统一支持

- WebSocket 传输 + `previous_response_id` 多轮支持：`/v1/responses` 端点自动通过 WebSocket 连接上游，服务端持久化 response，客户端可通过 `previous_response_id` 引用前轮对话实现增量多轮；WebSocket 失败自动降级回 HTTP SSE (#83)

- 账号批量导入导出：Dashboard 支持导出全部账号到 JSON 文件（含 token，用于备份/迁移），支持从 JSON 文件批量导入账号，自动去重 (#82)

- `/v1/responses` 端点：Codex Responses API 直通，无格式转换，支持原始 SSE 事件流和多账号负载均衡

- 模型名后缀系统：通过模型名嵌入推理等级和速度模式（如 `gpt-5.4-high-fast`），CLI 工具（Claude Code、opencode 等）无需额外参数即可控制推理强度和 Fast 模式

- `service_tier` 后缀解析：通过 `-fast`/`-flex` 模型名后缀解析，保留在 proxy 层元数据中（Codex 后端不接受 `service_tier` 请求体字段，Desktop 在 app-server 层处理）

- Dashboard Speed 切换：模型选择器下方新增 Standard / Fast 速度切换按钮

- 代理分配管理页面（`#/proxy-settings`）：双栏矩阵式布局，批量管理数百账号的代理分配
  - 左栏代理组列表：按 Global/Direct/Auto/各代理分组显示计数徽章，点击筛选
  - 右栏账号表格：搜索、状态筛选、分页（50条/页）、Shift+点击连续多选、每行独立代理下拉
  - 批量操作栏：批量设为指定代理、均匀分配到所有活跃代理（round-robin）、按规则分配
  - 导入导出：导出 JSON 分配文件、导入后预览 diff 再确认应用
  - Hash 路由零依赖切换，Header 导航链接（Dashboard ↔ 代理分配）
  - 后端新增 6 个批量 API：assignments 列表/批量分配/规则分配/导出/导入预览/应用导入

- 代理池功能：支持为不同账号配置不同的上游代理，实现 IP 多样化和风险隔离
  - 代理 CRUD：添加、删除、启用、禁用代理（HTTP/HTTPS/SOCKS5）
  - 四种分配模式：Global Default（全局代理）、Direct（直连）、Auto（Round-Robin 轮转）、指定代理
  - 健康检查：定时（默认 5 分钟）+ 手动，通过 ipify API 获取出口 IP 和延迟
  - 不可达代理自动标记为 unreachable，不参与自动轮转
  - Dashboard 代理池管理面板：添加/删除/检查/启用/禁用代理
  - AccountCard 代理选择器：每个账号可选择代理或模式
  - 全套 REST API：`/api/proxies` CRUD + `/api/proxies/assign` 分配管理
  - 持久化：`data/proxies.json`（原子写入，与 cookies.json 同模式）
  - Transport 层支持 per-request 代理：`TlsTransport` 接口新增可选 `proxyUrl` 参数

- Dashboard GitHub Star 徽章：Header 新增醒目的 ⭐ Star 按钮（amber 药丸样式），点击跳转 GitHub 仓库页面，方便用户收藏和获取更新

- Dashboard 检查更新功能：Footer 显示 Proxy 版本+commit 和 Codex Desktop 指纹版本，提供"检查更新"按钮同时检查两种更新
  - Proxy 自更新（CLI 模式）：通过 `git fetch` 检查新提交，自动执行 `git pull + npm install + npm run build`，完成后提示重启
  - Codex 指纹更新：手动触发现有 appcast 检查，自动应用指纹/模型配置变更
  - Docker 兼容：指纹可自动更新，代理代码提示手动 `docker compose up -d --build`
  - Electron 兼容：显示版本信息，更新由桌面应用管理

- `GET /admin/update-status` 端点：返回 proxy 和 codex 两种更新的当前状态

- `POST /admin/check-update` 端点：同时触发 proxy 自检 + codex 指纹检查，自动应用可用更新

- `src/self-update.ts`：Proxy 自更新模块（git 子进程实现，支持检查/拉取/构建）

- GPT-5.4 + Codex Spark 模型支持：新增 `gpt-5.4`（4 种 effort: minimal/low/medium/high）和 `gpt-5.3-codex-spark`（minimal/low），`codex` 别名更新为 `gpt-5.4`

- 扩展推理等级：支持 `minimal`、`xhigh` 等新 effort 值，客户端发送的任意 `reasoning_effort` 均透传到后端

- 模型家族矩阵选择器：Dashboard 模型选择从平面下拉改为家族列表 + 推理等级按钮组，通过 `/v1/models/catalog` 端点获取完整目录

- 泛化模型识别：`isCodexCompatibleId()` 同时匹配 `gpt-X.Y-codex-*` 和裸 `gpt-X.Y` 格式，确保新模型命名规范变化时自动接入

- 代码示例动态 reasoning_effort：CodeExamples 组件根据选中的推理等级自动插入 `reasoning_effort` 参数

- Reasoning/Thinking 输出支持：始终向 Codex API 发送 `summary: "auto"` 以获取推理摘要事件；OpenAI 路由在客户端发送 `reasoning_effort` 时以 `reasoning_content` 输出；Anthropic 路由在客户端发送 `thinking.type: enabled/adaptive` 时以 thinking block 输出；未知 SSE 事件记录到 debug 日志以便发现新事件类型

- 图片输入支持：OpenAI、Anthropic、Gemini 三种格式的图片内容现在可以正确透传到 Codex 后端（`input_image` + data URI），此前图片被静默丢弃

- 每窗口使用量计数器：Dashboard 主显示当前窗口内的请求数和 Token 用量，累计总量降为次要灰色小字；窗口过期时自动归零（时间驱动，零 API 开销），后端同步作为双保险校正

- 窗口时长显示：从后端同步 `limit_window_seconds`，AccountCard header 显示窗口时长 badge（如 `3h`），重置时间行追加窗口时长文字

- Dashboard 账号列表新增手动刷新按钮：点击重新拉取额度数据，刷新中按钮旋转并禁用；独立 `refreshing` 状态确保刷新时列表不清空；标题行右侧显示"更新于 HH:MM:SS"时间戳（桌面端可见）

- 空响应计数器：每个账号追踪 `empty_response_count`，通过 `GET /auth/accounts` 可查看，窗口重置时自动归零

- 空响应日志增强：日志中显示账号邮箱（`Account xxxx (email) | Empty response`），便于定位问题账号

- 空响应检测 + 自动换号重试：Codex API 返回 HTTP 200 但无内容时，非流式自动切换账号重试（最多 3 次），流式注入错误提示文本

- 自动提取 Chromium 版本：`extract-fingerprint.ts` 从 `package.json` 读取 Electron 版本，通过 `electron-to-chromium` 映射为 Chromium 大版本，`apply-update.ts` 自动更新 `chromium_version` 和 TLS impersonate profile

- 动态模型列表：后台从 Codex 后端自动获取模型目录，与静态 YAML 合并（`src/models/model-store.ts`、`src/models/model-fetcher.ts`）

- `/debug/models` 诊断端点，展示模型来源（static/backend）与刷新状态

- 完整 Codex 模型目录：GPT-5.3/5.2/5.1 全系列 base/high/mid/low/max/mini 变体（23 个静态模型）

- OpenCode 平台支持（`opencode.json` 配置文件）

- Vitest 测试框架（account-pool、codex-api、codex-event-extractor 单元测试）

- request-id 中间件注入全局请求链路 ID

- Dockerfile 安全加固（非 root 用户运行、HEALTHCHECK 探针）

### Fixed

- Electron 模式下 `data/local.yaml` 中的 `server.host` 配置不生效——Electron 硬编码 `127.0.0.1` 覆盖了用户配置，现在 `local.yaml` 显式设置的 host 优先于启动参数（#175）

- Dashboard 清空上游代理后 reload 被环境变量 `HTTPS_PROXY` 覆盖回来——`local.yaml` 显式设置的 `proxy_url` 现在优先于环境变量

- Release 资产命名统一：`artifactName` 模板强制 `Codex-Proxy-{version}-{os}-{arch}.{ext}`，消除 `Codex.Proxy` vs `Codex-Proxy` 重复，x64 DMG 现在明确标注架构（`mac-x64`）

- macOS x64 构建前清理旧资产，避免 release 页面出现重复文件

- 配置 overlay 机制：Dashboard 设置写入 `data/local.yaml`（gitignored），不再修改 `config/default.yaml`
  - `git pull` 不会覆盖用户自定义设置（proxy_api_key、rotation_strategy、quota 等）
  - `config/default.yaml` 的 `proxy_api_key` 默认值改为 `null`（自动生成）

- 额度恢复后账号仍显示"已限速"（#162）
  - usage-refresher 发现 `limit_reached: false` 时主动调用 `clearRateLimit()` 恢复 active 并清除 `rate_limit_until`

- Anthropic `/v1/messages` 截图场景 400 报错：`tool_result.content` 不支持 image block
  - Schema 放行 image block；翻译层将图片提取为紧随 `function_call_output` 的 user message（`input_image`）

- 代理自动检测使用 `host.docker.internal` 主机名导致 curl 无法解析（#114）
  - 探测成功后通过 DNS lookup 解析为 IP 地址，避免 curl subprocess DNS 解析失败

- OAuth 登录失败后重试报 "Invalid or expired session"（#154）
  - Session 改为 peek → exchange 成功 → delete 生命周期，exchange 失败时 session 保留可重试

- `withDirectFallback` 未捕获 curl exit code 5（代理解析失败），不会 fallback 直连
  - `isProxyNetworkError` 新增 `could not resolve proxy` 和 `curl exited with code 5` 匹配

- curl error 61：fingerprint 的 `Accept-Encoding: br, zstd` 覆盖了 `--compressed` 自动协商，系统 curl 不支持 br/zstd 时解压失败
  - curl-cli-transport 统一跳过 `Accept-Encoding` header，由 `--compressed` 按 curl 实际能力协商

- 系统 curl 不支持 `--compressed` 时启动报错
  - 启动时探测支持情况，不支持则跳过该 flag 并提示安装 curl-impersonate

- 模型列表启动时不更新：token 刷新与 model fetch 存在竞态，初始 fetch 跳过后直接等 1 小时
  - model-fetcher 改为 fast-retry（10s 间隔，最多 12 次），账号就绪后立即拉取
  - `config/models.yaml` 补回 gpt-5.4/5.4-mini/5.3-codex（3/18 后端已恢复）

- 运行时缓存（模型目录同步、版本检测结果）直接写入 git 跟踪的 `config/` 文件，导致仓库频繁变脏
  - `model-store` 的 `syncStaticModels()` 改写 `data/models-cache.yaml`（gitignored）
  - `update-checker` 的 `applyVersionUpdate()` 改写 `data/version-state.json`（gitignored）
  - `config/` 目录现在对运行时操作只读，仅 admin API 设置变更例外

- Responses SSE 新事件（`response.output_item.added` with `item.type=message`、`response.content_part.added/done`）未被识别，导致 `[CodexEvents] Unknown event` 日志刷屏

- 新模型（如 `gpt-5.4-mini`）无法被动态发现的问题
  - 移除 `isCodexCompatibleId()` 白名单过滤，信任后端 `/codex/models` 返回

- 同一 Team 的多个账号因共享 `chatgpt_account_id` 只能添加一个的问题（#126）
  - 去重逻辑改为 `accountId + userId` 组合键，Team 成员各自保留独立条目
  - `AccountEntry` 新增 `userId` 字段，持久化层自动回填

- 额度耗尽账号仍显示「活跃」并接收请求的问题（#115）
  - `markQuotaExhausted()` 现在可以覆盖 `rate_limited` 状态（仅延长，不缩短 reset 时间）
  - 后台额度刷新现在同时检查 `rate_limited` 账号，防止因 429 短暂 backoff 导致漏检

- `/v1/responses` 不再强制要求 `instructions` 字段，未传时默认空字符串（#71）
  - 修复 Cherry 等第三方客户端不传 `instructions` 时返回 400 的兼容性问题

- CI 构建修复：WebSocket 传输 `instructions` 类型不匹配（TS2322）导致 Electron/Docker 编译失败

- `shared/i18n/translations.ts` 移除中英文重复 `selectAll` key（Vite 警告）

- `sync-changelog.yml` 推送步骤加 rebase 重试（解决与 bump-electron 并行推送竞态）

- 删除账号后额度预警横幅未清除：`DELETE /auth/accounts/:id` 漏调 `clearWarnings()`，导致已删除账号的 quota warning 残留在前端 (#100)

- macOS Electron 桌面版登录报 `spawn Unknown system error -86`：CI 在 arm64 runner 上同时构建 arm64/x64 DMG，但只下载 arm64 的 curl-impersonate，导致 Intel Mac 用户 spawn 失败（EBADARCH）；拆分为 per-arch 构建 + `setup-curl.ts` 支持 `--arch` 交叉下载；错误提示改为明确的架构不匹配诊断 (#96)

- 默认关闭 desktop context 注入：之前每次请求注入 ~1500 token 的 Codex Desktop 系统提示，导致 prompt_tokens 虚高；新增 `model.inject_desktop_context` 配置项（默认 `false`），需要时可手动开启 (#95)

- 前端缓存问题：`index.html` 设置 `Cache-Control: no-cache` 防止浏览器缓存旧页面，`/assets/*` 设置 immutable 长缓存（Vite content hash）

- 自动更新重启可靠性：移除 `.restart-helper.cjs` 临时脚本方案，改为直接 spawn 新进程 + 复用 `index.ts` 内置 EADDRINUSE 重试（10 次 × 1s）；新增 nodeExe 存在性校验防止无声死亡，子进程输出写入 `.restart.log` 便于排查启动失败

- 429 真实冷却时间：从 429 错误响应体解析 `resets_in_seconds` / `resets_at`，账号按后端实际冷却期（如 free 计划 5.5 天）标记限速，不再使用硬编码 60s 默认值 (#65)

- 429 自动降级：收到 429 后自动尝试下一个可用账号，所有账号耗尽后才返回 429 给客户端 (#65)

- 调度优先级优化：`least_used` 策略新增 `window_reset_at` 二级排序，配额窗口更早重置的账号优先使用 (#65)

- JSON Schema `additionalProperties` 递归注入：`injectAdditionalProperties()` 递归注入 `additionalProperties: false` 到 JSON Schema 所有 object 节点，覆盖 `properties`、`patternProperties`、`$defs`/`definitions`、`items`、`prefixItems`、组合器（`oneOf`/`anyOf`/`allOf`）、条件（`if`/`then`/`else`），含循环检测；三个端点（OpenAI/Gemini/Responses passthrough）统一调用 (#64)

- CONNECT tunnel header 解析：循环跳过中间 header block（CONNECT 200、100 Continue），修复代理模式下 tunnel 的 `HTTP/1.1 200` 被当作真实状态码导致上游 4xx 错误被掩盖为 502 的问题 (#64)

- 上游 HTTP 状态码透传：非流式 collect 路径从错误消息提取真实 HTTP 状态码，不再硬编码 502；提取 `toErrorStatus()` 辅助函数统一 4 处 StatusCode 转换 (#64)

- Dashboard 中英文切换按钮宽度跳变：`StableText` 的 `reference` 从英文硬编码改为 `t()` 动态取值，按钮宽度跟随当前语言自适应

- Dashboard "指纹更新中..." 按钮竖排显示：更新状态按钮添加 `whitespace-nowrap`，防止 CJK 字符逐字换行

- CI 版本跳号（v1.0.28 → v1.0.30）：`sync-electron.yml` 的 `cancel-in-progress` 改为 `false`，避免 workflow 被取消后 tag 已推送但版本号未同步回 master；合并两次 `git push` 为一次减少部分推送窗口

- 混合 plan 账号路由失败：free 和 team/plus 账号混用时，请求 plan 受限模型（如 `gpt-5.4`）可能 fallback 到不兼容的 free 账号导致 400 错误，现在严格按 plan 过滤，无匹配账号时返回明确错误而非降级 (#54)

- `cached_tokens` / `reasoning_tokens` 透传：从 Codex API 响应的 `input_tokens_details` 和 `output_tokens_details` 中提取，传递到 OpenAI（`prompt_tokens_details`）、Anthropic（`cache_read_input_tokens`）、Gemini（`cachedContentTokenCount`）三种格式，覆盖流式和非流式模式 (#55, #58)

- Dashboard 模型选择器使用后端 catalog 的 `isDefault` 字段，替代硬编码 `gpt-5.4`

- Docker 端口修复：锁定容器内 `PORT=8080`（`environment` 覆盖 `env_file`），HEALTHCHECK 固定检查 8080，`.env` 的 PORT 仅控制宿主机暴露端口，修复自定义 PORT 时健康检查失败和端口映射不匹配的问题 (#40)

- Docker Compose 暴露 OAuth 回调端口 1455，修复容器内登录时 "Operation timed out" 的问题

- README Docker 快速开始补充 `cp .env.example .env` 步骤，修复新用户因缺少 `.env` 文件导致 `docker compose up -d` 启动失败的问题 (#38)

- 识别 `response.output_item.done`、`response.incomplete`、`response.queued` Codex SSE 事件，消除 "Unknown event" 日志噪音

- 剥离 `service_tier` 字段：Codex 后端不接受请求体中的 `service_tier`，现在 proxy 在发送前自动移除，修复 `-fast` 后缀导致 "Unsupported service_tier" 报错

- 更新 gpt-5.4 推理等级：`minimal` → `none`，新增 `xhigh`（与后端实际支持的值对齐）

- 添加 `OpenAI-Beta` 请求头：与 Codex Desktop 保持一致（`responses_websockets=2026-02-06`）

- 流式 SSE 请求不再设置 `--max-time` 墙钟超时，修复思考链（reasoning/thinking）在 60 秒处中断的问题；连接保护由 header 超时 + AbortSignal 提供，非流式请求（models、usage）超时不受影响

- Anthropic 路由 `thinking`/`redacted_thinking` content block 验证失败：Claude Code `/compact` 发送含 extended thinking 的对话历史时触发 400 Zod 错误，现已添加到 schema

- Anthropic 路由上下文 token 始终显示 0%：`message_delta` 事件缺少 `input_tokens`，Claude Code 无法计算上下文占比，现在从 `response.completed` 提取后一并返回

- 工具 schema 缺少 `properties` 字段导致 400 错误：MCP 工具发送 `{"type":"object"}` 无 `properties` 时，Codex 后端拒绝请求；现在所有格式转换器（OpenAI/Anthropic/Gemini）统一注入 `properties: {}`（PR #22）

- 额度窗口刷新后 Dashboard 仍显示累计 Token：本地计数器从未按窗口重置，现在 `refreshStatus()` 每次 acquire/getAccounts 时检查 `window_reset_at`，过期自动归零窗口计数器

- 空响应重试循环中账号双重释放：外层 catch 使用原始 `entryId` 而非当前活跃账号，导致换号重试失败时 double-release（`proxy-handler.ts`）

- `apply-update.ts` 模型比较不再误报删除：静态提取只含 2 个硬编码模型，与 YAML 的 24 个比较会产生 22 个假删除，现在只报新增

- `update-checker.ts` 子进程超时保护：`fork()` 添加 5 分钟 kill timer，防止挂起导致 `_updateInProgress` 永久锁定

- `model-fetcher.ts` 初始定时器添加 try/finally，防止异常中断刷新循环

- `apply-update.ts` 移除 `any` 类型（`mutateYaml` 回调参数）

- `ExtractedFingerprint` 接口统一：提取到 `scripts/types.ts` 共享，`extract-fingerprint.ts` 和 `apply-update.ts` 共用

- 强化提示词注入防护：`SUPPRESS_PROMPT` 从弱 "ignore" 措辞改为声明式覆盖（"NOT applicable"、"standard OpenAI API model"），解决 mini 模型仍泄露 Codex Desktop 身份的问题

- 非流式请求错误处理：`collectTranslator` 抛出 generic Error 时返回 502 JSON 而非 500 HTML（`proxy-handler.ts`）

- `desktop-context.md` 提取损坏修复：`extractPrompts()` 的 end marker 从 `` `; `` 改为 `` `[,;)] `` 正则，防止压缩 JS 代码注入 instructions 导致 tool_calls 失效（#13）

- 清除 `config/prompts/desktop-context.md` 中第 71 行起被污染的 ~7KB JS 垃圾代码

- TLS 伪装 profile 确定性解析：用已知 Chrome profile 列表（`KNOWN_CHROME_PROFILES`）替代不可靠的 runtime 检测，确保 `--impersonate` 目标始终有效（如 `chrome137` → `chrome136`）

- FFI transport 硬编码 `"chrome136"` 改为使用统一解析的 profile（`getResolvedProfile()`）

- `getModels()` 死代码：`allModels` 作用域修复，消除不可达分支

- `reloadAllConfigs()` 异步 lazy import 改为同步直接导入，避免日志时序不准

- 模型合并 reasoning efforts 判断逻辑从 `length > 1` 改为显式标志

- `scheduleNext()` 添加 try/finally 防止异常中断刷新循环

- 未认证启动时抑制无意义的 warn 日志

- `getModelCatalog()` / `getModelAliases()` 返回浅拷贝，防止外部意外修改

- `ClaudeCodeSetup.tsx` 文件名与导出名不一致，重命名为 `AnthropicSetup.tsx`

- Dashboard 模型偏好从硬编码 `gpt-5.2-codex` 改为使用 `codex` 别名

- 构建脚本 `vite build --root web` 兼容性问题，改用 `npm run build:web`

- Docker 容器内代理自动检测失败：`detectLocalProxy()` 现在同时探测 `127.0.0.1`（裸机）和 `host.docker.internal`（Docker 容器→宿主机），零配置即生效

### Fixed (pipeline)

- Prompt 提取括号定位修复：`extractPrompts()` 的 `lastIndexOf("[")` 无限回溯导致匹配到无关 `[`，截取错误代码片段产出乱码；改为 50 字符窗口内搜索

- Prompt 覆写安全校验：`savePrompt()` 和 `applyAutoChanges()` 新增内容验证（最小长度 50 字符、乱码行数 ≤3），拒绝将损坏数据写入 `config/prompts/`

- `title-generation.md` 修复：还原因提取 bug 损坏的 title 生成 prompt（第 17-35 行乱码）

### Changed (previous)

- 模型目录大幅更新：后端移除 free 账号的 `gpt-5.4`、`gpt-5.3-codex` 全系列（plus 及以上仍可用），新旗舰模型为 `gpt-5.2-codex`（`codex` 别名指向此模型）

- 新增模型：`gpt-5.2`、`gpt-5.1-codex`、`gpt-5.1`、`gpt-5-codex`、`gpt-5`、`gpt-oss-120b`、`gpt-oss-20b`、`gpt-5-codex-mini`

- 模型目录从 23 个静态模型精简为 11 个（匹配后端实际返回）

## [v0.8.0](https://github.com/icebear0828/codex-proxy/releases/tag/v0.8.0) - 2026-02-24

### Added

- 原生 function_call / tool_calls 支持（所有协议）

### Fixed

- 格式错误的 chat payload 返回 400 `invalid_json` 错误

## [v0.7.0](https://github.com/icebear0828/codex-proxy/releases/tag/v0.7.0) - 2026-02-22

### Added

- `developer` 角色支持（OpenAI 协议）
- 数组格式 content 支持
- tool / function 消息兼容（所有协议）
- 模型响应中自动过滤 Codex Desktop 指令

### Changed

- 清理无用代码、未使用配置，修复类型违规

### Fixed

- 启动日志显示配置的 `proxy_api_key` 而非随机哈希
- 首次 OAuth 登录后 `useStatus` 未刷新

## [v0.6.0](https://github.com/icebear0828/codex-proxy/releases/tag/v0.6.0) - 2026-02-21

### Added

- libcurl-impersonate FFI 传输层，Chrome TLS 指纹
- pnpm / bun 包管理器支持

### Changed

- README 快速开始按平台重组

### Fixed

- Docker 构建完整修复链（代理配置、BuildKit 冲突、host 网络、源码复制顺序、layer 优化）
- `.env` 行内注释被误解析为 JWT token
- Anthropic / Gemini 代码示例跟随所选模型
- `proxy_api_key` 配置未在前端和认证验证中使用
- 删除按钮始终可见，不被状态徽章遮挡

## [v0.5.0](https://github.com/icebear0828/codex-proxy/releases/tag/v0.5.0) - 2026-02-20

### Added

- Dashboard 暗色 / 亮色主题切换
- 国际化支持（中文 / 英文）
- 自动代理检测（mihomo / clash / v2ray）
- 局域网登录分步教程
- Preact + Vite 前端架构
- Docker 容器部署支持
- 共享代理处理器，消除路由重复

### Changed

- Dashboard 重写为 Tailwind CSS
- 协议 / 语言两级标签页（OpenAI / Anthropic / Gemini × Python / cURL / Node.js）
- 内联 SVG 图标替换字体图标
- 系统字体替换 Google Fonts
- 架构审计修复（P0-P2 稳定性与可靠性）

### Fixed

- 移除所有 `any` 类型
- 修复图标文字闪烁（FOUC）
- 修复未认证时的重定向循环
- 移除虚假的 Claude / Gemini 模型别名，使用动态目录
- Dashboard 配置改为只读，修复 HTTP 复制按钮
- 恢复模型下拉选择器

## [v0.4.0](https://github.com/icebear0828/codex-proxy/releases/tag/v0.4.0) - 2026-02-19

### Added

- Anthropic Messages API 兼容路由（`POST /v1/messages`）
- Google Gemini API 兼容路由
- 桌面端上下文注入（模拟 Codex Desktop 请求特征）
- 多轮对话会话管理
- 自动更新检查管道（Appcast 轮询 + 版本提取）
- 中英双语 README

## [v0.3.0](https://github.com/icebear0828/codex-proxy/releases/tag/v0.3.0) - 2026-02-18

### Added

- curl-impersonate TLS 指纹模拟
- Chromium 版本自动检测与动态 `sec-ch-ua` 生成
- 请求时序 jitter 随机化
- Dashboard 实时代码示例与配额显示

### Fixed

- curl 请求修复

## [v0.2.0](https://github.com/icebear0828/codex-proxy/releases/tag/v0.2.0) - 2026-02-17

### Added

- Dashboard 多账户管理 UI
- OAuth PKCE 登录流程（固定 `localhost:1455` 回调）
- 架构审计：伪装加固、自动更新机制、健壮性提升

### Changed

- 硬编码值提取到配置文件
- 清理无用代码

## [v0.1.0](https://github.com/icebear0828/codex-proxy/releases/tag/v0.1.0) - 2026-02-17

### Added

- OpenAI `/v1/chat/completions` → Codex Responses API 反向代理核心
- 配额 API 查询（`/auth/accounts?quota=true`）
- Cloudflare TLS 指纹绕过
- SSE 流式响应转换
- 模型列表端点（`GET /v1/models`）
- 健康检查端点（`GET /health`）
