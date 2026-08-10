# VCFS 调用接口规范（CLI + HTTP，区分内/外部调用）

> 依据 `vcfs-design.md` **v5.3**（含 2026-08-10 设计评审决议 **D1–D20**）整理。
> 本文定义 VCFS 全部对外接口与对内（客户端↔服务端）协议：每个命令 / 端点的**输入、输出、处理逻辑**。
> 修订记录：v2.1（本版）鉴权模型按用户要求简化为 **仅管理员操作需要鉴权，其余匿名可用**（修订 D1 资源 owner 强制授权、D11 `auth_read` 收紧）。
> v2.0 由 v5.2 参考升级至 v5.3，新增内/外调用分层、D1–D20 决策、refcount、corrupt 统一拦截、owner 授权、bootstrap token、参数校验/配额、link 降级等。

---

## 一、调用面总览（内 / 外区分）

VCFS 采用 **LFS 式 client/server 唯一架构**：`vcfs-server` 是唯一写者（拥有全部索引 / store / oplog / 功能逻辑），`vcfs` CLI 是瘦客户端（只做文件访问、hash/指纹采集、git filter、worktree 创建）。所有数据写入必须经 server。

由此定义**三个调用面**：

| 调用面 | 入口 | 调用者 | 对谁开放 | 说明 |
|--------|------|--------|----------|------|
| **A. 对外 · CLI 客户端** | `vcfs ...` | 用户、脚本、任务调度器、CI | 外部 | 日常操作的唯一推荐入口；每个命令内部经 HTTP 调 server |
| **B. 对外 · CLI 服务端** | `vcfs-server ...` | 管理员（运维） | 外部（运维面） | server 初始化、启动、token 签发/吊销，**本地执行**，不走 HTTP |
| **C. 对外 · HTTP API** | `http(s)://<server>:<port>/...` | 外部系统**直接集成** | 外部（可选） | 与 CLI 同语义；外部系统可跳过 CLI 直接调用 |
| **D. 对内 · wire 协议** | 同上 HTTP 端点（**含仅内部端点**） | vcfs CLI 客户端、git filter 进程 | 仅内部 | 同一套 HTTP 端点作为 CLI↔server 的内部协议；其中 `/materialize`、`/index/*`、`/refs/report`、`/sandboxes/report-worktrees`、`/fsck`、`/collections/search`、`/sandboxes/dashboard` 等**以内部为主**（外部一般不应直接调用） |
| **E. 对内 · Git filter** | `vcfs clean` / `vcfs smudge`（被 git 调起） | git（add/checkout/merge） | 仅内部 | git 触发，不经用户命令；内部再调 server HTTP |
| **F. 对内 · server 内部模块** | CAS / BoltDB 索引 / 功能层 / 观测层 | server 进程内 | 仅内部 | 同进程调用，不跨进程，本文不展开 |

```
                    ┌────────────────────────────────────────────┐
 外部系统/用户/脚本  │                  VCFS                        │
   │                │                                            │
   │  对外          │    ┌──────────────┐    ┌─────────────────┐  │
   │───────────────►│    │  vcfs CLI    │───►│   vcfs-server   │  │
   │ CLI / HTTP     │    │ (对外入口A)   │对内│  (唯一写者)      │  │
   │                │    │  git filter  │wire│  /index /object │  │
   │                │    │ (E,被git调起)│───►│  /materialize   │  │
   │                │    └──────────────┘    │  /refs /prune   │  │
   │                │                        └─────────────────┘  │
   │                │                          ▲  CAS / 索引/oplog │
   │                │                          └── 对内(F,同进程)  │
   └────────────────┘                                            └────┘
```

**一句话**：外部系统通过 **CLI** 或 **HTTP** 驱动 VCFS；CLI 内部把每个操作拆成若干 **HTTP（wire）** 调用交给 server 执行；git 在 add/checkout 时通过 **clean/smudge filter** 间接调用 server。

---

## 二、通用约定

### 2.1 传输

- 基础 URL：`http(s)://<server-addr>:<port>/`；单机模式为 `http://127.0.0.1:<port>/`。
- 请求体：管理类/数据类 JSON（`application/json`）；大文件上传/下载用流式二进制（`application/octet-stream`）。
- **一 server 一 repo**（D3）：一个 server 实例服务一个仓库，索引无 repo 命名空间；多仓库必须多 server 实例。

### 2.2 追踪与响应

- 每个 HTTP 响应携带 `op_id`（本次请求 UUID）；CLI 一次命令 = 一个 `op_id`，贯穿其全部子操作与日志（9.1 原则）。
- 事件日志（oplog）中所有操作自动记录 `by: <username>`；每次 HTTP 请求带 `X-VCFS-Op-Id` 头可显式透传关联 op_id。

### 2.3 错误码（统一格式）

```json
{ "error": { "code": "VCFS_OID_MISMATCH", "message": "...", "detail": "..." }, "op_id": "..." }
```

| 错误码 | HTTP | 说明 |
|--------|------|------|
| `VCFS_BAD_REQUEST` | 400 | 参数缺失/格式错误/校验失败（D12 入参校验） |
| `VCFS_BAD_SANDBOX_ID` | 400 | sandbox_id 不符合白名单/超长/含 `..`（D12） |
| `VCFS_PATH_OUT_OF_ROOT` | 400 | 路径 Clean 后越出沙箱根/目标目录（D12） |
| `VCFS_OID_MISMATCH` | 400 | 上传内容哈希与 oid 不符（D13） |
| `VCFS_UNAUTHORIZED` | 401 | token 缺失/无效/过期/已吊销（D14） |
| `VCFS_FORBIDDEN` | 403 | 权限不足（非管理员调用管理员端点） |
| `VCFS_ADMIN_REQUIRED` | 403 | 该操作要求管理员 token |
| `VCFS_NOT_FOUND` | 404 | 资源不存在 |
| `VCFS_VERSION_NOT_FOUND` | 404 | 指定的 `@vN` 版本不存在 |
| `VCFS_ALREADY_COMPLETED` | 409 | 沙箱已 complete，重复 complete 拒绝 |
| `VCFS_SANDBOX_EXISTS` | 409 | sandbox_id 已存在（含已删除记录，D19 不复用） |
| `VCFS_COLLECTION_FROZEN` | 409 | 收集箱已冻结，禁止 add/remove |
| `VCFS_CORRUPT_OBJECT` | 409 | oid 已标 corrupt，所有还原/下载路径统一拦截（D6） |
| `VCFS_VERSION_DESTROYED` | 410 | 请求的版本已标 `destroyed`（内容已丢失，仅可追溯） |
| `VCFS_QUOTA_EXCEEDED` | 413 | 超过 `[limits]` 配额（D13） |
| `VCFS_REFERENCED` | 409 | 仍有活引用，禁止删除 store 对象（D15） |
| `VCFS_BACKEND_UNAVAILABLE` | 502 | 存储后端不可达 |
| `VCFS_INTERNAL_ERROR` | 500 | 服务端内部错误 |

### 2.4 幂等与重试

- **所有索引写入幂等**（同 oid 重复写返回同值；同 sandbox_id 重复 complete 报 `VCFS_ALREADY_COMPLETED` 并提示查事件）。
- clean 上传前先 `HEAD /objects/{oid}`，已存在则跳过上传（**D9**）。
- RemoteBackend 读写带超时、重试、幂等；NASBackend 为 LAN 文件复制，无网络重试。
- 崩溃一致性：写顺序固定为 **① 后端 → ② 索引（单事务）→ ③ oplog**，任意点崩溃可自愈（见 §六.6）。

### 2.5 CLI 退出码约定

| 退出码 | 含义 |
|--------|------|
| 0 | 成功 |
| 1 | 业务/执行失败（含 server 返回 4xx/5xx 的传播） |
| 2 | 参数错误（usage） |
| 130 | 用户中断（Ctrl-C） |
| doctor | 0 = 全部 ok；非 0 = 存在 `fail`（`warn` 不影响退出码） |

> smudge/clean 是 git filter：成功 = **退出 0 + stdout 输出正确内容**；拒绝 = **非零退出 + stderr 提示**，**严禁"空输出 + 退出码 0"**（否则 git 把空内容写入工作目录，静默清空用户修改，**D4**）。

---

## 三、鉴权模型（v5.4 修订：仅管理员需要鉴权）

> 本版按用户要求修订：**除管理员操作外，其余全部操作不再需要鉴权**（匿名可用）。
> 由此**修订 D1**（资源 owner 强制授权取消，`creator` 保留为审计字段）与 **D11**（`auth_read` 收紧取消，读端点默认开放）。

### 3.1 模型

- **普通操作（匿名，无需鉴权）**：创建/完成沙箱、上传/下载对象、物化、元数据读写、收集箱日常操作（create / add / freeze / export）、所有查询与对比（status / log / diff / fetch / list / show / dashboard / events）、只读诊断等。
- **管理员操作（需管理员 token）**：破坏性或治理性操作——`--purge` 删除 store 对象、`prune` 清理、`collection delete`、`fsck --repair`、`auth issue`。
- **鉴权边界默认**：`DELETE /sandboxes/{id}`（非 purge，仅删记录/worktree、保留文件版本）为普通操作；**一旦涉及删除 store 对象**（purge / prune / collection delete / fsck repair）即需管理员。

### 3.2 管理员 token

- 签发：`vcfs-server auth issue <username>` 签发**管理员 token**；server **首启**走一次性 **bootstrap token**（stdout + `bootstrap.token` 0600），首个管理员用它签发正式 token 后作废（D14 保留）。
- token 属性 `{username, role: admin, exp, issued_at}`，默认 30 天（`auth.token_ttl` 可调），过期需重签；`auth revoke <username>` **即时生效**（server 每次请求校验）。
- 客户端 `.vcfs/config.toml` 中的 token **仅在执行管理员操作时需要**；文件权限 0600；`.vcfs/` 必须加入 `.gitignore`。
- LAN 内使用，建议内网受控或 TLS。
- 审计：管理员操作在 oplog 记 `by: <username>`；普通操作 `by` 为缺省值（如 `anonymous` 或客户端上报的来源标识），`creator` 字段保留为审计信息。

### 3.3 鉴权矩阵

| 操作 / 端点 | 是否鉴权 |
|------|------|
| `POST /auth/issue` | **管理员**（或首启 bootstrap token） |
| `DELETE /sandboxes/{id}?purge=true` | **管理员** |
| `POST /prune` | **管理员** |
| `DELETE /collections/{name}@v` | **管理员** |
| `POST /fsck`（`repair=true`） | **管理员** |
| `vcfs-server auth issue / revoke / list`（本地命令） | 管理员（本机执行） |
| **其余全部**（沙箱 / 对象 / 物化 / 元数据 / 收集箱 / 查询 / 诊断只读、`DELETE /sandboxes/{id}` 非 purge、`GET /health`） | **否（匿名）** |

> 若未来需要重新收紧（如开放公网），可复启同一 token 体系：读端点加 `auth_read`、写端点要求有效 token——当前模型保留该扩展能力。

---

## 四、对外调用面 A：CLI 客户端命令（`vcfs`）

> 每个命令给出：语法、输入、输出、处理逻辑。**标注 `[内]` 的步骤 = 内部 wire 调用（见 §六）。**
> 所有客户端命令强依赖 server 在线（server 挂 → vcfs 全不可用，**L5#47**）。

### 4.1 项目初始化

#### `vcfs init`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs init [--server <url>] [--token <token>]` |
| 输入 | `--server` 服务端地址；`--token` 客户端 token；缺省从环境/交互输入 |
| 输出 | `✓ VCFS initialized. server: <url>` |
| 处理 | ① 创建 `.vcfs/`（config.toml、logs/）；② 写 config.toml（server 地址、token、本地配置，权限 0600，D14）；③ `.vcfs/` 加入 .gitignore；④ `[内]` GET /health 验证连通；⑤ 初始化成功 |
| 失败 | server 不可达 → 报错退出 1，本地配置仍保留 |

#### `vcfs track`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs track "*.onnx" "*.csv" "*.bin" ...` / `vcfs track --discover <dir>` |
| 输入 | 一个或多个 glob pattern；`--discover <dir>` 扫描目录 |
| 输出 | `✓ Tracking: *.onnx *.csv *.bin`；`--discover` 另输出 `Discovered & tracked: new_data/sensor_082023.csv (200 MB)` |
| 处理 | ① patterns 追加 `.gitattributes`（`*.onnx filter=vcfs diff=vcfs merge=vcfs`）；② 写 `.git/config` 的 `[filter "vcfs"]`（required=true）；③ `--discover`：扫描目录下未追踪大文件，逐个走 clean 登记（见 4.2 clean）：本地 SHA-256 → `[内]` HEAD /objects（D9）→ `[内]` POST /objects/upload → `[内]` POST /index/register；④ 输出新增追踪清单 |

### 4.2 文件版本操作

#### `vcfs clean <path>`（git filter，被 git add 调起）
| 项 | 说明 |
|----|------|
| 输入 | stdin：工作目录大文件二进制流；argv：`%f` 文件名 |
| 输出 | stdout：**指针文件**（约 150B，格式见 §八）；退出码见 2.5 |
| 处理 | ① 确定前缀上下文（`git rev-parse --git-dir` 命中 `worktrees/` → `sandbox/<id>/`，否则裸路径，**D17**）；② 流式计算本地 SHA-256 → oid；③ `[内]` HEAD /objects/{oid} 已存在则跳过上传（D9）；不存在则 `[内]` POST /objects/{oid}/upload；④ `[内]` POST /index/register（登记 name_index 新版本 + file_index 指纹 + refcount+1）；⑤ stdout 写指针文件；⑥ 触发 dirty_shared 检测（若该文件为 link 还原且内容被改写，见 §六.5） |
| 失败 | upload 失败 → 非零退出，git add 中止（required=true 语义） |

#### `vcfs smudge <path>`（git filter，被 git checkout 调起）
| 项 | 说明 |
|----|------|
| 输入 | stdin：指针文件；argv：`%f` |
| 输出 | stdout：完整大文件二进制流；拒绝路径 = 非零退出 + stderr 提示（**D4**） |
| 处理 | ① 解析指针 → oid；② **COW 拆链**：若目标文件 `nlink > 1`（store 硬链接），先 `rename` 拆链再让 git 写全新 inode，记录 `store.link_split`，该文件 restore_mode 降级 copy（**D8**）；③ 检查工作目录文件 hash：已修改 → **拒绝覆盖**（警告 + 非零退出，严禁空输出 0 退出，D4）；未修改 → `[内]` GET /objects/{oid}；④ corrupt 命中 → server 返回 409 `VCFS_CORRUPT_OBJECT`（D6）→ 拒绝；⑤ stdout 输出完整内容；⑥ 写盘一律 temp + rename（D8） |
| 失败 | 任意失败非零退出；不写坏内容进工作目录（required=true） |

#### `vcfs status`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs status [<path>...]` |
| 输入 | 可选路径过滤；缺省当前前缀（主工作目录或所在沙箱）全部追踪文件 |
| 输出 | 分类清单：`clean:` / `modified:` / `newly tracked:`（见 5.9 输出示例） |
| 处理 | ① `[内]` GET /index/files?prefix= 拉取 file_index 指纹；② 逐文件本地 stat 采集 `(size, mtime, ctime, inode)`；③ **全匹配** → 未变，不读文件（快速路径）；④ **racy 窗口兜底**（D20）：`now−mtime` 或 `now−ctime` 落回一个粒度窗口内 → 即使指纹匹配也**强制哈希一次**；⑤ 任一失配 → 读文件算 SHA-256 **仲裁**：结果同 known_oid → `[内]` POST /index/fingerprint（仅刷新指纹）；结果异 → `[内]` POST /index/register（登记新版本）+ dirty_shared 检测；⑥ 输出分类结果 |
| 退出码 | 0 = 检测完成；非 0 = 检测失败（如 server 不可达）。**改动存在与否不反映在退出码** |

#### `vcfs log <file>`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs log <file>[@<v>]` |
| 输入 | 文件路径（当前前缀）；可选 `@vN` 定位某版本（缺省显示全链） |
| 输出 | 版本链：`v1/v2/v3` 各含 oid、size、commit_sha、时间、by、message、status(ok/destroyed)、自动指标 |
| 处理 | ① `[内]` GET /index/versions?target=<prefix>/<path>；② 版本链按（前缀,路径）独立，**不做跨沙箱全局聚合**（L5#38）；③ `[内]` GET /meta 补充每版本元数据；④ 输出 |

#### `vcfs diff <file>@v1 <file>@v2`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs diff <file>@v1 <file>@v2` |
| 输入 | 两个版本引用（同一前缀路径） |
| 输出 | **仅元数据对比**：oid、size、时间、自动指标、手动 KV；oid 不同即内容不同，**不对比文件内容**（GB 级逐字节代价过高） |
| 处理 | ① `[内]` GET /index/versions 取两版本记录；② `[内]` GET /meta 取两版本元数据；③ 输出差异（指标差值如 `accuracy: 0.945 → 0.951 (+0.006)`） |

#### `vcfs fetch <file>@vN [--sandbox <id>]`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs fetch <file>@vN [--sandbox <id>]` |
| 输入 | 版本引用；`--sandbox` 显式目标沙箱（缺省 = 版本所属沙箱，由 name_index 前缀 `sandbox/<id>/` 决定） |
| 输出 | `✓ data/dataset.csv → v1 (oid:old111) → <目标路径> 物化方式: copy`；worktree 缺失时附加 `⚠ worktree 不存在，已创建普通目录 ...` |
| 处理 | ① `[内]` GET /index/versions 解析 `@vN` → oid（版本 status=destroyed → 拒绝 `VCFS_VERSION_DESTROYED`，仅可追溯）；② 确定目标沙箱；③ 目标 worktree 存在 → 物化进工作目录；不存在 → 创建**同名普通目录**（只放文件，无 .git，不可作 git 工作区）；④ 按 restore 模式物化（默认 link；corrupt 拦截在 `[内]` GET /objects 409，D6；跨设备走 stream）；⑤ **不自动 commit** |

### 4.3 沙箱管理

#### `vcfs sandbox create`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs sandbox create [--id <id>] [--restore copy\|link] --inputs "name=path,..." [--message "..."] [--from <sandbox-id>]` |
| 输入 | `--id` 调用方下发 sandbox_id（省略自动生成，**D19 加随机后缀**）；`--restore` link（默认）/copy；`--inputs` 输入 `name=路径` 逗号分隔；`--message` 说明；`--from` 基于历史沙箱重建 |
| 输出 | `✓ Sandbox created: sandbox/<id>` + `✓ Path: .vcfs/sandboxes/<id>/` + 还原明细 + `Sandbox ready. VCFS has no further involvement until completion.` |
| 处理 | ① 确定 sandbox_id（D12 白名单 `[A-Za-z0-9._-]` ≤64 禁 `..`；D19 全局唯一，含已删除记录；冲突拒绝）；② 记录环境 git_commit=HEAD、git_branch；③ 客户端 `git worktree add .vcfs/sandboxes/<id> <commit>`（`--from` 用历史 commit）；④ 解析每个 input 路径 → oid：`--from` 取父沙箱 inputs/outputs 记录；否则查当前 file_index（未追踪 → 报错提示先 track）；⑤ `[内]` POST /materialize 逐输入还原（link/copy/stream；corrupt 拒绝；共享 oid 轻量校验 D7；link 成立条件 D16 不满足自动降级 copy 并记录实际模式）；⑥ `[内]` POST /sandboxes 登记 sandbox_index（含 inputs、restore_mode、creator=by，refcount+1，D15）；⑦ 返回沙箱路径 |
| 约束 | 沙箱内分支固定：**禁止** `git checkout/switch/rebase/cherry-pick/restore/checkout --/reset --hard/stash/add <大文件>/commit -a` 等触发 smudge 的 git 写操作（**D8**）；换版本必须新建沙箱 |

#### `vcfs sandbox complete`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs sandbox complete <sandbox-id> --outputs "name=path,..." [--message "..."]` |
| 输入 | sandbox-id；`--outputs` 声明的大文件输出 `name=路径`；可选 message |
| 输出 | `✓ Sandbox <id> completed.` + 每个输出 `path → oid (size) → VCFS` + `Git in sandbox: <final commit>` |
| 处理 | ① 逐输出本地 SHA-256 → oid；② `[内]` POST /objects/{oid}/upload（或同设备走 /materialize 让 server 取 worktree 路径）；③ 沙箱内 `git add` **仅大文件指针文件**（不触碰小文件/脚本/配置未提交改动）；④ `git commit --only <指针路径...>` 生成完成提交（**D18**，author 未配置用 server 默认身份，`by: username` 落 oplog）；⑤ `[内]` POST /sandboxes/{id}/complete：server 校验 output oid 均在 CAS → 更新 sandbox_index → **自动提取指标**（按 `[metadata.auto_extract] patterns` 命中输出，读取扁平 KV 存裸 key）→ 标记 completed → refcount+1；⑥ 输出 |
| 鉴权 | **无需鉴权**（普通操作） |
| 失败 | oid 不在 CAS → 400；沙箱已 completed → 409 `VCFS_ALREADY_COMPLETED` |

#### `vcfs sandbox list`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs sandbox list [--status <active\|completed\|purged>]` |
| 处理 | `[内]` GET /sandboxes；输出表格 `SANDBOX / STATUS / CREATED / INPUTS / OUTPUTS` |

#### `vcfs sandbox show <sandbox-id>`
| 项 | 说明 |
|----|------|
| 处理 | `[内]` GET /sandboxes/{id}；输出完整记录：status、Git、path、inputs、outputs、输出自动指标 |

#### `vcfs sandbox diff <id1> <id2>`
| 项 | 说明 |
|----|------|
| 处理 | `[内]` GET /sandboxes/{id1}、/sandboxes/{id2} + 各自版本元数据；Git 配置 diff 由客户端本地 `git diff` 两个 worktree（若均存在）；输出：Git commit 变化、配置 diff、输入 oid 对比、输出 oid + 指标对比；**不对比文件内容** |

#### `vcfs sandbox dashboard`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs sandbox dashboard [--metrics accuracy,loss]` |
| 处理 | `[内]` GET /sandboxes + `[内]` GET /meta/search 聚合；指标列来自输出自动提取元数据（`[metadata.dashboard] metrics` 可配置）；输出表格 |

#### `vcfs sandbox delete`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs sandbox delete <sandbox-id> [--purge]` |
| 输出（非 purge） | 确认提示 → `✓ Sandbox deleted. Record and versions retained.` |
| 输出（purge） | 列出将删大文件 + 下游依赖保护提示 → 确认后执行 |
| 处理（非 purge） | ① 预检列出影响面（dry-run 必需）；② 确认 y/N；③ 客户端删 worktree；④ `[内]` DELETE /sandboxes/{id}（删记录，refcount−1，D15；文件版本**保留**） |
| 处理（purge，管理员） | **三步顺序必须遵守（L5#41）**：① 删 worktree（解开对 store 对象硬链接）→ ② **再做活引用检查**（本沙箱已不占引用，避免"自己引用自己"误判）→ ③ 仍无活引用 → 删 store 对象（refcount==0）；`[内]` DELETE /sandboxes/{id}?purge=true；被其他沙箱/collection/主工作目录活引用的 oid **不删**（只警告）；历史 name_index 记录不保护但 dry-run 必须列出"删除后 `fetch@旧版本` 将失败" |
| 鉴权 | 非 purge：**无需鉴权**；purge：**管理员** |
| 语义 | **硬删**，无回收站；dry-run 清单 + oplog 是唯一"已删凭证" |

#### `vcfs sandbox meta set`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs sandbox meta set <sandbox-id> <key> <val> ...` |
| 处理 | `[内]` PUT /meta/sandbox/<id>；key 自动加 `manual.` 前缀 |

### 4.4 发布收集箱

| 命令 | 语法 | 处理逻辑 |
|------|------|----------|
| `vcfs collection create` | `create <name> [--purpose "..."]` | `[内]` POST /collections；同名自动递增 v1/v2/v3（不覆盖）；输出 `✓ <name>@vN created` |
| `vcfs collection search` | `search` | `[内]` GET /collections/search（server 按 module 聚合各沙箱输出 + 指标） |
| `vcfs collection add` | `add <name>[@<v>] --module <m> --from <sandbox> --file <path>` | `[内]` POST /collections/{name}@v/items：记录**当前 oid 点内快照**（module→oid），**不复制文件**；refcount+1（D15）；已冻结 → 409 |
| `vcfs collection list` | `list` | `[内]` GET /collections |
| `vcfs collection show` | `show <name>[@<v>]` | 缺省 = 最新版本；`[内]` GET /collections?name@v |
| `vcfs collection diff` | `diff <n1>[@<v1>] <n2>[@<v2>]` | 对比模块清单 + oid + 指标，不对比文件内容；`[内]` GET /collections（双版本） |
| `vcfs collection freeze` | `freeze <name>[@<v>]` | `[内]` POST /collections/{name}@v/freeze；冻结后不可 add/remove；冻结版本 deliverables 仍为**活引用**（purge 受保护） |
| `vcfs collection export` | `export <name>[@<v>] --to <dir> [--restore copy\|link]` | `[内]` 取清单 → 按需物化：同设备 `[内]` POST /materialize（server 端 link/copy）；跨设备客户端中转流式 |
| `vcfs collection delete` | `delete <name>[@<v>]` | `[内]` DELETE /collections/{name}@v：**管理员**；只删元数据清单 + refcount−1，不删文件本体 |
| `vcfs collection meta set` | `meta set <name>[@<v>] <key> <val>` | `[内]` PUT /meta/collection/<name>@v；key 加 `manual.` 前缀 |

### 4.5 清理

#### `vcfs report-refs`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs report-refs` |
| 处理 | 客户端采集 `git branch --contains <sha>` / `git tag` / HEAD commit 快照（`main:deadbeef` 等）→ `[内]` POST /refs/report 上报存为 prune refs 快照（**D2**）；`vcfs prune` 前置自动执行 |

#### `vcfs prune --dry-run`
| 项 | 说明 |
|----|------|
| 处理 | ① 前置 `vcfs report-refs`；② `[内]` POST /prune {mode:dry-run}；server 按保留策略**并集仲裁**（任一规则命中即保留，全不中才删；`retain_recent_per_file=0`/`retain_days=0` = 规则禁用）；③ 输出候选 oid 清单 + 保护来源统计；④ 只读不删 |

#### `vcfs prune --confirm`
| 项 | 说明 |
|----|------|
| 处理 | ① 再次 dry-run 出完整清单；② **危险组合检测**：所有规则禁用且无分支/commit/collection/tag 命中（则所有历史版本都会被硬删）→ **即使已传 --confirm 也强制二次确认**（L7 警示）；③ `[内]` POST /prune {mode:confirm}：**分批删除**，每批结果写 oplog（已删/失败分列）；④ 失败 oid 重试；最终仍失败 → 报错但**已删不回滚、失败保留**，`fsck --repair` 兜底对账；⑤ 硬删不可恢复 |
| 清理范围 | 只清历史版本（未被任何活引用覆盖的 oid：active 沙箱、保留在盘 completed 沙箱文件、主工作目录当前文件、collection/frozen 引用）；**不删 worktree**（由 sandbox delete 负责）；refcount>0 不删（D15） |

#### `vcfs prune --stats`
| 项 | 说明 |
|----|------|
| 处理 | `[内]` POST /prune {mode:stats} 或读配置；输出保留策略各规则命中统计、候选可回收容量 |

### 4.6 元数据

| 命令 | 语法 | 处理逻辑 |
|------|------|----------|
| `vcfs meta set` | `set <path>[@<v>] <key> <val> ...` | `[内]` PUT /meta/file/<前缀>/<path>@vN；**绑定指定版本，缺省当前**（L8#30）；key 自动加 `manual.` 前缀 |
| `vcfs meta get` | `get <path>[@<v>]` | `[内]` GET /meta/file/...；输出自动 + 手动 KV |
| `vcfs meta search` | `search --where "accuracy>0.95 AND manual.framework=pytorch"` | `[内]` GET /meta/search；**只搜文件版本级**；支持 `= != < > AND OR ()`；全量扫描过滤（L8#31） |
| `vcfs meta fields` | `fields` | `[内]` GET /meta/fields；列出可用/已用元数据字段 |

### 4.7 可维可测

#### `vcfs doctor [--check-backend]`
| 项 | 说明 |
|----|------|
| 处理 | 客户端本地检查（config 可解析、server 地址/token 存在、git filter 配置一致、active 沙箱 worktree 巡检并 `[内]` POST /sandboxes/report-worktrees 上报孤儿） + `[内]` GET /health 拿 server 侧汇总（indexes 四 bolt 可打开、后端可读写、引用完整性、未决操作、corrupt 对象、共享 oid 长期未校验 D7）；`--check-backend` 额外探测后端连通 |
| 输出 | `[ok / warn / fail] 检查项 说明`；退出码 0=全 ok，非 0=存在 fail |
| 只读 | 默认只读，不修复 |

#### `vcfs fsck [--repair] [--verify-content]`
| 项 | 说明 |
|----|------|
| 处理 | `[内]` POST /fsck：默认只读一致性检查 + **内容哈希抽样校验**（每 N 抽 1；共享 oid/corrupt 高风险全查；`--verify-content` 显式全量，D10）；哈希≠oid → 标 corrupt；`--repair`：孤儿 oid 一律清理（从 CAS 删除，不补记——store 与 index 事务关系）、备份涉及桶到 `.vcfs/backup/`、同步处理引用；修复过程全程写 oplog 可 `vcfs trace` |
| 鉴权 | 只读：**无需鉴权**；`--repair`：**管理员** |

#### `vcfs trace <op_id>` / `vcfs events`
| 项 | 说明 |
|----|------|
| 语法 | `vcfs trace <op_id>`；`vcfs events [--sandbox <id>] [--oid <oid>] [--op <type>] [--status <s>] [--since <ts>]` |
| 处理 | `[内]` GET /events；纯只读，不探测后端、不触发主流程副作用；输出阶段时间线（9.4 示例） |

#### `vcfs debug make-fixture` / `vcfs debug corrupt`（测试夹具）
| 项 | 说明 |
|----|------|
| 语法 | `vcfs debug make-fixture --sandbox 3 --objects 50`；`vcfs debug corrupt --oid <oid> --index-only` |
| 用途 | 临时目录生成沙箱/对象/索引；制造"索引有记录但 CAS 缺失"验证 doctor/fsck |

---

## 五、对外调用面 B/C：HTTP API（`vcfs-server`）

> 每个端点标注：**鉴权**、**调用方**（外部 = 外部系统可直接调用；内 = CLI 内部 wire；运维 = vcfs-server 本地命令对应或运维操作）。请求/响应/处理逻辑如下。

### 5.1 系统与鉴权

#### GET /health
- **鉴权**：免 token（探活）。**调用方**：外部（监控/LB）+ 内（`vcfs doctor`）。
- 请求：`GET /health[?check_backend=true]`（`check_backend` 默认 false，避免后端压力）。
- 响应 200：
```json
{ "status": "ok",
  "checks": { "indexes": {"status":"ok","detail":"4 bolt files readable"},
              "backend": {"status":"ok","detail":"NAS readable, 1234 objects"},
              "ref_integrity": {"status":"warn","detail":"3 destroyed versions (expected)"},
              "pending_ops": {"status":"ok","detail":"0 pending"},
              "corrupt_objects": {"status":"warn","detail":"1 corrupt oid"},
              "shared_oid_stale": {"status":"ok","detail":"no long-unchecked shared oids"} },
  "op_id": "..." }
```
- 处理：打开四个 bolt 索引、后端可读写探测（`check_backend`）、引用完整性、未决操作（oplog 超时进行中事件）、corrupt 对象清单、共享 oid 长期未校验（D7）。任一 `fail` → 整体 `fail`。

#### POST /auth/issue
- **鉴权**：管理员 token（或首启 bootstrap token，D14）。**调用方**：运维（管理员签发）/ 外部（自动开通用户）。
- 请求：
```json
{ "username": "alice", "role": "user" }
```
- 响应 200：`{ "token": "vcfs_...", "username": "alice", "role": "user", "expires_at": "...", "op_id": "..." }`
- 处理：校验签发者为 admin（或 bootstrap token）→ 生成/刷新 token（默认 30d，`auth.token_ttl`）→ 持久化。
- 错误：`VCFS_FORBIDDEN`（非 admin）、`VCFS_BAD_REQUEST`。

> 吊销/列举用 **`vcfs-server` 本地命令**（`auth revoke/list`，§四.8），不走 HTTP。revoke 即时生效（D14）。

### 5.2 沙箱

#### POST /sandboxes
- **鉴权**：无需鉴权。**调用方**：内（`sandbox create` 内部登记）+ 外部。
- 请求：
```json
{ "sandbox_id": "20260806-001", "git_commit": "abc123...", "git_branch": "main",
  "inputs": { "dataset": { "path": "data/dataset.csv", "oid": "sha256:abc123...", "size": 524288000, "restore_mode": "link" } },
  "message": "基线训练", "from_sandbox": null }
```
- 响应 201：`{ "sandbox_id": "...", "status": "active", "created_at": "...", "op_id": "..." }`
- 处理：① 校验 sandbox_id 唯一（含已删除记录，D19）与格式（D12 白名单 ≤64 禁 `..`）；② 校验路径与 key（D12）；③ 记录 creator（D1）；④ 写 sandbox_index；⑤ 对每个 input 的 oid **refcount+1**（D15，与索引写同事务）；⑥ 记 oplog。
- 错误：`VCFS_SANDBOX_EXISTS`、`VCFS_BAD_SANDBOX_ID`、`VCFS_PATH_OUT_OF_ROOT`。

#### POST /sandboxes/{id}/complete
- **鉴权**：无需鉴权。**调用方**：内（`sandbox complete`）+ 外部。
- 请求：`{ "outputs": { "model": {"path":"output/model.onnx","oid":"sha256:def456...","size":2254857984}, "metrics": {"path":"output/metrics.json","oid":"sha256:789abc...","size":1228} }, "final_commit": "def789abc..." }`
- 响应 200：`{ "sandbox_id":"...", "status":"completed", "completed_at":"...", "outputs_count":2, "auto_extracted_metadata":{"accuracy":"0.945","loss":"0.123"}, "op_id":"..." }`
- 处理：① 沙箱存在且 active；② 所有 output oid 已在 CAS；③ 更新 sandbox_index（outputs、completed_at）；④ 对命中 `[metadata.auto_extract] patterns` 的输出对象读扁平 KV → 存裸 key 元数据；⑤ 标记 completed；⑥ 每 oid refcount+1（D15）；⑦ 记 oplog。
- 错误：`VCFS_NOT_FOUND`、`VCFS_ALREADY_COMPLETED`、`VCFS_BAD_REQUEST`（oid 不在 CAS）。

#### GET /sandboxes
- **鉴权**：无需鉴权。**调用方**：内（list/dashboard）+ 外部。
- 请求：`?status=completed&limit=20&offset=0`。
- 响应 200：`{ "total":15, "items":[{"sandbox_id":"...","status":"...","created_at":"...","git_commit":"...","inputs_count":1,"outputs_count":2}], "op_id":"..." }`

#### GET /sandboxes/{id}
- **鉴权**：无需鉴权。**调用方**：内（show/diff）+ 外部。
- 响应 200：完整记录（sandbox_path、status、git_commit/branch、inputs、outputs、created_at/completed_at、message、parent_sandbox、creator）。
- 错误：`VCFS_NOT_FOUND`。

#### DELETE /sandboxes/{id}[?purge=true][&dry_run=true]
- **鉴权**：非 purge：无需鉴权；`purge=true`：**管理员**。**调用方**：内（sandbox delete）+ 外部。
- 响应 200（purge dry-run 示例）：
```json
{ "sandbox_id":"...", "worktree_deleted":true, "purge":true,
  "files_to_remove":[{"path":"output/model.onnx","oid":"sha256:def456...","size":2254857984}],
  "protected_refs":[{"sandbox_id":"20260807-001","oid":"sha256:def456...","reason":"shared input"}],
  "op_id":"..." }
```
- 处理：**purge 三步顺序（L5#41）**：①（CLI 侧）删 worktree → ② 活引用检查（refcount 仲裁，D15）→ ③ 仍无活引用（refcount==0）才删 store 对象；历史 name_index 不保护但 dry-run 必须警告。非 purge：删记录、refcount−1、**文件版本保留**。
- 错误：`VCFS_NOT_FOUND`、`VCFS_ADMIN_REQUIRED`（purge）、`VCFS_REFERENCED`。

### 5.3 对象与物化

#### HEAD /objects/{oid}
- **鉴权**：无需鉴权。**调用方**：内（clean 幂等检查 D9 / 其它存在性检查）。
- 响应：200（存在）/ 404 `VCFS_NOT_FOUND`。
- 处理：object_index 查 oid；仅判存在，不读内容。

#### POST /objects/{oid}/upload?size=<n>
- **鉴权**：无需鉴权。**调用方**：内（clean / track / complete / status）+ 外部。
- 请求：`application/octet-stream` 流式 body；`oid` 路径参数带 `sha256:` 前缀（URL 编码）；`size` 必填。
- 响应 200（已存在，幂等）：`{ "oid":"...", "size":..., "existed":true, "op_id":"..." }`
- 响应 201（新写）：`{ "oid":"...", "size":..., "existed":false, "op_id":"..." }`
- 处理：① `[limits]` 检查（max_object_size 默认 100GB / max_repo_size / max_user_quota，D13）超限 → `VCFS_QUOTA_EXCEEDED`；② **边接收边算 SHA-256**，落盘时与 oid 比对，不符 → 丢弃 + `VCFS_OID_MISMATCH`（几乎零额外 IO，D13）；③ 幂等：oid 已存在直接返回（对应 D9）；④ 写所选后端（NAS/Remote）；⑤ 记 oplog `store.put`。
- 错误：`VCFS_OID_MISMATCH`、`VCFS_QUOTA_EXCEEDED`、`VCFS_BACKEND_UNAVAILABLE`。
- **上传本身不改变 refcount**——由登记动作（register / complete / add / track）在同一事务内 `+1`（D15）。

#### GET /objects/{oid}
- **鉴权**：无需鉴权。**调用方**：内（smudge / fetch / copy 还原 / export / 跨设备 stream）+ 外部。
- 响应 200：`application/octet-stream` 流；头 `Content-Length`、`X-VCFS-OID`、`X-VCFS-Op-Id`。
- 处理：① **统一 corrupt 检查（D6）**：object_index.corrupt=true → 409 `VCFS_CORRUPT_OBJECT`（**覆盖 smudge / copy 还原 / fetch / export 全部还原路径**，一个入口全覆盖）；② 从后端流式读，不整文件缓冲。
- 错误：`VCFS_CORRUPT_OBJECT`、`VCFS_NOT_FOUND`。
- 关联流程：内容被原地改写后，旧 oid 内容会 `rename` 重新归档为新 oid（D5），新 oid 正常可读，旧 oid 返回 409。

#### POST /materialize
- **鉴权**：无需鉴权。**调用方**：**内为主**（sandbox create / fetch / collection export）+ 外部可选。
- 请求：
```json
{ "sandbox_id":"20260806-001",
  "files":[ {"path":"data/dataset.csv","oid":"sha256:abc123...","size":524288000,"mode":"link"},
            {"path":"output/model.onnx","oid":"sha256:def456...","size":2254857984,"mode":"link"} ] }
```
- 响应 200（同设备，server 端完成）：
```json
{ "restored":[ {"path":"...","oid":"...","mode_used":"link","server_side":true,"size":...},
               {"path":"...","oid":"...","mode_used":"copy","server_side":true,"size":...} ],
  "stream_files":[ {"path":"...","oid":"sha256:xyz...","size":..., "stream_url":"/objects/sha256%3Axyz..."} ],
  "op_id":"..." }
```
- 处理：① 逐文件查 corrupt → 命中 409（D6）；② **link 成立条件（D16）**：NASBackend + worktree 与 CAS 同文件系统（server stat 两侧 dev 号比对）；不成立 → 自动降级 copy，`mode_used` 记**实际生效**模式；RemoteBackend + link → 告警并降级；③ **共享 oid 轻量校验（D7）**：refcount≥2 → 比对文件 ctime 与 object_index 最近校验时间，不一致强制哈希；④ 同设备 → server 端 link/copy 落地；⑤ 跨设备 → 返回 `stream_files`，客户端随后 `GET /objects/{oid}` 中转流式写入；⑥ 记录实际 restore_mode 回填沙箱记录。
- 错误：`VCFS_CORRUPT_OBJECT`、`VCFS_NOT_FOUND`、`VCFS_BAD_REQUEST`、`VCFS_PATH_OUT_OF_ROOT`。

### 5.4 元数据

target_type：`file` / `sandbox` / `collection`；target_id：
- file：`<前缀>/<path>@vN`（绑定具体版本，缺省当前版本）
- sandbox：`<sandbox_id>`
- collection：`<name>@v<N>`

| 端点 | 鉴权 | 说明 |
|------|------|------|
| `GET /meta/{target_type}/{target_id}` | 无需鉴权 | 读全部 KV |
| `PUT /meta/{target_type}/{target_id}/{key}` | 无需鉴权 | body `{"value":"..."}`；**手动 key 自动加 `manual.` 前缀**（自动提取的裸 key 用户不可覆盖）；key 校验防 `../`（D12） |
| `DELETE /meta/{target_type}/{target_id}/{key}` | 无需鉴权 | 只能删 `manual.` 前缀项；删自动 key → `VCFS_FORBIDDEN` |
| `GET /meta/search?where=<expr>&limit=&offset=` | 无需鉴权 | **只搜文件版本级**；where 支持 `= != < > AND OR ()`；全量扫描过滤（L8#31）；响应 `{total, results:[{target_id, oid, metadata}]}` |
| `GET /meta/fields` | 无需鉴权 | 列出可用/已用元数据字段 |

### 5.5 收集箱

| 端点 | 鉴权 | 请求 | 响应 | 处理 |
|------|------|------|------|------|
| `POST /collections` | 无需鉴权 | `{"name":"v1.0.0","purpose":"客户交付版本"}` | 201 `{"name","version":2,"purpose","frozen":false,"created_at"}` | 同名自动递增版本（不覆盖）；记录 creator |
| `POST /collections/{name}@v/items` | 无需鉴权 | `{"module":"model","source_sandbox":"20260806-003","file_path":"output/model.onnx","oid":"sha256:def456..."}` | 200 `{"module","oid","size"}` | 记**点内 oid 快照**，不复制文件；oid 必须在 CAS；refcount+1（D15）；已冻结 → 409 `VCFS_COLLECTION_FROZEN` |
| `GET /collections` | 无需鉴权 | `?name= / ?name@v= / ?diff=n1@v1..n2@v2` | 列表/详情/对比 | 对比模块清单 + oid + 指标，不对比文件内容 |
| `POST /collections/{name}@v/freeze` | 无需鉴权 | — | 200 `{"frozen":true}` | 冻结后禁 add/remove；冻结版本 deliverables 仍为**活引用**（prune 受保护） |
| `POST /collections/{name}@v/export` | 无需鉴权 | `{"to_dir":"/release/v1.0.0/","restore_mode":"link"}` | 200（同设备）`{"exported":3,"total_size":...,"server_side":true}`；跨设备返回文件清单 + stream_url | 按需物化；同设备 server 端 link/copy；跨设备客户端中转流式；corrupt 拦截（D6） |
| `DELETE /collections/{name}@v` | **管理员** | — | 200 `{"deleted":true}` | 只删元数据清单 + refcount−1，不删文件本体 |

### 5.6 清理

#### POST /prune
- **鉴权**：**管理员**。**调用方**：内（prune）+ 运维。
- 请求：`{"mode":"dry-run"|"confirm"|"stats", "retention": {...}, "force_danger": false}`
  - `retention` 缺省用 config.toml：`keep_branches` / `keep_commits` / `keep_collections` / `keep_tagged` / `retain_recent_per_file` / `retain_days`。
- 响应 200（dry-run）：
```json
{ "mode":"dry-run", "candidates_count":42, "candidates_total_size":10737418240,
  "protected_by":{"collection":15,"active_sandbox":8,"branch":3}, "danger_zone":false, "op_id":"..." }
```
- 响应 200（confirm）：`{ "mode":"confirm", "deleted_count":40, "failed_count":2, "deleted_total_size":..., "failed_items":[{"oid":"...","error":"VCFS_BACKEND_UNAVAILABLE"}], "op_id":"..." }`
- 处理：① 基于最近一次 `POST /refs/report` 快照（D2）；② **并集仲裁**：任一规则命中即保留，全不中才删；0 值 = 规则禁用（L7）；③ refcount>0 不删（D15）；④ **危险组合**：全规则禁用且无分支/commit/collection/tag 命中 → 即使 confirm 也拒绝，需 `force_danger:true` 二次确认；⑤ confirm：分批删除，每批结果写 oplog；失败重试；最终失败 → 已删不回滚、失败保留，`fsck --repair` 兜底；⑥ 只清历史版本，不删 worktree。
- 错误：`VCFS_ADMIN_REQUIRED`、`VCFS_BAD_REQUEST`（危险组合未 force）。

### 5.7 补充/内部端点（推导）

> 设计端点清单未逐项列举，以下依据架构职责划分（server 拥有全部索引/oplog；客户端只做采集与文件访问）推出，属 CLI↔server **wire 协议**的一部分。**调用方：内部为主。**

| 端点 | 鉴权 | 请求 | 响应 | 用途 |
|------|------|------|------|------|
| `POST /refs/report` | 无需鉴权 | `{"branches":[{"name","commit_sha"}],"tags":[...],"head_commits":[...],"reported_at":...}` | 200 `{"accepted":true}` | `vcfs report-refs` → prune refs 快照（**D2**） |
| `GET /index/files?prefix=<前缀>` | 无需鉴权 | — | `{"items":[{"path","expected_oid","expected_size","fingerprint":{"size","mtime","ctime","inode"}}]}` | `vcfs status` 拉指纹 |
| `POST /index/fingerprint` | 无需鉴权 | `{"prefix","path","oid","size","fingerprint":{...}}` | 200 | 内容未变但 stat 变化 → 仅刷新指纹 |
| `POST /index/register` | 无需鉴权 | `{"prefix","path","oid","size","commit_sha","by","message","fingerprint":{...}}` | 200 `{"version":N}` | 内容变化 → name_index 新版本 + file_index 更新 + refcount+1（track/clean/status/dirty 采纳共用） |
| `GET /index/versions?target=<前缀>/<path>` | 无需鉴权 | — | `{"versions":[{"v","oid","size","commit_sha","timestamp","by","message","status"}]}` | `vcfs log / diff / fetch` 取版本链 |
| `POST /sandboxes/report-worktrees` | 无需鉴权 | `{"sandbox_id","worktree_exists","worktree_path"}` | 200 | `vcfs doctor` 客户端巡检上报孤儿 worktree |
| `GET /collections/search` | 无需鉴权 | — | 按 module 聚合的可选交付件 + 指标 | `vcfs collection search` |
| `GET /sandboxes/dashboard` | 无需鉴权 | `?metrics=accuracy,loss` | 最近沙箱看板行 | `vcfs sandbox dashboard` |
| `GET /events` | 无需鉴权 | `?op_id=&sandbox_id=&oid=&op_type=&status=&since=&limit=` | `{"total":n,"events":[{op_id,op_type,target,result,phases,start_at,end_at}]}` | `vcfs events / trace`（查 oplog，纯只读） |
| `POST /fsck` | 只读：无需鉴权；`repair`：**管理员** | `{"repair":false,"verify_content":false}` | `{"checked":{...},"issues_found":{...},"repaired":{...},"backup_path":...}` | `vcfs fsck`；默认抽样、`--verify-content` 全量（D10）；repair 前自动备份 |

### 5.8 对外调用面 B：`vcfs-server` 运维命令（本地执行，不走 HTTP）

| 命令 | 语法 | 说明 |
|------|------|------|
| 初始化 | `vcfs-server init --data <dir> --backend nas\|remote` | 初始化 server 数据目录（index.bolt/sandbox_index.bolt/collection_index.bolt/oplog.bolt、config.toml、cas/）；**存储后端初始化时二选一，不可切换**（L2#7） |
| 启动 | `vcfs-server serve --addr :8080 [--tls-cert <cert> --tls-key <key>]` | 启动 HTTP 服务（**唯一写者**，常驻）；首启输出一次性 **bootstrap token**（stdout + bootstrap.token 0600，D14） |
| 签发 | `vcfs-server auth issue <username>` | 签发**管理员 token**；首启需 bootstrap token，之后需已有管理员；token 持久化到服务端 |
| 吊销 | `vcfs-server auth revoke <username>` | 吊销 token，即时生效 |
| 列举 | `vcfs-server auth list` | 列出所有用户及角色 |

---

## 六、对内调用面 D：CLI ↔ server wire 协议

### 6.1 命令 → HTTP 调用序列总表

| CLI 命令 / 阶段 | 内部 HTTP 调用序列 |
|----------------|--------------------|
| `vcfs init` | GET /health |
| `vcfs track <file>`（clean 登记） | HEAD /objects/{oid} → POST /objects/{oid}/upload → POST /index/register |
| `vcfs status` | GET /index/files?prefix= → （逐失配文件）POST /index/fingerprint 或 POST /index/register |
| `vcfs log / diff / fetch` | GET /index/versions → GET /meta；fetch 另 GET /objects/{oid}（或 /materialize） |
| `clean`（git filter） | HEAD /objects/{oid} → POST /objects/{oid}/upload → POST /index/register |
| `smudge`（git filter） | GET /objects/{oid}（409 corrupt 拦截） |
| `sandbox create` | POST /materialize ×n → POST /sandboxes |
| `sandbox complete` | POST /objects/{oid}/upload ×n（或 /materialize）→ POST /sandboxes/{id}/complete |
| `sandbox list / show / diff / dashboard` | GET /sandboxes、GET /sandboxes/{id}、GET /sandboxes/dashboard、GET /meta/search |
| `sandbox delete [--purge]` | DELETE /sandboxes/{id}[?purge=true] |
| `collection create/add/show/diff/freeze/export/delete` | POST /collections、POST /collections/{n}@v/items、GET /collections、POST freeze/export、DELETE |
| `vcfs report-refs` | POST /refs/report |
| `prune` | POST /refs/report → POST /prune {mode} |
| `meta set/get/search/fields` | PUT /meta、GET /meta、GET /meta/search、GET /meta/fields |
| `doctor` | GET /health + POST /sandboxes/report-worktrees |
| `fsck` | POST /fsck |
| `events / trace` | GET /events |

### 6.2 关键流程时序

**sandbox create**（客户端 ↔ server）：
```
CLI                              server
 │ ① 定 sandbox_id（或自动生成+随机后缀 D19）
 │ ② 记录 git_commit / git_branch
 │ ③ git worktree add <id> <commit>
 │ ④ 解析 inputs 路径 → oid
 │ ⑤ POST /materialize {files:[{path,oid,mode}]}
 │      ─────────────────────────────► 查 corrupt(D6) / link 降级(D16) /
 │                                       共享 oid 轻量校验(D7)
 │       ◄─── 同设备: link/copy 完成; 跨设备: 返回 stream_files
 │ ⑥ GET /objects/{oid} ×N（跨设备流式写入）──► 流式下行
 │ ⑦ POST /sandboxes {…记录…}
 │      ─────────────────────────────► 校验 id 唯一(D19)、格式(D12)、
 │                                       refcount+1(D15)、记 creator(D1)
 │       ◄─── 201 {status:active}
 │ ⑧ 输出沙箱路径
```

**sandbox complete**：
```
CLI                              server
 │ ① 逐输出本地 SHA-256 → oid
 │ ② POST /objects/{oid}/upload ×N ──► 边收边算哈希比对(D13)、限额(D13)、写后端
 │ ③ git add 仅大文件指针
 │ ④ git commit --only <指针…> (D18)
 │ ⑤ POST /sandboxes/{id}/complete {outputs, final_commit}
 │      ─────────────────────────────► 校验 oid 在 CAS、更新记录、
 │                                       自动提取指标、标记 completed、
 │                                       refcount+1(D15)
 │       ◄─── 200 {status:completed, auto_extracted_metadata}
 │ ⑥ 输出
```

**prune**：
```
CLI                              server
 │ ① 前置 report-refs ── POST /refs/report ──► 存 prune refs 快照(D2)
 │ ② POST /prune {mode:dry-run} ─────────────► 并集仲裁、refcount 判定
 │ ③ 输出候选清单
 │ ④ [danger 组合 → 强制二次确认]
 │ ⑤ POST /prune {mode:confirm} ─────────────► 分批删、写 oplog、重试
 │ ⑥ 失败 → fsck --repair 兜底
```

### 6.3 dirty_shared / corrupt 跨端协作（5.1 + D5/D6/D7/D20）

触发：`status` / `complete` / `clean` 检测到指纹失配 → 哈希仲裁 → 内容被改写且原为共享（refcount≥2）：

| 步骤 | 执行方 | 动作 |
|------|--------|------|
| 1 检测 | 客户端 | 指纹失配 → 读文件算 SHA-256 仲裁（racy 窗口含 ctime，D20） |
| 2 上报 | 客户端 | `POST /index/register`（新 oid）触发 server dirty 判定 |
| 3 归档（D5） | server | 同文件系统 `rename(cas/<旧oid>, cas/<新oid>)` 重新归档（原子零拷贝）；新 oid 已存在则只删污染文件；RemoteBackend 用 copy-object+删旧 |
| 4 索引 | server | object_index：新 oid → 新 location；旧 oid 保留 location 并标 `corrupt=true`；name_index：写入沙箱登记新版本，原版本标 `destroyed`；写事件 `store.dirty_shared`（列出 affected_refs + 警告文案） |
| 5 波及面 | server | 列出仍引用旧 oid 的对象（其他沙箱/主工作目录），提示同步受影响 |
| 6 受害方采纳 | 客户端+server | 受害沙箱下次被触碰（非自身修改）→ 自动登记为新版本（沿用当前内容哈希）+ 提示"内容已被共享副本覆盖"，不阻塞不人工 |
| 拦截 | server | `GET /objects/{oid}` 统一查 corrupt → 409 `VCFS_CORRUPT_OBJECT`（D6），覆盖 smudge/copy/fetch/export 全部还原路径 |
| 校验 | server+客户端 | refcount≥2 的共享 oid：link 还原先比 ctime 与最近校验时间，不一致强制哈希（D7） |

> 受害方长期不被触碰时，其 name_index 仍指向旧 oid、显示旧版本号，而物理内容已被改写——这是**正常状态**（link 模式下用户接受"共享副本可能被改写"），被访问时自动采纳即可，无需后台遍历修正。doctor 中 `destroyed` 版本豁免引用完整性检查、`corrupt` 对象单独列项。

### 6.4 崩溃一致性（server 内串行）

写顺序 **① 后端 → ② 索引（单事务）→ ③ oplog**（9.6）：

| 崩溃点 | 状态 | 恢复 |
|--------|------|------|
| ① 与 ② 之间 | CAS 有文件、索引无记录（孤儿 oid） | doctor 上报 → `fsck --repair` **一律清理**（不补记） |
| ② 与 ③ 之间 | 索引已更新、缺汇总事件 | 由阶段事件重建"操作实际已完成"，重复 ② 幂等无副作用 |
| ② 进行中 | 索引单事务提交，无半写 | 重试即可 |

所有索引写入幂等；后端重试事件带 `retry_count`；doctor 列出超阈值未决操作。

---

## 七、对内调用面 E：Git filter 规格

### 7.1 配置

```ini
# .gitattributes
*.onnx     filter=vcfs diff=vcfs merge=vcfs
*.csv      filter=vcfs diff=vcfs merge=vcfs
*.parquet  filter=vcfs diff=vcfs merge=vcfs
*.bin      filter=vcfs diff=vcfs merge=vcfs

# .git/config
[filter "vcfs"]
    clean  = vcfs clean %f
    smudge = vcfs smudge %f
    required = true
```

### 7.2 clean（git add 大文件时）

输入 stdin 大文件 → 输出 stdout 指针文件。内部：本地 SHA-256 → `HEAD /objects/{oid}`（D9，幂等跳过）→ `POST /objects/{oid}/upload` → `POST /index/register`（新版本 + 指纹 + refcount+1）→ 写指针。前缀上下文由 `git rev-parse --git-dir` 判定（D17）。

### 7.3 smudge（git checkout 大文件时）

输入 stdin 指针文件 → 输出 stdout 完整文件。内部：
1. 解析指针 → oid；
2. **COW 拆链**（D8）：目标 `nlink>1` → `rename` 拆链，写全新 inode，杜绝 O_TRUNC 中途崩溃污染共享对象；记录 `store.link_split`，restore_mode 降级 copy；
3. 工作目录文件已修改 → **拒绝覆盖**（非零退出 + stderr，**严禁空输出+退出码 0**，D4）；
4. `GET /objects/{oid}`（corrupt → 409 拒绝，D6）；
5. stdout 完整内容；一切写盘 temp + rename。

### 7.4 沙箱内 git 禁令（D8）

沙箱内分支固定，禁止触发 smudge 的 git 写操作：`checkout / switch / rebase / cherry-pick / restore / checkout -- / reset --hard / stash / add <大文件路径> / commit -a / add -A`（涉及大文件路径时）。换版本必须新建沙箱。

---

## 八、数据格式

### 8.1 指针文件（Git 中存储，约 150B）

```
version https://vcfs.github.com/spec/v1
oid sha256:abc123def456...
size 2147483648
```

### 8.2 修改检测指纹

`(size, mtime, ctime, inode, known_oid)`。Linux 上内容写入必然更新 ctime 且 ctime 无法被用户伪造（utimensat 只能设 atime/mtime）→ 不依赖 mtime 不漏检。racy 窗口（mtime 与 ctime，粒度按后端配置，NAS 更大）内指纹匹配也**强制哈希一次**兜底（D20）。

### 8.3 元数据 key 命名

- 自动提取（complete 时，`[metadata.auto_extract] patterns` 命中）：**裸 key**（`accuracy`、`loss`）；
- 手动 `meta set`：系统自动加 **`manual.` 前缀**（`manual.framework`）——自动的 `accuracy` 与手动的 `manual.accuracy` 天然不同 key。

### 8.4 时间戳 / 命名

- 时间统一 ISO 8601（UTC）；sandbox_id 自动生成格式 `YYYYMMDD-NNN` + 随机后缀（D19）；collection 版本 v1/v2/v3 递增。

---

## 九、设计约束与边界提醒

1. **外部系统的边界**：VCFS 不启动任务、不调度流水线、不编排工作流——只负责"创建沙箱 → 返回路径"和"任务完成被调回 → 捕获产物"。任务运行期 IO 不经 server（直接 NAS）。
2. **CLI 强依赖 server 在线**（L5#47）；`required=true` 下 clean/smudge 任何失败即中断 git 操作。
3. **删除/清理不可恢复**：全部硬删；dry-run 清单 + oplog 是唯一"已删凭证"。
4. **link 模式代价**：link 只在文件未被改写时成立单副本；一旦被原地改写波及所有共享该 oid 的对象。link 只适合"只读复用"，`--restore copy` 适合"任务会改写"场景。
5. **一 server 一 repo**（D3）：一个 server 实例服务一个仓库，禁止多仓库共用；多团队用多 server 实例。
6. 指针文件 spec URL 为占位符，正式发布前需替换（待定）。
7. **鉴权模型（v5.4 修订）**：仅管理员操作（purge / prune / collection delete / fsck --repair / auth issue）需要管理员 token，其余全部匿名可用。此修订取消 D1 资源 owner 强制授权（`creator` 保留为审计字段）与 D11 `auth_read` 收紧；普通操作的 oplog `by` 为缺省值。若未来开放公网，可复启 token 体系（读端点加 `auth_read`、写端点要求 token）。
