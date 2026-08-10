# VCFS 部署与运维指南

> 面向部署者与运维人员的操作手册：覆盖部署规划、server/客户端部署、鉴权与安全基线、日常运维、备份恢复、容量配额、故障排查与监控建议。
>
> 权威依据：
> - `vcfs-design.md` **v5.4**（系统架构、共识决策 D1–D20、鉴权模型 E1–E4、可维可测设计）
> - `vcfs-api-cli-reference.md` **v2.1**（CLI + HTTP 调用接口规范）
>
> 目标平台：**Linux**。Windows 仅作开发调试环境，**不承诺产品支持**。

---

## 目录

- [一、部署规划](#一部署规划)
- [二、Server 部署](#二server-部署)
- [三、客户端部署](#三客户端部署)
- [四、鉴权与安全](#四鉴权与安全)
- [五、日常运维](#五日常运维)
- [六、备份、恢复与灾难恢复](#六备份恢复与灾难恢复)
- [七、容量、配额与性能](#七容量配额与性能)
- [八、故障排查 Playbooks](#八故障排查-playbooks)
- [九、监控与告警建议](#九监控与告警建议)
- [十、升级与变更管理](#十升级与变更管理)
- [附录：关键命令速查](#附录关键命令速查)

---

## 一、部署规划

### 1.1 平台要求

| 项 | 要求 |
|----|------|
| 目标平台 | **Linux**（产品支持）；Windows 仅开发调试，不承诺支持 |
| 依赖 | git（客户端必装，worktree/filter 依赖）；server 无需 git |
| 存储 | NAS 共享盘 或 远端对象存储（S3/MinIO/HTTP），**初始化时二选一，不可切换** |

### 1.2 部署形态选择

VCFS 是 **LFS 式 client/server 唯一架构**：`vcfs-server` 为唯一写者（拥有全部索引/store/oplog/功能逻辑），`vcfs` CLI 为瘦客户端。server 与 CLI 的差异只在**是否同机**：

| 形态 | 拓扑 | 适用 |
|------|------|------|
| **单机模式** | server 与 CLI 同机，本机 HTTP（`http://127.0.0.1:<port>`） | 单人 / 开发调试 |
| **分布式模式** | server 独立部署，客户端经 LAN 调用 | 团队协作 |

两者核心库一致，功能无差异。规划要点：

- **一 server 一 repo**（D3）：一个 server 实例只服务一个仓库；多仓库/多团队必须**多 server 实例**。
- 客户端**强依赖 server 在线**：server 挂 → `vcfs` 全不可用。规划时应把 server 放在高可用环境（见 9.2）。
- 网络模型：客户端只通过 **HTTP** 与 server 通信；任务运行期大文件 IO 走 **NAS 直连**，不经 server（性能关键路径不依赖 server）。

### 1.3 存储后端选型

`vcfs-server init --backend nas|remote` 初始化时二选一，**不支持双写/切换**（L2#7）。

| 后端 | 数据落地 | 特点 | 适用 |
|------|---------|------|------|
| **NASBackend** | 大文件历史版本放 NAS 共享盘 | LAN 文件复制，无网络重试；**link 还原（硬链接零拷贝）仅在此后端成立** | 任务机已挂载 NAS 的团队；要求还原性能与省磁盘 |
| **RemoteBackend** | S3 / MinIO / HTTP 对象存储 | 走网络，需超时/重试/幂等；link 无意义（自动告警降级 copy） | 无共享 NAS、或需要对象存储的远程/异地场景 |

> 规划建议：**团队协作首选 NAS**——link 还原单物理副本零拷贝、任务运行期直连 NAS，与架构设计（性能预算）匹配。RemoteBackend 适合没有共享存储的分布式团队，但每次还原都要走网络。

### 1.4 端口与网络

- server 默认 `--addr :8080`，对外暴露 HTTP；建议内网受控，必要时加 TLS（见 4.3）。
- 客户端→server：HTTP 调用（含大文件上传/下载流）。
- 客户端→NAS：LAN 文件 IO（任务运行期与还原的 link/copy 若同机走 server 端物化）。
- `GET /health` 免 token，可交由 LB / 监控探活。

---

## 二、Server 部署

### 2.1 初始化数据目录

```bash
$ vcfs-server init --data /var/lib/vcfs --backend nas
```

- 创建 server 数据目录，写入 config.toml（后端选型、鉴权、server 配置）与空的 BoltDB 索引。
- `--backend nas|remote` **初始化时二选一，不可切换**。

**server 数据目录结构：**

```
/var/lib/vcfs/                  ← --data 指定
├── config.toml                 # 后端选型、鉴权、server 配置（含 [retention]/[limits]/[metadata]）
├── index.bolt                  # object_index / file_index / name_index / metadata
├── sandbox_index.bolt
├── collection_index.bolt
├── oplog.bolt                  # 事件日志
├── cas/                        # CAS store 对象（NAS 模式下在此目录）
└── backup/                     # fsck --repair 前的备份
```

### 2.2 启动服务

```bash
$ vcfs-server serve --addr :8080
```

- **唯一写者，常驻**；启动后对外提供 HTTP API。
- **首启输出一次性 bootstrap token**（stdout + 写 `bootstrap.token`，权限 0600）。首个管理员用它签发正式管理员 token 后作废（D14）。

```bash
$ vcfs-server serve --addr :8080
  VCFS server listening on :8080
  ╔══════════════════════════════════════════════════════════╗
  ║  Bootstrap token (one-time, use with 'vcfs-server auth   ║
  ║  issue <username>'): vcfs_...                            ║
  ║  Saved to /var/lib/vcfs/bootstrap.token (0600)           ║
  ╚══════════════════════════════════════════════════════════╝
```

> 运维要点：`bootstrap.token` 用后即废；首启之后如再需要签发 token，用已有管理员 token 走 `vcfs-server auth issue`。

### 2.3 TLS 配置（可选）

```bash
$ vcfs-server serve --addr :8443 --tls-cert /etc/vcfs/tls.crt --tls-key /etc/vcfs/tls.key
```

- LAN 内使用，**建议内网受控或 TLS**（v5.4 鉴权模型下普通操作匿名，公开网络暴露风险更高，务必 TLS + 收紧）。
- 若未来开放公网，需复启 token 体系（读端点加 `auth_read`、写端点要求 token）——当前模型保留该能力。

---

## 三、客户端部署

### 3.1 安装

安装 `vcfs` CLI（部署产物），确认版本：

```bash
$ vcfs --version
```

依赖：`git`（worktree、filter、commit 能力）。客户端本身不直接读写 server 索引，全部经 HTTP。

### 3.2 初始化客户端

```bash
$ vcfs init --server http://<server-addr>:8080 [--token <token>]
```

- 创建 `.vcfs/`（config.toml、logs/），写入 server 地址与 token，权限 0600（D14）。
- `.vcfs/` 自动加入 `.gitignore`。
- 内部 `GET /health` 验证连通；server 不可达 → 报错退出 1，**本地配置仍保留**（可稍后修复）。
- 普通操作**不需要 token**；token 仅管理员操作时需要（见 4.1）。

### 3.3 声明大文件追踪规则

```bash
$ vcfs track "*.onnx" "*.csv" "*.bin" "*.parquet"
$ vcfs track --discover ./new_data/
```

- 写入 `.gitattributes`（`*.onnx filter=vcfs diff=vcfs merge=vcfs`）与 `.git/config` 的 `[filter "vcfs"]`（`required=true`）。
- 这些配置随 Git 分发，新成员 clone 后自动生效。

**客户端目录结构：**

```
/project/repo/
  .git/
  .vcfs/
    config.toml            # server 地址、token、本地配置（0600）
    logs/
      vcfs.log             # 客户端本地结构化日志（JSON Lines）
    sandboxes/
      <sandbox-id>/        # git worktree（git worktree add 创建）
```

---

## 四、鉴权与安全

### 4.1 鉴权模型（v5.4）

**仅管理员操作需要鉴权，其余匿名可用**：

| 操作 | 鉴权 |
|------|------|
| `sandbox delete --purge` / `prune` / `collection delete` / `fsck --repair` / `auth issue` | **管理员 token** |
| 其余全部（创建/完成沙箱、上传下载、物化、元数据、收集箱日常、查询、只读诊断、非 purge 删除、`GET /health`） | **否（匿名）** |

运维视角含义：内网受控下匿名可接受；但**匿名不等于无审计**——oplog 会记录普通操作（`by` 为缺省值如 `anonymous`），管理员操作记 `by: <username>`。

### 4.2 token 生命周期管理

```bash
# 签发管理员 token（首启用 bootstrap token，之后用已有管理员）
$ vcfs-server auth issue alice
  { "token": "vcfs_...", "username": "alice", "role": "admin", "expires_at": "...", "op_id": "..." }

# 吊销（即时生效，server 每次请求校验）
$ vcfs-server auth revoke alice

# 列举所有用户及角色
$ vcfs-server auth list
```

| 属性 | 说明 |
|------|------|
| 有效期 | 默认 **30 天**（`auth.token_ttl` 可调），过期需重签 |
| 吊销 | `auth revoke <username>` **即时生效** |
| 存储 | token 持久化到服务端；客户端 `.vcfs/config.toml` 权限 0600 |

> 运维建议：建立 token 轮换制度（30 天到期前重签）；人员离岗立即 `revoke`；`auth list` 定期核对在用账号。

### 4.3 安全基线清单

- [ ] `.vcfs/config.toml` 权限 **0600**；`.vcfs/` 已加入 `.gitignore`（防止 token 入库）
- [ ] `bootstrap.token`（0600）首启用后即废，不留在盘上长期有效
- [ ] server 仅在**内网受控**网段监听；如需暴露外网，配置 **TLS** 并考虑复启 token 收紧
- [ ] 管理员 token 定期轮换；离岗人员及时 `revoke`
- [ ] 监控 `VCFS_UNAUTHORIZED` / `VCFS_FORBIDDEN` 事件，识别异常尝试

### 4.4 运维相关错误码速查

| 错误码 | HTTP | 运维含义 |
|--------|------|---------|
| `VCFS_UNAUTHORIZED` | 401 | token 缺失/无效/过期/已吊销 → 检查 token 有效期、重签 |
| `VCFS_ADMIN_REQUIRED` | 403 | 非管理员调管理员端点 → 检查调用方 token 角色 |
| `VCFS_QUOTA_EXCEEDED` | 413 | 超过 `[limits]` 配额 → 扩配额或清理 |
| `VCFS_REFERENCED` | 409 | 仍有活引用，禁止删 store 对象 → 属保护逻辑，非故障 |
| `VCFS_CORRUPT_OBJECT` | 409 | oid 已标 corrupt → 走 dirty_shared 处置/更新 oid 流程 |
| `VCFS_BACKEND_UNAVAILABLE` | 502 | 存储后端不可达 → 排查 NAS/对象存储连通性 |
| `VCFS_INTERNAL_ERROR` | 500 | 服务端内部错误 → 查 server 日志 + trace |

---

## 五、日常运维

### 5.1 健康检查：`vcfs doctor`

`doctor` 是**只读**健康巡检，分客户端本地 + server 侧汇总（调 `GET /health`）：

| 检查项 | 检测内容 | 失败影响 |
|--------|---------|---------|
| server 连通性 | 客户端调 `GET /health`（含 token 校验） | 一切功能 |
| server 内部（由 /health 返回） | 四 bolt 索引可打开、后端可读写、引用完整性、未决操作 | 存取/回溯 |
| config（本地） | 本地 .vcfs/config 可解析、server 地址/token 存在 | 客户端功能 |
| 后端连通性 | 可选 `--check-backend` 探测（默认跳过避免依赖） | 存取 |
| git filter（本地） | .gitattributes 与 .git/config 的 filter 配置一致 | clean/smudge |
| worktrees（客户端巡检上报） | 客户端检查 active 沙箱 worktree，孤儿 worktree 上报 server | sandbox 管理 |
| 引用完整性 | file_index 期望 oid 存在于 CAS；name_index 指向 oid 存在（destroyed 豁免、单独 warn） | 回溯/fetch |
| 未完成操作 | oplog 中标记进行中但超时的事件 | 崩溃恢复 |
| corrupt 对象 | object_index 中 corrupt=true 的 oid 数量及关联引用数 | 数据完整性 |

```bash
# 日常巡检（可脚本化：退出码 0=全 ok，非 0=存在 fail）
$ vcfs doctor
  [ok]   server connectivity   server reachable (12ms)
  [ok]   indexes              4 bolt files readable
  [warn] ref_integrity        3 destroyed versions (expected)
  ...

# 怀疑后端问题时探测后端
$ vcfs doctor --check-backend
```

### 5.2 一致性检查：`vcfs fsck`

| 模式 | 行为 | 鉴权 |
|------|------|------|
| `vcfs fsck` | 只读一致性检查 + **内容哈希抽样校验**（每 N 抽 1；共享 oid/corrupt 高风险全查） | 无需 |
| `vcfs fsck --verify-content` | 显式**全量**内容哈希校验（D10） | 无需（只读） |
| `vcfs fsck --repair` | 修复：孤儿 oid 一律清理（从 CAS 删除，不补记）；哈希≠oid 标 corrupt、删并处理引用；**修复前自动备份涉及桶到 backup/** | **管理员** |

- 修复全过程写 oplog，可用 `vcfs trace` 追溯。
- 修复前备份是重要安全网：`--repair` 前确认 backup/ 有空间。

### 5.3 事件与追踪

```bash
$ vcfs trace <op_id>                      # 一次操作的完整阶段时间线
$ vcfs events --sandbox <sandbox_id>      # 该沙箱的全部事件
$ vcfs events --oid <oid>                 # 该文件版本的全部生命周期事件
$ vcfs events --op store.put --status failed --since <ts>   # 按类型/结果筛选
```

- 每次 HTTP 响应携带 `op_id`；CLI 一次命令 = 一个 `op_id`，贯穿全部子操作与日志——**排障时先拿到 op_id，再 trace**。
- `trace` / `events` 是**纯只读**，不探测后端、不触发主流程副作用，可放心在生产执行。

### 5.4 日志管理

**server 端**：事件日志（Op Log）写入 `oplog.bolt`，独立于索引，互不竞争锁；损坏/写满不影响正常读写路径。

**客户端**：结构化日志 JSON Lines，`logs/vcfs.log`。

| 项 | 默认 | 说明 |
|----|------|------|
| 级别 | `info` | `VCFS_LOG` 或 config.toml 控制；`VCFS_LOG=debug` 出阶段级明细 |
| 失败现场 | 关 | `VCFS_TRACE=1` 额外输出失败现场（如最近一次读到 hash、异常路径），默认关闭防敏感信息入日志 |
| 轮转 | 50MB × 5 | 按大小轮转，日志写满不影响主流程 |
| 总开关 | 开 | `VCFS_OBSERVABILITY=off` 整体关闭观测写入（极端场景兜底） |
| 采样 | 1.0 全量 | `oplog.sample` 可设采样率 |

> 运维原则：**观测是旁路系统**——写独立文件、不新增同步 IO、写失败静默、不改变命令语义。观测设施故障**不**导致业务失败。

---

## 六、备份、恢复与灾难恢复

### 6.1 崩溃一致性保障（设计保证）

写入顺序固定（server 内串行，单写者天然无跨进程竞态）：**① 写后端（幂等可重放）→ ② 写索引（单事务）→ ③ 写 oplog（事后追踪）**。

| 崩溃点 | 状态 | 恢复动作 |
|--------|------|---------|
| ① 与 ② 之间 | CAS 有文件、索引无记录（孤儿 oid） | `doctor` 上报 → `fsck --repair` **一律清理**（不补记） |
| ② 与 ③ 之间 | 索引已更新、缺汇总事件 | 由阶段事件重建"操作实际已完成"，重复 ② 幂等无副作用 |
| ② 进行中 | 索引单事务提交，无半写 | 重试即可 |

运维含义：任意时刻断电/崩溃，无需人工修补，走 `doctor` → `fsck --repair` 即可对账自愈。

### 6.2 备份策略建议

VCFS 本身**不提供**全量备份命令；以下为运维侧建议：

| 备份对象 | 内容 | 建议 |
|---------|------|------|
| **索引**（4 个 bolt） | index / sandbox_index / collection_index / oplog | 定期冷备（如 rsync 到异地）；损坏时替换 + `fsck` 对账 |
| **CAS 对象** | `cas/` 目录（NAS 模式下） | NAS 后端依赖共享盘本身的容灾；RemoteBackend 依赖对象存储的副本策略 |
| **config.toml** | server 与客户端配置 | 纳入配置管理 |
| **oplog** | 事件日志 | 长期保留（删除/清理的唯一"已删凭证"） |

> 注意：`--purge` / `prune` 为**硬删、无回收站**，删除前自动 dry-run 清单 + oplog 记录是唯一的"已删凭证"。需要跨删除保留的可视 ops 审计依据，应另外备份 oplog。

### 6.3 灾难恢复流程

```
① 故障：index 损坏 / CAS 与索引不一致 / 后端不可达
② 诊断：vcfs doctor → 定位具体环节（连通性 / 索引 / 后端 / 引用完整性 / 未决操作）
③ 修复：
   - 后端不可达 → 先修后端，再 doctor
   - 索引与 CAS 不一致 → vcfs fsck（只读确认）→ vcfs fsck --repair（自动备份后修复）
   - 索引损坏 → 从备份恢复 bolt 文件 → fsck 对账
④ 验证：vcfs doctor 全 ok + 抽样 vcfs fetch 一个历史版本验证回溯
```

---

## 七、容量、配额与性能

### 7.1 配额配置（`[limits]`，D13）

```toml
# server config.toml
[limits]
max_object_size = 107374182400     # 单对象上限，默认 100GB
max_repo_size   = 1099511627776    # 仓库总配额（1TB，示例）
max_user_quota  = 268435456000     # 用户配额（250GB，示例）
```

- 上传前检查，超限 → `VCFS_QUOTA_EXCEEDED`。
- 上传时 server **边接收边算 SHA-256**，落盘与 oid 比对，不符丢弃（防错传）。

### 7.2 磁盘估算

| 项 | 说明 |
|----|------|
| **CAS 存储** | 全文件 SHA-256 寻址，**不做分块、不压缩**。占用 ≈ Σ（所有历史版本文件大小）。link 模式共享副本只占一份物理空间 |
| **link vs copy** | link：单物理副本，磁盘 ≈ 工作目录一份 + CAS 历史；copy：每次还原都是独立副本，磁盘按副本数放大。link 只适合"只读复用"，任务会改写输入用 copy |
| **工作目录** | 工作目录文件即唯一副本（不双写缓存） |
| **oplog/日志** | 按大小轮转（oplog 可设采样率），占比小但需监控 |
| **backup/** | `fsck --repair` 前自动备份涉及桶，需预留空间 |

**规划建议**：先估算"所有历史大文件版本总大小"作 CAS 基线；明确团队用 link 还是 copy 决定副本系数；预留 prune 回收前的增长余量。

### 7.3 容量回收

```bash
$ vcfs prune --stats                 # 各规则命中统计、候选可回收容量
$ vcfs prune --dry-run               # 候选清单 + 保护来源统计
$ vcfs prune --confirm               # 执行（管理员；危险组合强制二次确认）
```

详见 `vcfs-external-usage-guide.md` 场景 6。运维建议：保留至少一条安全规则（如 `retain_recent_per_file = 3`）作底线；`prune` 是**分批删除 + 失败重试 + fsck 兜底**，执行后核对 oplog 已删/失败分列。

---

## 八、故障排查 Playbooks

| 场景 | 排查路径 | 大概率结论 |
|------|---------|-----------|
| `sandbox complete` 写入失败 | `vcfs trace <op_id>` → store.put 阶段 → `vcfs doctor --check-backend` | 后端不可达 / 重试耗尽；**索引未写入可安全重试** |
| `smudge` 拉取失败 | trace 的 store.get 阶段 → `vcfs events --oid <oid>` | 后端缺失该 oid（未写入或被清理） |
| `prune` 误删疑云 | `vcfs events --op prune --since <ts>` → affected before/after 清单 | 引用检查漏判（修 ref.check） |
| 索引与 CAS 不一致 | `vcfs doctor` 确认 orphan/missing → `vcfs fsck --repair`（自动备份） | 崩溃窗口写入 |
| 沙箱 worktree 丢失 | `vcfs doctor` worktrees 项 → `vcfs events --sandbox <id>` | 手动删除 / 未走 VCFS 删除流程 |
| 大文件还原被拒 409 | 查 `VCFS_CORRUPT_OBJECT` 关联 oid → `vcfs events --oid` | 共享副本被 link 原地改写（dirty_shared），走更新 oid 流程 |
| `GET /health` fail | 查看 checks 明细（indexes/backend/ref_integrity/pending/corrupt） | 定位到具体子项后按 6.3 流程处理 |
| 上传被拒 413 | 核对 `[limits]` 与单对象/仓库/用户用量 | 配额不足 → 扩配额或清理 |

> **排障第一原则**：任何一次失败，先拿 `op_id`，`vcfs trace <op_id>` 把阶段时间线拉出来，定位到具体环节（hash / store.put / store.get / index.record），再对症下药。

---

## 九、监控与告警建议

### 9.1 探活

- **`GET /health`**：免 token，可被 LB / 监控直接调用（含 `?check_backend=true` 可选深度探测）。任一 `fail` → 整体 `fail`。
- **`vcfs doctor`**：客户端视角端到端巡检，**退出码可脚本化**（0=全 ok，非 0=存在 fail）——适合 cron 巡检并接入告警。

### 9.2 高可用建议（规划层面）

- server 是单写者、强依赖项：建议 server 主机做**进程守护/自动拉起**（systemd 等），监控端口与 `/health`。
- 索引与 CAS 做**定期冷备**；NAS 后端依赖共享盘自身容灾。
- 多仓库多团队 = 多 server 实例：可按团队/项目拆实例，**故障域隔离**（避免一个实例影响所有团队）。

### 9.3 关注的关键事件（oplog 筛选）

| 事件 | 关注原因 |
|------|---------|
| `store.dirty_shared` | 共享副本被 link 原地改写，波及面广，需人工确认 |
| `store.req` 重试超阈值 | 后端不稳定 |
| `prune` / `delete --purge` 的 before/after | 硬删凭证，审计用 |
| `VCFS_UNAUTHORIZED` / `VCFS_FORBIDDEN` 激增 | 鉴权异常/攻击迹象 |
| 未决操作（pending_ops） | 崩溃残留，需人工决定重试或放弃 |

---

## 十、升级与变更管理

> VCFS 当前处于设计/实施阶段，以下为升级变更的**运维原则**（非已实现流程）：

1. **变更前备份**：冷备 server 数据目录（4 个 bolt + config.toml + oplog），记下当前版本与数据结构。
2. **升级顺序**：先升级 server，再升级客户端（客户端强依赖 server，需兼容 wire 协议）；新旧版本共存期以低版本为下限验证。
3. **升级后自检**：`vcfs doctor` 全 ok → 抽样 `vcfs fetch` 一个历史版本 → 抽查一次 `sandbox create/complete` 闭环。
4. **索引结构变更**：如升级涉及索引结构变化，优先在测试环境用 `make-fixture` 夹具验证迁移，再上生产。
5. **存储后端不可切换**：初始化后后端选型固定；确需迁移 → 需数据迁移方案（超出本指南范围，建议作为独立项目评估）。

---

## 附录：关键命令速查

```bash
# ── 部署 ──────────────────────────────────────────────
vcfs-server init --data <dir> --backend nas|remote     # 初始化 server（后端二选一，不可切换）
vcfs-server serve --addr :8080 [--tls-cert ...]         # 启动（首启输出 bootstrap token）
vcfs-server auth issue <username>                       # 签发管理员 token
vcfs-server auth revoke <username>                      # 吊销（即时生效）
vcfs-server auth list                                   # 列出用户及角色

# ── 客户端初始化 ─────────────────────────────────────
vcfs init --server <url> [--token <token>]              # 初始化 .vcfs/，验证连通
vcfs track "*.onnx" "*.csv" "*.bin"                     # 声明大文件追踪规则
vcfs track --discover <dir>                             # 扫描登记新输入件

# ── 日常运维 ─────────────────────────────────────────
vcfs doctor [--check-backend]                           # 只读健康检查（退出码可脚本化）
vcfs fsck [--verify-content]                            # 只读一致性 + 内容抽样校验
vcfs fsck --repair                                      # 修复（管理员；自动备份）
vcfs trace <op_id>                                      # 单操作全链路时间线
vcfs events --op store.put --status failed              # 按类型/结果筛选事件
vcfs prune --stats | --dry-run | --confirm              # 容量/清理（confirm 管理员）
vcfs debug make-fixture --sandbox 3 --objects 50        # 测试夹具（验收环境用）
vcfs debug corrupt --oid <oid> --index-only             # 造索引/CAS 不一致，验证 doctor/fsck
```

---

> **文档版本**: v1.0
> **最后更新**: 2026-08-10
> **依据**: `vcfs-design.md` v5.4 · `vcfs-api-cli-reference.md` v2.1
