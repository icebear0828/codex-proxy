# 模型定价内置默认值兼容说明（#907）

Docker 镜像不再把镜像内的 `model-pricing.yaml` 补种进挂载的配置卷，而是由服务端直接读取镜像内的
`/defaults/model-pricing.yaml`。这样做的原因：补种出来的副本属于“用户文件”，一旦配置卷被播种过，旧价格
就会永远压过镜像升级带来的新价格（表现为成本估算长期停在旧单价，而 token 统计正常）。

本文件记录该行为的兼容边界，改动定价链路前请通读。

## 生效范围

- 只有镜像设置了 `CODEX_PROXY_BUILTIN_DEFAULTS_DIR`（两个 Dockerfile 都指向 `/defaults`）时才进入
  “内置模式”。源码运行、Electron、npm 与 Lite 便携包默认不设置该变量，行为与以前完全一致。
- 内置模式只作用于**实时配置目录**（`getConfigDir()`）。显式传入的自定义配置目录（测试夹具、内嵌布局）
  仍然只读取该目录自身，不回落到镜像默认值。

## 优先级（低 → 高）

| 层 | 来源 | 内置模式 | 非内置模式 |
|----|------|----------|------------|
| 1 | 动态/缓存远程价格表（`data/model-pricing-cache.json`） | 生效，最低回退 | 生效，最低回退 |
| 2 | 镜像内置 `model-pricing.yaml` | 生效 | 不参与 |
| 3 | 配置卷 `config/model-pricing.yaml`（无 YAML 时用 `.json`） | 仅当内容**不是**已知的官方发行版本时生效 | 生效（YAML 优先于 JSON） |
| 4 | `config/model-pricing.override.yaml` | 生效，最高 | 生效，最高 |

`model-pricing.override.yaml` 与 `model-pricing.yaml` 使用同一 schema，但**按模型部分覆盖**：只写需要改价
的模型即可，每个模型仍需写全 `input_usd_per_million` / `cached_input_usd_per_million` /
`output_usd_per_million`（图片模型可选 `image_*`）。

## 兼容矩阵

| 场景 | 行为 |
|------|------|
| 全新配置卷（无定价文件） | 直接使用镜像内置价格表，不创建 `config/model-pricing.yaml` |
| 旧镜像补种的过期副本 | 命中内置 SHA-256 白名单 → 视为过期种子，忽略其全部条目，改用镜像内新价格；**文件保持原样、不删除、不修改** |
| 用户改过任意一个字节（含注释、空白） | 视为自定义，对该文件列出的模型保持权威并打印一次迁移提示；镜像内置值只补齐它没写的模型 |
| 文件被编辑器改写为 CRLF | 比较前只把 CRLF 归一化为 LF，仍可识别为官方版本；其他归一化（BOM、孤立 `\r`）不做 |
| 只有 `config/model-pricing.json` | 按历史行为作为配置卷价格表（权威层 3），不被当作官方发行版本 |
| 镜像内置文件缺失或无法解析 | 回退到配置卷价格表，打印一条去重警告，不阻断启动 |
| `model-pricing.override.yaml` 为空/纯注释或格式无效 | 空/纯注释视为无覆盖；格式无效且存在基础价格表时打印一次警告并回退基础价格表，仅当无任何基础价格表时报错并指向 override 文件 |
| 用户希望完全回到镜像价格 | 删除 `config/model-pricing.yaml`（或把要保留的价格搬进 override 文件） |
| 降级到未设置该环境变量的旧镜像 | 旧镜像逻辑不变：只补种缺失文件，价格表以配置卷为权威 |

## 维护规则

1. 白名单只用于识别迁移前的历史默认表。此后的镜像不再复制默认价目表，更新价目表时无需追加摘要。请保留已有摘要，以继续支持从旧镜像升级。
2. 摘要 = SHA-256(CRLF → LF 之后的文件字节)。取全部历史版本：

   ```bash
   git log origin/dev --format=%H -- config/model-pricing.yaml |
     while read -r c; do
       git show "$c:config/model-pricing.yaml" |
         python3 -c 'import hashlib,sys; print(hashlib.sha256(sys.stdin.buffer.read().replace(b"\r\n", b"\n")).hexdigest())'
     done | sort -u
   ```

3. 白名单必须是显式常量：镜像内部看不到仓库历史，也不允许为识别价格而发起网络请求。
4. 识别失败的方向必须偏向“保留用户数据”：只有完全命中白名单才忽略旧文件。

## 明确不做的事

- 不修改、不迁移、不删除用户配置卷里的任何文件（包括识别为过期种子的那份）。
- 不重构 `data/model-pricing-cache.json` 的读写路径与动态同步逻辑。
- 不改变 YAML 优先于 JSON 的历史优先级。

## 相关代码与测试

- `src/auth/usage-pricing.ts` — 分层合并、override、内置目录解析
- `src/auth/model-pricing-stock.ts` — 官方发行版本 SHA-256 白名单
- `docker-entrypoint.sh`、`scripts/docker/lite-entrypoint.sh` — 内置模式下仅跳过顶层 `model-pricing.yaml` / `model-pricing.json`
- `tests/unit/auth/pricing-builtin-defaults.test.ts` — 升级、用户自定义、override、全新挂载
- `tests/unit/ci/docker-entrypoint-seed.test.ts` — 两个 entrypoint 的补种/跳过行为
- `tests/_fixtures/pricing/model-pricing-stock-2026-11-03.yaml` — 真实历史版本样本（摘要见白名单）
