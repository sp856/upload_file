# VCFS — 文件和版本管理系统 设计文档

## 目录

- [一、系统定位与边界](#一系统定位与边界)
- [二、核心概念](#二核心概念)
- [三、与 Git 的分工](#三与-git-的分工)
- [四、系统架构](#四系统架构)
- [五、核心功能](#五核心功能)
  - [5.1 文件版本管理](#51-文件版本管理)
  - [5.2 沙箱管理](#52-沙箱管理)
  - [5.3 版本回溯](#53-版本回溯)
  - [5.4 看板与对比](#54-看板与对比)
  - [5.5 发布收集箱](#55-发布收集箱)
  - [5.6 版本删除](#56-版本删除)
  - [5.7 版本清理策略](#57-版本清理策略)
  - [5.8 元数据管理](#58-元数据管理)
  - [5.9 新输入件发布](#59-新输入件发布)
- [六、Git 集成机制](#六git-集成机制)
- [七、CLI 命令设计](#七cli-命令设计)
- [八、数据模型](#八数据模型)
- [九、可维可测设计](#九可维可测设计)
- [十、实施路线图](#十实施路线图)
- [十一、共识决策清单](#十一共识决策清单)
- [十二、设计评审修订（2026-08-10）](#十二设计评审修订2026-08-10)

---

## 一、系统定位与边界

### VCFS 做什么

VCFS 是一个**文件和版本管理系统**。它提供三个核心能力：

1. **大文件版本管理**：存储、追踪、回溯大文件的历史版本
2. **沙箱环境**：创建隔离的 Git worktree，确保大文件输入可用，产出物可被捕获
3. **版本组织**：通过收集箱组装发布，通过策略清理历史版本

### VCFS 不做什么

VCFS **不处理业务流程**。它不启动任务、不调度流水线、不编排工作流。

```
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│  外部系统/用户（任务调度、脚本执行、流程编排）               │
│       │                                                     │
│       │ ① 请求创建沙箱                                       │
│       ▼                                                     │
│  ┌──────────────────────────────────────────┐              │
│  │           VCFS（文件+版本管理）            │              │
│  │                                          │              │
│  │  • 创建 worktree + 还原大文件输入         │              │
│  │  • 返回沙箱路径，外部系统自行使用          │              │
│  │  • 被调回：捕获输出 → 存储 → 记录版本     │              │
│  │  • 查询、对比、回溯、发布、清理           │              │
│  └──────────────────────────────────────────┘              │
│       ▲                                                     │
│       │ ② 任务完成后调回，捕获产物                           │
│       │                                                     │
│  外部系统/用户                                              │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

**一句话：** 外部系统决定什么时候跑什么任务，VCFS 负责准备好文件环境，以及跑完后把产物管起来。

**运行环境：** 目标平台为 **Linux**；Windows 仅作开发调试环境，**不承诺产品支持**（当前开发机为 Windows）。

---

## 二、核心概念

```
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│  Sandbox（沙箱）—— VCFS 的核心管理单元                       │
│  ┌──────────────────────────────────────────┐              │
│  │  一个 Git worktree，提供隔离的文件空间     │              │
│  │                                          │              │
│  │  创建时：还原指定的大文件输入              │              │
│  │  运行时：外部系统自行使用                  │              │
│  │  完成时：VCFS 被调用，捕获输出文件         │              │
│  │                                          │              │
│  │  完整记录：                                │              │
│  │    Git commit + 输入 OID → 输出 OID       │              │
│  └──────────────────────────────────────────┘              │
│                                                             │
│  Module（模块）—— 交付件的归属分类                           │
│  ┌──────────────────────────────────────────┐              │
│  │  如 model / data / viz / eval             │              │
│  └──────────────────────────────────────────┘              │
│                                                             │
│  Collection（发布收集箱）                                    │
│  ┌──────────────────────────────────────────┐              │
│  │  从不同 Sandbox 中按模块挑选交付件         │              │
│  │  组装为一个命名发布                        │              │
│  └──────────────────────────────────────────┘              │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

### 概念关系图

```
Git 管理（小文件）                   VCFS 管理（大文件）
──────────────────                   ─────────────────
flows/train.py                       dataset.csv    → oid:abc123
configs/exp1.yaml                    dataset_v2.csv → oid:new456
                                     model.onnx     → oid:def456
                                     metrics.json   → oid:789abc

          │                                    │
          └────────────┬───────────────────────┘
                       ▼

Sandbox "20260806-001"
  Git:    main@commit_abc
  Input:  dataset.csv (oid:abc123)          ← 外部系统指定
  Output: model.onnx   (oid:def456)         ← 外部系统完成后 VCFS 捕获
          metrics.json (oid:789abc)

Sandbox "20260806-002"
  Git:    main@commit_def (config 修改了)
  Input:  dataset.csv (oid:abc123)          ← 相同输入
  Output: model.onnx   (oid:xyz111)

Release Collection "v1.0.0":
  module/model:  model.onnx     from sandbox/20260806-002
  module/data:   dataset_v2.csv from sandbox/20260806-003
```

---

## 三、与 Git 的分工

```
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│        Git                          VCFS                     │
│   ┌──────────────┐            ┌──────────────────┐          │
│   │ 小文件       │            │ 大文件            │          │
│   │ 脚本、配置   │            │ 输入数据、输出模型│          │
│   │ 源代码       │            │ 中间产物          │          │
│   │ (KB ~ MB)   │            │ (MB ~ GB)        │          │
│   └──────────────┘            └──────────────────┘          │
│         │                              │                    │
│         │ Git commit 包含:              │                    │
│         │ • 脚本/配置内容               │                    │
│         │ • 大文件的指针文件             │                    │
│         │                              │                    │
│         ▼                              ▼                    │
│  Git object store            CAS（单一可插拔后端）            │
│                                                             │
│  Git commit ←──→ VCFS Sandbox 记录 ←──→ VCFS OID            │
│       三者通过 SHA 和 OID 双向关联                           │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

| 维度       | Git              | VCFS                                     |
| -------- | ---------------- | ---------------------------------------- |
| **管理对象** | 脚本、配置、代码（KB~MB）  | 输入数据、输出结果（MB~GB）                         |
| **存储方式** | Git object store | CAS 全文件 SHA-256，单一可插拔后端（NAS 或远端对象存储，二选一） |
| **版本追踪** | 文件变更历史           | 文件变更历史 + 关联的 Git commit                  |
| **隔离空间** | git worktree（原生） | Sandbox（worktree + 大文件自动还原）              |
| **发布**   | Git tag          | Collection（精选交付件快照）                      |
| **元数据**  | Commit message   | 自定义 KV（文件级 / Sandbox级 / Collection级）     |

---

## 四、系统架构

```
┌──────────────────────────────────────────────────────────────┐
│                   入口层（共享同一核心库）                      │
│  ┌────────────────────┐      ┌────────────────────────────┐  │
│  │  vcfs-server        │  HTTP │  vcfs CLI（客户端）         │  │
│  │  （唯一写者·常驻）    │◄────►│  clean/smudge/status/...  │  │
│  └────────────────────┘      └────────────────────────────┘  │
├──────────────────────────────────────────────────────────────┤
│                功能层（运行于 server，唯一写者）                │
│    Sandbox Manager · Collection Manager · 对比/看板          │
│    Prune 引擎 · Metadata Manager · 修改检测（指纹存储/仲裁）   │
├──────────────────────────────────────────────────────────────┤
│                     数据层（server 所有）                     │
│    CAS 文件存储 · BoltDB 索引（index/sandbox/collection/oplog）│
│    Git 集成层（指针解析；worktree 由客户端 git 创建）           │
├──────────────────────────────────────────────────────────────┤
│                     存储层（server 后端）                     │
│    Storage Backend（NAS / 远端，初始化二选一）                 │
│    物化：同设备 → server 端 link/copy；跨设备 → 客户端中转流式  │
└──────────────────────────────────────────────────────────────┘
```

**服务端 / 客户端职责划分（LFS 式）：**

| 职责                                             | 运行位置               |
| ---------------------------------------------- | ------------------ |
| 工作目录/沙箱文件访问、算 hash、算 stat 指纹                   | **客户端**            |
| git filter（clean/smudge）、git worktree 创建       | **客户端**            |
| 大文件还原/捕获的落地（同设备物化 / 跨设备中转流式）                   | server 端物化 + 客户端配合 |
| 全部索引（index/sandbox/collection/oplog）、store、元数据 | **server（唯一写者）**   |
| 功能层逻辑（沙箱登记、collection、prune、meta、对比）           | **server**         |
| 鉴权                                             | **server**         |

> **部署形态**：LFS 式 client/server 是**唯一架构**（取代早期"纯 CLI / CLI+HTTP 两套"的表述）。差异只在 server 与 CLI 是否同机：**单机模式**（`vcfs-server` 与 CLI 同机，本机 HTTP）适合单人/开发；**分布式模式**（server 独立部署，客户端经 LAN 调用）适合团队。两者核心库一致。

各模块职责：

| 模块                     | 职责                                              | 运行位置            |
| ---------------------- | ----------------------------------------------- | --------------- |
| **Sandbox Manager**    | 沙箱登记/状态/查询（server）；git worktree 创建与本地巡检（client） | server + client |
| **Collection Manager** | 发布收集箱的创建和管理                                     | server          |
| **对比/看板**              | 沙箱间输入输出对比、结果看板（数据在 server，客户端发起查询）              | server          |
| **修改检测**               | 客户端采集 hash/指纹；server 存储指纹并仲裁                    | client + server |
| **Prune 引擎**           | 策略驱动的版本清理                                       | server          |
| **Metadata Manager**   | 自定义 KV 元数据的 CRUD 和搜索                            | server          |
| **CAS 文件存储**           | 全文件 SHA-256 寻址；单一可插拔后端（NAS 或远端对象存储，二选一）         | server          |

### 服务端 HTTP API 端点与鉴权

**`vcfs-server`** 暴露 HTTP API，是客户端一切索引/store/功能操作的唯一入口；**仅管理员操作端点需鉴权，其余匿名可用**（v5.4，见[12.6 鉴权模型修订（v5.4）](#126鉴权模型修订v54)）。

```
方法   路径                              说明
────   ────                              ────
GET    /health                           健康检查（doctor 用）
POST   /auth/issue                       管理员签发 token（带管理员凭据）

沙箱
POST   /sandboxes                        创建沙箱（id/restore/inputs/message）
POST   /sandboxes/{id}/complete          捕获输出 + 强制提交指针文件
GET    /sandboxes                        列表
GET    /sandboxes/{id}                   详情
DELETE /sandboxes/{id}                   delete（非 purge 匿名）；?purge=true 需管理员（--purge）

对象 / 还原
POST   /objects/{oid}/upload             上传对象内容（客户端→server）
GET    /objects/{oid}                    下载对象内容（server→客户端）
POST   /materialize                      物化：同设备 server 端 link/copy；跨设备客户端中转流式

元数据
GET|PUT|DELETE /meta/...                 文件/sandbox/collection 三级元数据
GET    /meta/search                      meta search（文件版本级）

收集箱
POST   /collections                       create（同名自动递增版本）
POST   /collections/{name}@v/items        add 交付件
GET    /collections                      list / show / diff
POST   /collections/{name}@v/freeze      freeze
POST   /collections/{name}@v/export      export
DELETE /collections/{name}@v              delete（管理员）

清理
POST   /prune                            dry-run / confirm（分批删除，管理员）
```

**鉴权（v5.4 修订）：** 采用"**仅管理员操作需鉴权，其余匿名可用**"模型（取消原"两级用户 + 写端点全鉴权"与"资源 owner 强制授权"，详见[12.6](#126鉴权模型修订v54)）：

- **管理员操作**（需管理员 token）：删除 store 对象的操作——`DELETE /sandboxes/{id}?purge=true`、`POST /prune`、`DELETE /collections/{name}@v`、`POST /fsck --repair`，以及 `POST /auth/issue` token 签发；
- **普通操作（匿名）**：创建/完成沙箱、上传下载对象、物化、元数据读写、收集箱日常操作（create / add / freeze / export）、所有查询与对比、只读诊断（doctor / fsck 只读 / events）；`DELETE /sandboxes/{id}`（非 purge，仅删记录/worktree、保留文件版本）同为普通操作；
- token 由 `vcfs-server auth issue <username>` 签发（管理员 token）并持久化到服务端；吊销用 `vcfs-server auth revoke <username>`，即时生效；
- 事件日志（oplog）中管理员操作记录 `by: <username>`；普通操作为缺省值（如 `anonymous`），`creator` 字段保留为审计信息；
- LAN 内使用，建议内网受控或 TLS。未来如需收紧（如开放公网），可复启 token 体系：读端点加 `auth_read`、写端点要求 token。

> **观测层（横切旁路，详见[九、可维可测设计](#九可维可测设计)）：**
> 统一的 Op Log 事件日志、结构化日志、doctor/fsck/trace 诊断命令，以**旁路**方式横切于上述各模块。业务模块只发事件（emit），不依赖观测设施；观测设施不进入任何业务关键路径。

---

## 五、核心功能

### 5.1 文件版本管理

大文件的基础存储能力。

**模型：** 全文件 CAS 存储，不做分块、不做压缩。工作目录文件即唯一副本，旧版本从所选后端（NAS 或远端对象存储）拉取。

**指针文件（Git 中存储的）：**

```
version https://vcfs.github.com/spec/v1
oid sha256:abc123def456...
size 2147483648
```

**修改检测（stat 指纹 + 哈希仲裁）：** 为每个被追踪文件持久化指纹 `(size, mtime, ctime, inode, known_oid)`。`vcfs status` 时先 stat：

- 指纹**全部匹配** → 判定未变，**不读文件**（快速路径）；
- 任一字段不匹配 → 判定"可能变了"，**读文件算 SHA-256 作为最终仲裁**，并刷新指纹与 oid。

精度保证：Linux 上任何内容写入**必然更新 ctime**，且 ctime **无法被用户伪造**（utimensat 只能设 atime/mtime），因此不依赖 mtime 也不会漏检。对 NAS 粗粒度时间戳的 racy 窗口：指纹匹配但 mtime 落在当前时间往回一个粒度窗口内时，**强制哈希一次**兜底，杜绝同粒度内改写漏检。

**版本对比（diff）：** vcfs diff 只对比**元数据**（oid、size、时间、自动提取指标、手动元数据 KV），**不对比文件内容**——大文件（GB 级）逐字节对比代价过高，且 oid 不同即内容不同，无需再读内容。

**单一可插拔存储后端：** 仓库初始化时由用户选定，二选一，同一仓库同一时刻只激活一个：

- **NASBackend** → 大文件历史版本放 NAS 共享盘，读写为 LAN 文件复制（无网络重试）；
- **RemoteBackend** → 放 S3 / MinIO / HTTP 对象存储，读写走网络（需超时、重试、幂等）。

两实现遵循同一 `Storage Backend` 接口（`put/get/delete/health`），行为差异隔离在实现内，业务模块与观测层无感知。

**还原模式（restore mode，调用方创建沙箱时传入）：** 输入与 `--from` 引用的输出，按调用方选择的方式落地到沙箱。**默认 `link`**（省磁盘，可显式 `--restore copy` 切换）：

- `copy`：**复制**为独立副本，任务可任意改写，无损坏风险（磁盘 = 完整副本）；
- `link`：用**硬链接**指向 store 对象（**单物理副本、零拷贝**）。任务原地改写会破坏共享副本——这是调用方显式接受的代价，VCFS 必须履行下列"共享副本保护"。**link 还原前先查 oid 的 `corrupt` 标记，命中即拒绝并提示（懒校验，不额外读内容，不静默链接坏数据）。
  `copy` 模式下同样**不允许**还原 corrupt oid。如需继续使用，走**更新 oid** 流程：将当前内容（已被改写后的）作为新版本重新登记——dirty_shared 检测时已自动完成新版本登记与受害方采纳（见本节第 3、5 条），引用新版本 oid 即可正常访问。

**共享副本被原地改写（dirty_shared）的处置：**

1. **提醒**：下次 VCFS 触碰该文件时（status / complete / clean）检测到指纹失配 → 哈希仲裁 → 立即醒目警告 + 记 oplog 事件 `store.dirty_shared`，明示"该 oid 的物理内容已被覆盖、原内容不可恢复"；
2. **波及面**：列出所有仍引用该 oid 的对象（其他沙箱 / 主工作目录），提示它们已同步受影响；同时给该 oid 打 **corrupt 损坏标记**（在 server 端 object_index 中统一维护，见数据模型）——此后任何 link 还原先查标记，命中即**拒绝并提示**，不静默链接坏内容（见"还原模式"）；
3. **记录新版本**：新 oid（当前内容哈希）+ 递增版本号 + 时间 + 沙箱 + 变更人 + message（调用方 `--message` → git commit message → 自动生成兜底）；
4. **旧版本标记**：原版本在 name_index 中标记 `destroyed`（物理内容已丢失，仅供历史追溯）。`destroyed` 是**版本级标记**（name_index 上），表示"这个历史版本的内容已经不在了"——它可能是被 link 模式原地改写（合法但内容变了），也可能是被意外删除（故障）。`corrupt` 标记（object_index 上，见数据模型）表示"该 oid 的物理内容已被污染、不可信"，两者对应关系：内容被原地改写时，oid 打 `corrupt`，同时受害沙箱的对应版本标 `destroyed`。
5. **受害方自动采纳**：其他仍引用该 oid 的对象（受害沙箱 B）在检测到**非自身修改**的内容变化时，**自动登记为新版本**（沿用当前内容哈希），并提示"内容已被共享副本覆盖"，不阻塞后续使用、无需人工干预。

> **关于受害方未访问时的"不一致"：** 若受害沙箱长期不被触碰，其 name_index 仍指向旧 oid、显示旧版本号，而物理内容已被改写——这是**正常状态**，不是 bug。原因：受害方的记录只是它自己的版本历史，物理内容属于 CAS 全局共享；link 模式下用户接受了"共享副本可能被改写"的代价。被访问时自动采纳新版本即可，无需后台主动遍历修正（避免无谓的 IO 开销）。doctor 检查中 `destroyed` 版本豁免引用完整性、`corrupt` 对象单独列项，已覆盖此场景的可观测性。

> 注：`link` 模式只在文件**未被改写**时成立单副本；一旦被原地改写，波及所有共享该 oid 的对象。因此 `link` 适合"只读复用"场景，`copy` 适合"任务会改写"场景。

---

### 5.2 沙箱管理

Sandbox 是 VCFS 的核心管理单元。VCFS 不启动任务，不编排流程——只负责**创建沙箱**和**捕获产物**。

> **沙箱内分支固定**，不支持 git checkout / git switch / git rebase / git cherry-pick 等会触发 smudge 的 Git 操作。沙箱创建时分支和 commit 即固定，如需换版本/换分支，必须创建新的沙箱（vcfs sandbox create --from）。原因：VCFS filter 的 smudge 强依赖 server 在线（见 #47），且 
> required=true 下任何失败都会中断 Git 操作——限制 checkout/rebase 可避免不必要的可用性风险与复杂性。大文件统一由 VCFS 还原路径（输入还原 / fetch / export / collection export）按 restore 模式落地，不依赖 Git filter 链路。

#### 5.2.1 创建沙箱

外部系统在启动任务前，调用 VCFS 创建沙箱。

```bash
$ vcfs sandbox create \
    --restore link \
    --inputs "dataset=./data/dataset.csv" \
    --message "实验: 基线训练"

  ✓ Sandbox created: sandbox/20260806-001
  ✓ Path: .vcfs/sandboxes/20260806-001/
  ✓ Inputs restored (link: 单物理副本, 零拷贝):
      data/dataset.csv → oid:abc123 (500 MB, from store)

  Sandbox ready. VCFS has no further involvement until completion.
```

**内部流程：**

```
vcfs sandbox create 内部（client ↔ server 协作）:
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│  1. 客户端确定 sandbox_id（调用方下发；未下发则自动生成）     │
│                                                             │
│  2. 客户端记录当前环境:                                      │
│     - git_commit = HEAD sha                                 │
│     - git_branch = 当前分支                                  │
│                                                             │
│  3. 客户端创建 Git worktree:                                 │
│     git worktree add .vcfs/sandboxes/<id> HEAD              │
│     → worktree 中已包含所有小文件（脚本、配置）              │
│                                                             │
│  4. 客户端调 POST /materialize 还原大文件输入:               │
│     for each specified input:                               │
│       → 同设备: server 端 link/copy（store → worktree 路径）  │
│         cross-device: server 流式 → client 写入 worktree     │
│       → server 记录 input oid + restore_mode                 │
│                                                             │
│  5. 客户端调 POST /sandboxes 登记 sandbox_index（server 写）: │
│     {                                                       │
│       sandbox_id, sandbox_path,                             │
│       git_commit, git_branch,                               │
│       inputs: {name → {path, oid, size, restore_mode}},     │
│       status: "active",                                     │
│       created_at: ...                                       │
│     }                                                       │
│                                                             │
│  6. 返回沙箱路径给调用方                                     │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

#### 5.2.2 沙箱使用期间

VCFS 完全不参与。外部系统可以在沙箱中做任何事：

```bash
# 外部系统/用户在沙箱中自由操作
$ cd .vcfs/sandboxes/20260806-001/

# 小文件正常用 Git
$ vim configs/exp1.yaml
$ git add configs/exp1.yaml
$ git commit -m "调整 learning_rate"

# 大文件输入已就绪，直接使用
$ python flows/train.py --config configs/exp1.yaml

# 产出输出文件
$ ls output/
  model.onnx  metrics.json
```

#### 5.2.3 捕获产物（完成沙箱）

外部系统完成任务后，调用 VCFS 捕获输出文件。

```bash
$ vcfs sandbox complete sandbox/20260806-001 \
    --outputs "model=output/model.onnx, metrics=output/metrics.json"

  ✓ Sandbox sandbox/20260806-001 completed.

  Outputs captured:
    output/model.onnx    → oid: sha256:def456  (2.1 GB)  → VCFS
    output/metrics.json  → oid: sha256:789abc  (1.2 KB)  → VCFS

  Git in sandbox: sandbox@commit_xyz
```

**内部流程：**

```
vcfs sandbox complete 内部（client ↔ server 协作）:
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│  1. 客户端对每个声明为大文件的输出:                          │
│     - 本地 SHA-256 → oid                                     │
│     - 调 POST /objects/{oid}/upload 上传（同设备可走          │
│       /materialize 让 server 直接取 worktree 路径）           │
│       → server 写入所选后端（NAS / 远端）                     │
│     - 在 sandbox 中 git add 指针文件（客户端 git）            │
│                                                             │
│  2. 客户端调 POST /sandboxes/{id}/complete，server 记录:     │
│     outputs: {                                              │
│       "model":   {path, oid, size},                         │
│       "metrics": {path, oid, size}                          │
│     }                                                       │
│                                                             │
│  3. server 从已入库的输出对象（按 oid）读取扁平 KV，          │
│     自动提取指标到元数据（裸 key，见 5.8）                   │
│                                                             │
│  4. server 更新沙箱状态: completed                            │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

#### 5.2.4 查看沙箱

```bash
$ vcfs sandbox list

  SANDBOX               STATUS     CREATED      INPUTS  OUTPUTS
  sandbox/20260806-003   completed  Aug 06 15:00  1       2
  sandbox/20260806-002   completed  Aug 06 12:00  1       2
  sandbox/20260806-001   completed  Aug 06 10:00  1       2

$ vcfs sandbox show sandbox/20260806-001

  Sandbox: sandbox/20260806-001
  Status:  completed
  Git:     main@commit_abc
  Path:    .vcfs/sandboxes/20260806-001 (active)
  ─────────────────────────────────────────
  Inputs:
    dataset → data/dataset.csv  (oid: abc123, 500 MB)
  Outputs:
    model   → output/model.onnx  (oid: def456, 2.1 GB)
    metrics → output/metrics.json (oid: 789abc, 1.2 KB)
      accuracy: 0.945
      loss:     0.123
```

---

### 5.3 版本回溯

经过多次尝试后，想基于某个历史沙箱的状态重新开始。

```bash
# 1. 查看历史沙箱
$ vcfs sandbox list

  sandbox/20260806-003  completed  Aug 06 15:00
  sandbox/20260806-002  completed  Aug 06 12:00
  sandbox/20260806-001  completed  Aug 06 10:00  ← 这个配置最好

# 2. 基于历史沙箱创建新的
$ vcfs sandbox create \
    --from sandbox/20260806-001 \
    --message "基于 #001 的配置重新实验"

  ✓ Sandbox created: sandbox/20260807-001
  ✓ Path: .vcfs/sandboxes/20260807-001/
  ✓ Based on: sandbox/20260806-001 (Git: main@commit_abc)
  ✓ Inputs restored from #001:
      data/dataset.csv → oid:abc123
  ✓ Outputs from #001 available for reference:
      output/model.onnx, output/metrics.json

  Sandbox ready.
```

**内部流程：**

```
vcfs sandbox create --from <id> 内部:
┌─────────────────────────────────────────────────────────────┐
│                                                             │
│  1. 读取历史 sandbox 的 git_commit 和 inputs                │
│  2. 创建 worktree，基于该 git_commit                        │
│     git worktree add ... <git_commit>                       │
│  3. 还原历史 sandbox 的输入文件（按 --restore 模式）          │
│  4. 可选：还原历史 sandbox 的输出文件（按 --restore 模式）   │
│  5. 记录新 sandbox，parent = 历史 sandbox_id                │
│                                                             │
└─────────────────────────────────────────────────────────────┘
```

**单文件版本回溯（fetch）：** 把某个历史版本物化回**其所属沙箱**，不做主工作目录默认。

```bash
# 目标沙箱 worktree 存在 → 物化进工作目录
$ cd .vcfs/sandboxes/20260806-001/
$ vcfs fetch data/dataset.csv@v1
  ✓ data/dataset.csv → v1 (oid:old111)  → .vcfs/sandboxes/20260806-001/
    物化方式: copy

# 目标沙箱 worktree 已被删除 → 重建同名普通目录（不含 git 内容）
$ vcfs fetch data/dataset.csv@v1 --sandbox 20260806-001
  ✓ data/dataset.csv → v1 (oid:old111)
    ⚠ worktree 不存在，已创建普通目录 .vcfs/sandboxes/20260806-001/
      （只放文件，无 .git / 无 git worktree 元数据，不可作为 git 工作区）
```

**fetch 规则：**

- 目标 = 该版本所属沙箱（由 name_index 前缀 `sandbox/<id>/` 决定），可用 `--sandbox` 显式指定；
- 目标 worktree 存在 → 物化进工作目录；不存在 → 创建**同名普通目录**（不携带任何 git 相关内容）；
- 物化方式按 restore 模式（link 单副本 / copy，见 5.1）；
- 不自动 commit，是否提交由用户决定。

---

### 5.4 看板与对比

比较不同沙箱的输入、输出差异。

```bash
$ vcfs sandbox diff sandbox/20260806-001 sandbox/20260806-002

  Comparing sandbox/20260806-001 → sandbox/20260806-002:
  ─────────────────────────────────────────
  Git: commit_abc → commit_def

  Config diff (from Git):
    configs/exp1.yaml:
      learning_rate: 0.001 → 0.0005
      batch_size:     32 → 64

  Inputs:
    data/dataset.csv:  oid:abc123 → oid:abc123 (unchanged)

  Outputs:
    output/model.onnx:   oid:def456 → oid:xyz111
    output/metrics.json:
      accuracy:  0.945 → 0.951 (+0.006)
      loss:      0.123 → 0.102 (-0.021)
```

```bash
# 看板总览
$ vcfs sandbox dashboard

  Recent sandboxes:
  ┌──────────────────┬──────────┬──────────┬──────────┐
  │ Sandbox          │ Input    │ Accuracy │ Loss     │
  ├──────────────────┼──────────┼──────────┼──────────┤
  │ 20260806-003     │ ds_v2    │ 0.961    │ 0.089    │
  │ 20260806-002     │ ds       │ 0.951    │ 0.102    │
  │ 20260806-001     │ ds       │ 0.945    │ 0.123    │
  └──────────────────┴──────────┴──────────┴──────────┘
```

> 看板的指标列来自输出文件自动提取的元数据。用户可以配置看板展示哪些指标。

---

### 5.5 发布收集箱

从不同沙箱的输出中，按模块精选交付件组装发布。Collection 是**元数据清单**（module → oid），add 时记录**当前 oid（点内快照）**，不复制文件；按需导出时再物化。

**同名版本递增：** 同名 create 不覆盖，自动生成 v1/v2/v3...；命令中用 `name@v<N>` 精确引用，缺省为最新版本。
**发布冻结：** `collection freeze <name>[@<v>]` 后该版本不可再 add/remove，保证发布内容稳定；冻结版本的 deliverables 仍是"活引用"——被其引用的 oid 在 purge 时受保护（见 5.6）。

```bash
# 创建收集箱（同名自动递增版本号）
$ vcfs collection create v1.0.0 --purpose "客户交付版本"
  ✓ v1.0.0@v1 created
$ vcfs collection create v1.0.0 --purpose "客户交付版本(修订)"
  ✓ v1.0.0@v2 created

# 搜索可用的交付件
$ vcfs collection search

  module/model:
    sandbox/20260806-003 → output/model.onnx  (accuracy: 0.961)
    sandbox/20260806-002 → output/model.onnx  (accuracy: 0.951)
  module/data:
    sandbox/20260806-003 → data/dataset_v2.csv
    sandbox/20260806-001 → data/dataset.csv
  module/viz:
    sandbox/20260805-001 → output/dashboard.html

# 按模块选择
$ vcfs collection add v1.0.0 \
    --module model \
    --from sandbox/20260806-003 \
    --file output/model.onnx

$ vcfs collection add v1.0.0 \
    --module data \
    --from sandbox/20260806-003 \
    --file data/dataset_v2.csv

# 查看和比较（可用 name@v<N> 指定版本）
$ vcfs collection show v1.0.0@v2
$ vcfs collection diff v0.9.0@v1 v1.0.0@v2

# 发布并冻结 / 导出（按需物化）
$ vcfs collection freeze v1.0.0@v2
$ vcfs collection export v1.0.0@v2 --to /release/ --restore link
```

---

### 5.6 版本删除

#### 删除沙箱（保留版本数据）

```bash
$ vcfs sandbox delete sandbox/20260806-001

  Sandbox .vcfs/sandboxes/20260806-001 will be deleted.
  Sandbox record and all file versions will be KEPT.

  Proceed? [y/N] y
  ✓ Sandbox deleted. Record and versions retained.
```

删除 worktree 目录，Sandbox 记录和所有大文件版本保留。

#### 删除沙箱及其大文件版本

```bash
$ vcfs sandbox delete sandbox/20260806-001 --purge

  This will:
    - Delete sandbox worktree
    - Delete large files belonging to this sandbox from the backend store
    - KEEP script versions (flow, config) in Git history
    - KEEP sandbox record (marked as purged)

  ⚠ Large files to be removed:
    output/model.onnx     (2.1 GB)
    data/dataset.csv      (500 MB)

  ⚠ Downstream dependencies:
    sandbox/20260807-001 references output/model.onnx from this sandbox
    → This file will NOT be deleted (still referenced)

  Proceed? [y/N] y
```

- 删除沙箱 worktree
- 从所选后端删除该沙箱独有的大文件
- **保留** Git 中的脚本/配置版本
- 如果其他沙箱引用了相同文件，该文件不会被删除

**"仍被引用"的口径（只看当前活引用）：**

- 活引用 = 其他沙箱的 inputs/outputs（含 link 模式共享的物理副本）、collection deliverables、主工作目录当前文件；
- 历史 name_index 记录**不保护** oid——但删除前 dry-run 必须列出"该 oid 还出现在 N 条历史记录中，删除后 `fetch@旧版本` 将失败"；
- 只要还有一个活引用，store 对象（含 link 模式共享的物理文件）就**不删**。

**删除是硬删**：dry-run 确认后立即物理删除，无回收站；oplog 记录 before/after 可追溯（见第九章）。

**purge 三步删除顺序（link 模式下必须遵守）：**

```
① 删 worktree（解开该沙箱对 store 对象的硬链接）
② 再做活引用检查（此时该沙箱已不占引用，避免"自己引用自己"误判不可删）
③ 仍无活引用 → 从所选后端删 store 对象
```

顺序反了会导致误判漏删或"索引已删、物理仍存活"的短暂不一致。

---

### 5.7 版本清理策略

项目结束时按策略批量清理。

```toml
# .vcfs/config.toml
[retention]
keep_branches = ["main", "release/*"]
keep_commits = ["main:deadbeef", "main:abcd1234"]
keep_collections = true
keep_tagged = true
retain_recent_per_file = 5
retain_days = 30
```

```bash
$ vcfs prune --dry-run
$ vcfs prune --confirm
```

**保留仲裁（并集）：** 任何一条规则命中即**保留**；只有**所有规则都不命中**的版本才是删除候选。`retain_recent_per_file = 0` 或 `retain_days = 0` 表示**该规则禁用**（等价于规则不存在）；两者都为 0 时，仅靠分支 / commit / collection / tag 规则判定。

> ⚠ **危险组合警示**：若 `retain_recent_per_file = 0` 且 `retain_days = 0`，且没有任何分支 / commit / collection / tag 规则命中，则并集仲裁下**没有任何版本会被保留**——所有历史版本都会被硬删。prune 在执行前会检测此组合并强制二次确认（即使已传 `--confirm`），建议始终至少保留一条规则（如 `retain_recent_per_file = 3`）作为安全底线。

**清理范围：** prune 清**历史版本**——未被任何当前活引用（active 沙箱、保留在盘的 completed 沙箱文件、主工作目录当前文件、collection / frozen 引用）覆盖的 oid。**不删 worktree 目录**（由 `sandbox delete` 负责）。

**执行与失败语义：**

- 强制先 `--dry-run` 出完整清单；
- 真实执行**分批**删除，每批结果写 oplog（已删 / 失败分列）；
- 失败 oid **重试**；最终仍失败 → 命令报错，但索引已同步（已删不回滚，失败保留），`fsck --repair` 兜底对账；
- 硬删不可恢复；dry-run 清单 + oplog 记录是唯一的"已删凭证"。

---

### 5.8 元数据管理

自定义 KV 元数据，支持文件版本、Sandbox、Collection 三级。

**标签来源与命名：**

- **自动提取**（complete 时从可配置 pattern 命中的输出，如 `*metrics*.json` / `*result*.json`，读取扁平 KV）：key **不带前缀**，如 `accuracy`、`loss`；
- **手动设置**（`meta set`）：key **带 `manual.` 前缀**（系统自动加），与自动提取区分，如 `manual.framework`；
- 同名冲突天然规避：自动的 `accuracy` 与手动的 `manual.accuracy` 是不同 key。

**文件级元数据绑定版本：** 绑定到**指定版本，缺省当前版本**——`output/model.onnx@v3` 明确绑 v3；只写 `output/model.onnx` 绑当前版本。

**可配置项** `[metadata.auto_extract] patterns = ["*metrics*.json", "*result*.json"]`（决定哪些输出被自动读取）。

```bash
# 文件版本（可指定 @vN，缺省当前版本）
$ vcfs meta set output/model.onnx@v3 \
    framework "pytorch" \
    note "最终版"            # → 存为 manual.framework、manual.note

# Sandbox（手动，同样带 manual. 前缀）
$ vcfs sandbox meta set sandbox/20260806-003 \
    experiment "hyperparameter-search" \
    notes "更大的 batch_size"

# Collection
$ vcfs collection meta set v1.0.0 \
    approved_by "项目经理"

# 搜索（只搜文件版本级元数据；key 用实际存储名）
$ vcfs meta search --where "accuracy>0.95 AND manual.framework=pytorch"
```

---

### 5.9 新输入件发布

```bash
$ vcfs track ./new_data/sensor_082023.csv
$ vcfs meta set new_data/sensor_082023.csv \
    source "sensor-03" \
    date_range "2023-08-01 ~ 2023-08-31"
$ vcfs status
  Newly tracked: new_data/sensor_082023.csv (200 MB)
$ git add new_data/
$ git commit -m "添加传感器数据"
```

---

## 六、Git 集成机制

### 6.1 分工

- **Git** 管理小文件（脚本、配置）→ 正常版本控制
- **VCFS** 管理大文件（输入、输出）→ CAS（单一可插拔后端）
- Git 中只存指针文件（~150B），大文件实际内容在 VCFS 存储

### 6.2 Filter 配置

```
# .gitattributes
*.onnx     filter=vcfs diff=vcfs merge=vcfs
*.csv      filter=vcfs diff=vcfs merge=vcfs
*.parquet  filter=vcfs diff=vcfs merge=vcfs
*.bin      filter=vcfs diff=vcfs merge=vcfs
```

```ini
# .git/config
[filter "vcfs"]
    clean  = vcfs clean %f
    smudge = vcfs smudge %f
    required = true
```

### 6.3 Clean Filter（git add 时）

```
工作目录中的大文件（客户端）
        │
        ▼
  本地 SHA-256 → oid
  → 调 POST /objects/{oid}/upload 上传到 server
     → server 写入所选后端（NAS / 远端）
  → stdout ← 指针文件（~150B）
        │
        ▼
  Git 只存储指针文件
```

### 6.4 Smudge Filter（git checkout 时）

```
Git 中的指针文件（客户端）
        │
        ▼
  解析 → oid
  → 检查工作目录文件 hash
    已修改 → 警告，拒绝覆盖
    未修改 → 调 GET /objects/{oid} 从 server 下载
  → stdout ← 完整文件内容
```

### 6.5 Worktree 集成

**客户端侧（本机仓库）：**

```
客户端仓库: /project/repo/
  .git/
  .vcfs/
    config.toml            # server 地址、token、本地配置
    logs/
      vcfs.log             # 客户端本地结构化日志（JSON Lines）
    sandboxes/
      <sandbox-id>/        ← git worktree（由客户端 git worktree add 创建）
```

**服务端侧（server 数据目录）：**

```
server-data/
  index.bolt               # object_index / file_index / name_index / metadata
  sandbox_index.bolt
  collection_index.bolt
  oplog.bolt
  config.toml              # 后端选型、鉴权、server 配置
  cas/                     # CAS store 对象（NAS 模式下在此目录）
  backup/                  # fsck --repair 前的备份
```

每个 worktree 共享本机 `.git`，拥有独立的工作目录。VCFS filter 在所有 worktree 中自动生效，均通过 HTTP 调 server 存取大文件。小文件由 Git 管理，大文件由 VCFS smudge/clean（客户端 + server 协作）处理。
---

## 七、CLI 命令设计

### 项目初始化

```bash
vcfs init
vcfs track "*.onnx" "*.csv" "*.bin"
vcfs track --discover ./new_data/
```

### 服务端（vcfs-server）

```bash
vcfs-server init --data <dir> --backend nas|remote   # 初始化 server 数据目录，选定存储后端
vcfs-server serve --addr :8080 [--tls-cert ...]      # 启动服务（唯一写者，常驻）
vcfs-server auth issue <username>            # 签发管理员 token（v5.4：仅管理员操作需鉴权）
vcfs-server auth revoke <username>                    # 吊销 token（即时生效）
vcfs-server auth list                                 # 列出已签发 token 的用户
```

### 文件操作

```bash
vcfs status                          # 文件修改检测
vcfs log <file>                      # 版本历史
vcfs diff <file>@v1 <file>@v2        # 版本对比（仅元数据：oid、size、时间、元数据 KV，不对比文件内容）
vcfs fetch <file>@v3                 # 物化指定版本到其所属沙箱
vcfs fetch <file>@v3 --sandbox <id>  # 显式指定目标沙箱
```

### 沙箱管理

```bash
# 创建
vcfs sandbox create \
    [--id <sandbox-id>] \          # 调用方下发 id；省略则自动生成
    --restore copy|link \          # 还原模式：复制独立副本 / 硬链接单副本；默认 link
    --inputs "name=path,..." \
    --message "..." \
    [--from <sandbox-id>]

# 完成（外部系统调用）
vcfs sandbox complete <sandbox-id> \
    --outputs "name=path,..."

# 查询
vcfs sandbox list
vcfs sandbox show <sandbox-id>
vcfs sandbox diff <id1> <id2>
vcfs sandbox dashboard

# 删除
vcfs sandbox delete <sandbox-id>            # 删 sandbox，保留版本
vcfs sandbox delete <sandbox-id> --purge    # 删 sandbox + 大文件版本

# 元数据
vcfs sandbox meta set <sandbox-id> key val
```

### 发布收集箱

```bash
vcfs collection create <name> --purpose "..."      # 同名自动递增版本 v1/v2/v3...
vcfs collection search
vcfs collection add <name>[@<v>] --module <m> --from <sandbox> --file <path>
vcfs collection list
vcfs collection show <name>[@<v>]                  # 缺省 = 最新版本
vcfs collection freeze <name>[@<v>]                # 发布冻结，禁止 add/remove
vcfs collection diff <name1>[@<v1>] <name2>[@<v2>]
vcfs collection export <name>[@<v>] --to <dir> --restore copy|link   # 按需物化
vcfs collection delete <name>[@<v>]
vcfs collection meta set <name>[@<v>] key val
```

### 清理

```bash
vcfs prune --dry-run
vcfs prune --confirm
vcfs prune --stats
```

### 元数据

```bash
vcfs meta set <path>[@<v>] key val ...   # 绑到指定/当前版本；key 自动加 manual. 前缀
vcfs meta get <path>[@<v>]
vcfs meta search --where "key=val"        # 只搜文件版本级元数据
vcfs meta fields
```

---

## 八、数据模型

> **数据归属：** 以下所有 BoltDB 索引（index / sandbox_index / collection_index / oplog）与 CAS store 均归 **server** 所有，位于 server 数据目录；**客户端不直接读写**，一律经 HTTP API。

### Index（BoltDB）

```
.vcfs/index.bolt:

  object_index:    oid → {size, location, created_at, corrupt}   ← location = 所选后端中的相对路径/URI；corrupt = true 时内容已被污染（link 模式被原地改写等），默认 false
  file_index:      "<前缀>/<path>" → {expected_oid, expected_size,
                             fingerprint:{size, mtime, ctime, inode}}   ← 修改检测用（见 5.1）
  name_index:      "<前缀>/<path>" → {
      next_version,                                        ← 每个文件独立递增的版本号
      versions: [{v, oid, commit_sha, timestamp, by, message, status}]  ← status: ok | destroyed
  }
  metadata:        "{target_type}:{target_id}:{key}" → value
                     ← target_type: file | sandbox | collection
                     ← file 的 target_id 为 "<前缀>/<path>@vN"（绑定具体版本，见 5.8）
                     ← key 命名：自动=裸 key；手动=manual.<key>
```

> **索引 key 前缀规则：** 主仓库工作目录用裸相对路径；沙箱 worktree 用 `sandbox/<sandbox_id>/` 前缀——避免多个 worktree 中同相对路径的文件互相覆盖索引记录。
> 
> **版本链作用域：** 版本历史按**（前缀，路径）各自独立**——主工作目录与每个沙箱各有一条自己的 v1/v2/v3 链；`vcfs log` 显示**当前所在前缀**的链（在沙箱里显示该沙箱的，在主工作目录显示裸路径的），**不做跨沙箱全局聚合**。
> 
> **写互斥（LFS 式下已简化）：** L1 曾因"并行写可能"引入 `.vcfs/.lock` 进程级文件锁；LFS 式架构下 **server 是唯一写者**，跨机并发写消失——互斥退化为 **server 进程内**的串行/线程锁（BoltDB 单文件写锁即可），`.vcfs/.lock` 跨机 flock 问题不复存在。仅在引入多 server 实例（无单写者）时，才需重新考虑外部互斥。

### Sandbox Index

```
.vcfs/sandbox_index.bolt:

  sandbox_index:   sandbox_id → {
      sandbox_path, sandbox_status,
      git_commit, git_branch,
      inputs:   {name → {path, oid, size, restore_mode}},
      outputs:  {name → {path, oid, size}},
      created_at, completed_at,
      message,
      parent_sandbox,
  }
```

### Collection Index

```
.vcfs/collection_index.bolt:

  collection_index: name → {
      versions: [{
          version,              ← 1, 2, 3...（同名递增）
          purpose, created_at,
          frozen,               ← 发布冻结标记
          deliverables: [{module, file_path, oid, source_sandbox, size}],
      }, ...],
  }
```

### Op Log（事件日志，独立文件）

```
.vcfs/oplog.bolt:

  events:  op_id → {
      parent_op, op_type, target, git_commit, oid,
      args, phases, result, error, affected,
      start_at, end_at, duration_ms
  }
  counters:  "events_written" → n     ← 事件写失败时仅此计数受影响，业务无感知
```

Op Log 与 index/sandbox_index 分文件存放，互不竞争锁；其损坏或写满均不影响正常读写路径（详见[第九章](#九可维可测设计)）。

---

## 九、可维可测设计

> **目标：** 任何一次异常（写入/拉取失败、误删、索引损坏、后端不可达、崩溃中断）都能在**数分钟内**定位到具体环节，并能**安全地**自愈或回滚。
> **铁律：** 可维可测能力是**旁路观测系统**，不进入主流程的任何关键路径，不新增同步 I/O，观测自身故障不导致业务失败。

### 9.1 设计原则

| 原则            | 说明                                                   |
| ------------- | ---------------------------------------------------- |
| **旁路观测**      | 观测只记录主流程的状态与结果，不拦截、不修改、不重放主流程行为                      |
| **写路径零新增依赖**  | 观测写入独立文件（oplog.bolt），不与 index/sandbox 索引争锁；不新增任何网络请求 |
| **观测故障不扩散**   | 事件写入失败 → 静默丢弃 + 仅内存计数，**绝不**导致业务命令失败或退出码异常           |
| **诊断全只读**     | `doctor` / `fsck` 默认只读；修复需显式 `--repair` 并先行备份        |
| **破坏先试算**     | 所有删除/清理必须先 `--dry-run`；真实执行时记录 before/after 现场       |
| **一次操作一个 ID** | 用户的一次命令 = 一个 `op_id`，贯穿其全部子操作与日志，便于全链路回溯             |

### 9.2 统一事件日志（Op Log）

所有改变状态的操作（及关键读操作）按阶段写入统一事件日志，独立文件 `.vcfs/oplog.bolt`。

**事件结构：**

```
op_id        — 本次命令/HTTP 请求生成的关联 ID（UUID）
parent_op    — 父操作 ID（如 clean filter 归属的 sandbox complete）
op_type      — sandbox.create / sandbox.complete / clean / smudge /
               store.put / store.get / prune / delete / meta.set / track ...
target       — 操作对象（sandbox_id / path / collection / oid）
git_commit   — 操作时的 HEAD SHA（如有）
oid          — 涉及的大文件 oid（如有）
args         — 参数摘要（脱敏，不含敏感内容）
phases       — [{name, start_ms, end_ms, status, detail}, ...]   ← 阶段级耗时
result       — ok / failed / aborted / dry_run
error        — {code, message}        ← 失败必填，code 有稳定枚举
affected     — [oid / sandbox_id / collection 等被改动对象清单]
start_at / end_at / duration_ms
```

**写入语义：**

- 事件追加写入，单 bucket 串行写，不参与业务事务。
- 长操作**先按阶段发阶段事件**，操作结束时再补一条汇总事件 → 崩溃时可从阶段事件重建"进行到哪一步"。
- 事件写入失败仅累加 `counters` 并输出 debug 级告警，不影响命令退出码。

**埋点清单（与核心操作一一对应）：**

| 操作                         | 事件序列                                                                                      |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `clean`（git add 大文件）       | `clean.start → hash → store.put → pointer.write → clean.ok`                               |
| `smudge`（git checkout 大文件） | `smudge.start → resolve → store.get → write → smudge.ok`                                  |
| `sandbox create`           | `create.start → worktree.add → input.restore×n → index.record → create.ok`                |
| `sandbox complete`         | `complete.start → output.hash×n → store.put×n → pointer.add → index.record → complete.ok` |
| `prune`                    | `prune.start → dry_run.scan → collect.eligible → delete×n → index.update → prune.ok`      |
| `delete --purge`           | `delete.start → ref.check → unlink×n → index.update → delete.ok`                          |
| 后端请求                       | `store.req`（backend, method, path, duration_ms, status_code, retry_count）                 |
| 共享副本被改写                    | `store.dirty_shared`（path, old_oid, new_oid, affected_refs, 警告文案）                         |

### 9.3 结构化日志（Structured Logging）

- **格式**：JSON Lines（每行一个 JSON 事件），默认写到 `.vcfs/logs/vcfs.log`。
- **级别**：`debug / info / warn / error`，由 `VCFS_LOG` 环境变量或 config.toml 控制，默认 `info`。
- **上下文**：每条日志携带 `op_id`、`sandbox_id`、`oid` 字段，支持按关联 ID 检索（grep 即可）。
- **轮转**：按大小（默认 50MB）× 保留份数（默认 5）轮转，日志写满不影响主流程。
- **调试开关**：`VCFS_LOG=debug` 打开阶段级明细；`VCFS_TRACE=1` 额外输出失败现场（如最近一次读到的文件 hash、异常路径），默认关闭以防敏感信息入日志。

### 9.4 操作追踪

```bash
$ vcfs trace <op_id>                      # 一次操作的完整阶段时间线
$ vcfs events --sandbox <sandbox_id>      # 该沙箱的全部事件
$ vcfs events --oid <oid>                 # 该文件版本的全部生命周期事件
$ vcfs events --op store.put --status failed # 按类型/结果筛选
```

```text
op 9f3a…c2  sandbox.complete  sandbox/20260806-001  [FAILED]
  ├─ output.hash model.onnx    0.8s   ok
  ├─ output.hash metrics.json  0.01s  ok
  ├─ store.put model.onnx (remote) 12s    ok
  ├─ store.put metrics.json (remote) 88s   FAILED  connect timeout
  │     └─ retry 1: 88s  FAILED
  └─ 结论: 后端不可达。索引未写入，可安全重试。
```

`vcfs trace` / `vcfs events` 是**纯只读**查询，不探测后端、不触发主流程副作用。

### 9.5 诊断命令

**`vcfs doctor`** — 健康检查（默认只读，适合日常巡检与出 bug 后第一时间执行）。LFS 式下分两层：客户端本地检查 + 调 `GET /health` 拿 server 侧汇总。

| 检查项                     | 检测内容                                                                                 | 失败影响         |
| ----------------------- | ------------------------------------------------------------------------------------ | ------------ |
| server 连通性              | 客户端调 `GET /health`（含 token 校验）                                                       | 一切功能         |
| server 内部（由 /health 返回） | indexes 四 bolt 可打开、后端可读写、引用完整性、未决操作                                                  | 存取 / 回溯      |
| config（本地）              | 本地 .vcfs/config 可解析、server 地址/token 存在                                               | 客户端功能        |
| 后端连通性                   | 可选 `--check-backend` 探测所选后端（默认跳过避免依赖）                                                | 存取           |
| git filter（本地）          | .gitattributes 与 .git/config 的 filter 配置一致                                           | clean/smudge |
| worktrees（客户端巡检上报）      | 客户端检查本机挂载下 active 沙箱 worktree 是否存在，发现孤儿 worktree 上报 server；server 汇总各客户端上报结果         | sandbox 管理   |
| 引用完整性                   | file_index 期望 oid 存在于 CAS；name_index 指向的 oid 存在（标记为 destroyed 的历史版本豁免此项检查，单独列为 warn） | 回溯 / fetch   |
| 未完成操作                   | oplog 中标记进行中但超时的事件                                                                   | 崩溃恢复         |
| corrupt 对象              | object_index 中 corrupt=true 的 oid 数量及关联引用数                                           | 数据完整性        |

输出统一格式 `[ok / warn / fail] 检查项  说明`；退出码 0 = 全 ok，非 0 = 存在 fail（便于脚本化巡检）。

**`vcfs fsck`** — 一致性检查与修复：

- `--repair`：孤儿 oid 一律清理（从 CAS 删除，不补记——store 与 index 是事务关系，索引未写入即操作未完成）
- 修复前自动备份涉及桶到 `.vcfs/backup/`；修复全过程写 oplog，可 `vcfs trace` 追溯。

**`vcfs events`** — 事件日志查询，见 9.4。

### 9.6 崩溃一致性与恢复

写入顺序约定，保证任意时刻崩溃都能自愈（**全部在 server 内串行执行**，单写者天然无跨进程竞态）：

```
① 写入所选后端（NAS / 远端）   ← 幂等，可重放
② 写 index / sandbox_index     ← 单事务提交
③ 写 oplog 汇总事件            ← 事后追踪
```

| 崩溃点 | 状态 | 恢复动作 |
| --- | --- | --- |
| ① 与 ② 之间 | CAS 有文件但索引无记录（孤儿 oid） | doctor 上报 → `fsck --repair` **一律清理**（从 CAS 删除孤儿对象）——store 与 index 是事务关系，索引没写入即视为操作未完成，不做补记 |
| ② 与 ③ 之间 | 索引已更新但缺汇总事件 | 由 ① 的阶段事件重建"操作实际已完成"，重复 ② 幂等无副作用 |
| ② 进行中 | 索引单事务提交，不存在半写 | 重试即可 |

配套约束：**所有索引写入幂等**（同 oid 重复写返回同值；同 sandbox_id 重复 complete 报"已存在"并提示查看事件）；后端重试事件带 `retry_count`，`doctor` 列出超阈值的未决操作，由人工决定重试或放弃。

### 9.7 可测性设计（Testability）

可测性 = 能**稳定复现**、能**注入故障**、能**断言副作用**。

**确定性：**

- 时钟通过 `time()/now` 接口注入（默认墙钟），测试用固定时间。
- 随机数（如 sandbox_id 后缀）种子可注入。
- 存储后端按接口抽象，测试用内存 stub，不真实联网。

**故障注入（测试/诊断用途）：**

```bash
VCFS_FAIL_STORE_PUT=1       # 模拟后端写入超时
VCFS_FAIL_STORE_GET=1       # 模拟后端读取失败
VCFS_FAIL_DISK_FULL=1       # 模拟磁盘满
vcfs ... --retry 0          # 关闭重试，快速失败以便断言错误路径
```

**测试夹具：**

```bash
vcfs debug make-fixture --sandbox 3 --objects 50   # 临时目录生成沙箱/对象/索引
vcfs debug corrupt --oid <oid> --index-only        # 造"索引有记录但 CAS 缺失"，验证 doctor/fsck
```

**测试金字塔：**

- 单元：过滤逻辑、索引、事件序列化、修剪判定（无 IO）。
- 集成：真实 git 仓库 + 临时 CAS + stub 后端。
- 端到端：`make-fixture → doctor → fsck --repair` 全链路。

### 9.8 对正常功能的影响控制（Zero-Impact 保障）

| 约束      | 实现                                                           |
| ------- | ------------------------------------------------------------ |
| 不阻塞主路径  | 事件/日志写独立文件；不新增锁、不新增网络请求；写失败静默                                |
| 不改变命令语义 | 观测代码不改 clean/smudge 输出、不改索引结构、不影响业务退出码（doctor/fsck 除外）       |
| 性能预算    | clean/smudge 本身 IO 密集，观测仅追加少量结构化字段；`doctor` 全量检查为显式命令，不进日常路径 |
| 存储可控    | oplog 与日志按大小轮转；事件可设采样率 `oplog.sample`（默认 1.0 全量）             |
| 总开关     | `VCFS_OBSERVABILITY=off` 可整体关闭观测写入（极端场景兜底）                   |
| 版本隔离    | 观测代码与业务代码分层，业务改动不引入观测回归（见 9.9）                               |

### 9.9 架构位置

观测层横切现有"功能层"与"数据层"之间，与任何业务模块**松耦合**：

```
┌──────────────────────────────────────────────────────────────┐
│                       观测层（横切、旁路）                      │
│  ┌─────────────┐ ┌─────────────┐ ┌────────────────────────┐  │
│  │ Event Sink  │ │  Logger     │ │  Doctor/Fsck/Trace     │  │
│  │ (oplog.bolt)│ │ (JSON lines)│ │  （只读 + 显式修复）    │  │
│  └─────────────┘ └─────────────┘ └────────────────────────┘  │
│  业务模块只发事件（Emit），不感知接收方实现                        │
└──────────────────────────────────────────────────────────────┘
```

**接口约定：** 每个业务模块仅依赖 `Emit(event)` 接口，由 Event Sink 负责持久化；业务模块**不 import** 日志/存储实现 → 可单测、可 mock、可替换观测后端。

> **LFS 式下的观测归属：** Event Sink（oplog）与 Logger 跑在 **server**；客户端有本地 JSON 日志（`vcfs.log`）记录本地阶段（hash / filter / worktree），并把阶段事件**随 API 请求附带上报**给 server，与 server 端事件合并到**同一 `op_id`**——保证一次 CLI 命令的完整 trace 仍可在 server 端查全。

### 9.10 故障排查 Playbooks

| 场景                      | 排查路径                                                                | 大概率结论                   |
| ----------------------- | ------------------------------------------------------------------- | ----------------------- |
| `sandbox complete` 写入失败 | `vcfs trace <op_id>` → store.put 阶段 → `vcfs doctor --check-backend` | 后端不可达 / 重试耗尽，索引未写入可安全重试 |
| `smudge` 拉取失败           | trace 的 store.get 阶段 → `vcfs events --oid <oid>`                    | 后端缺失该 oid（未写入或被清理）      |
| `prune` 误删疑云            | `vcfs events --op prune --since <ts>` → affected before/after 清单    | 引用检查漏判（修 ref.check）     |
| 索引与 CAS 不一致             | `vcfs doctor` 确认 orphan/missing → `vcfs fsck --repair`（自动备份）        | 崩溃窗口写入                  |
| 沙箱 worktree 丢失          | `vcfs doctor` worktrees 项 → `vcfs events --sandbox <id>`            | 手动删除 / 未走 VCFS 删除流程     |

---

## 十、实施路线图

### Phase 1: 文件版本 + Git 集成（3-4 周）

```
□ CAS 文件存储（全文件 SHA-256）
□ Storage Backend 接口 + 两实现（NAS / 远端对象存储），初始化时二选一
□ BoltDB 基础索引（object/file/name，含 stat 指纹）
□ **vcfs-server 骨架**（HTTP 服务、/health、token 鉴权）
□ **HTTP API 端点**（sandbox / objects / materialize / meta / collection / prune）
□ Git filter: clean + smudge（客户端调 server API）
□ vcfs status（stat 指纹 + 哈希仲裁修改检测）
□ CLI: init, track, status, log, fetch, diff（全部经 server API）
□ Op Log 事件框架 + 结构化日志（首版埋点：clean/smudge/store.put/store.get）
```

### Phase 2: 沙箱管理（4-5 周）

```
□ Sandbox 数据模型 + sandbox_index（server 侧）
□ vcfs sandbox create（客户端建 worktree + 调 /materialize 还原输入）
□ vcfs sandbox complete（/objects/upload + /sandboxes/{id}/complete 捕获输出）
□ 物化（/materialize）：同设备 server 端 link/copy；跨设备客户端中转流式
□ vcfs sandbox create --from（基于历史重建）
□ vcfs sandbox delete / --purge（引用检查）
□ vcfs sandbox list/show/diff
□ CLI: sandbox create/complete/list/show/diff/delete
□ sandbox 全流程埋点 + vcfs trace + vcfs doctor（worktrees / 引用完整性 / 崩溃一致性）
```

### Phase 3: 收集箱 + 看板（3-4 周）

```
□ Collection 数据模型 + collection_index
□ vcfs collection create/search/add/show/diff
□ vcfs sandbox dashboard
□ 输出指标自动提取到元数据
□ collection/dashboard 事件埋点
```

### Phase 4: 清理 + 元数据（3-4 周）

```
□ Prune 引擎 + 保留策略
□ Collection 引用保护
□ vcfs meta CRUD + search
□ prune/delete 事件 + vcfs fsck --repair + 故障注入开关（VCFS_FAIL_*）
```

### Phase 5: 完善（2-3 周）

```
□ 新输入件自动发现 + 元数据生成
□ Linux 平台兼容性收尾（不承诺 Windows 产品支持）
□ 性能优化
□ 文档
□ vcfs events 查询完善 + 测试夹具（make-fixture / corrupt）+ 排查 Playbooks 固化
```

---

## 十一、共识决策清单

> 本清单是逐分支盘问后达成的**最终共识**，作为设计评审与实施的权威依据。每项决策均已在对应文档版本落地。

### L1 定位与边界（v4.1/v4.9）

| #   | 决策   | 结论                                                                           |
| --- | ---- | ---------------------------------------------------------------------------- |
| 1   | 部署形态 | 早期定为"两套：纯 CLI + CLI+HTTP 共享核心库"；**v5.2 被 LFS 式 client/server 唯一架构取代**（见 #42） |
| 2   | 并发模型 | 并行写可能 → 索引写前抢 `.vcfs/.lock` 进程级文件锁                                           |
| 3   | 用户模型 | 团队共享；`owner` / `approved_by` 为记录字段，不强制                                       |
| 4   | 平台   | **仅 Linux**；Windows 仅开发调试，不承诺产品支持                                            |
| 5   | 锁功能  | **彻底移除**（各改各的对版工作流不需要）                                                       |

### L2 存储与核心（v4.2）

| #   | 决策     | 结论                                                         |
| --- | ------ | ---------------------------------------------------------- |
| 6   | CAS 粒度 | 全文件 SHA-256，不分块不压缩（无几十 GB 文件）                              |
| 7   | 存储后端   | **单一可插拔**：`NASBackend` 或 `RemoteBackend`，初始化二选一，不支持双写/切换   |
| 8   | 修改检测   | **stat 指纹 + SHA-256 哈希仲裁**（ctime 不可伪造 → 不漏检；racy 窗口强制哈希兜底） |

### L3 Git 集成（v4.3）

| #   | 决策         | 结论                                      |
| --- | ---------- | --------------------------------------- |
| 9   | 指针文件       | **自定义格式**（仅 version 行不同）                |
| 10  | smudge     | 工作目录文件已修改 → **警告并拒绝覆盖**                 |
| 11  | filter     | `required = true`（失败即失败，不写坏内容进 Git）     |
| 12  | 索引隔离       | 沙箱记录加 `sandbox/<id>/` 前缀，防跨 worktree 撞车 |
| 13  | sandbox_id | 调用方下发；未下发自动生成（CLI `--id`）               |

### L4 沙箱（v4.4/v4.9）

| #   | 决策          | 结论                                                                                                                |
| --- | ----------- | ----------------------------------------------------------------------------------------------------------------- |
| 14  | worktree 位置 | 仓库内 NAS 上（任务机已挂载）                                                                                                 |
| 15  | 完成后去留       | **保留**在盘，可查看/重跑/对比                                                                                                |
| 16  | 还原模式        | `--restore copy\|link`，**默认 link**（单物理副本）；link 被原地改写 → `store.dirty_shared` 处置（提醒 + 波及面 + 新版本 + 旧版本标 `destroyed`） |
| 17  | 完成时提交       | **A 强制提交指针文件**：VCFS 只 `git add` 大文件的指针文件并生成完成提交，不触碰任何小文件/脚本/配置的未提交改动（脚本提交由外部流程/用户自行处理）；`git_commit` 记最终 SHA       |

### L5 回溯与删除（v4.5）

| #   | 决策       | 结论                                                                                 |
| --- | -------- | ---------------------------------------------------------------------------------- |
| 18  | fetch 语义 | 物化历史版本到**其所属沙箱**（`--sandbox` 可指定）；worktree 不存在 → 重建**同名普通目录**（不含 git 内容）；不做主工作目录默认 |
| 19  | 引用口径     | 删除保护**只看当前活引用**（其他沙箱 IO、collection、主工作目录）；历史 name_index **不保护**但必须警告               |
| 20  | 删除方式     | **硬删**（无回收站）；dry-run + oplog 凭证                                                    |

### L6 收集箱（v4.6）

| #   | 决策   | 结论                                                            |
| --- | ---- | ------------------------------------------------------------- |
| 21  | 形态   | **元数据清单**（add 记点内 oid，不复制）；`export` 按需物化                      |
| 22  | 版本   | 同名 create 自动 **v1/v2/v3** 递增，`name@v<N>` 引用                   |
| 23  | 冻结   | `collection freeze` 发布冻结，禁 add/remove；冻结版本 deliverables 仍为活引用 |
| 24  | diff | 对比模块清单 + oid + 指标，不对比文件内容                                     |

### L7 清理（v4.7）

| #   | 决策   | 结论                                                      |
| --- | ---- | ------------------------------------------------------- |
| 25  | 仲裁   | **并集**：任一规则命中即保留，全不中才删                                  |
| 26  | 0 值  | `retain_days=0` / `retain_recent_per_file=0` = **规则禁用** |
| 27  | 范围   | prune 只清历史版本；**不删 worktree**                            |
| 28  | 失败语义 | 分批 + oplog + 重试 + `fsck --repair` 兜底；硬删不可恢复             |

### L8 元数据（v4.8）

| #   | 决策   | 结论                                                                |
| --- | ---- | ----------------------------------------------------------------- |
| 29  | 来源命名 | **自动提取裸 key**（`accuracy`）；**手动 `meta set` 带 `manual.` 前缀**（系统自动加） |
| 30  | 绑定   | 文件级元数据绑定**指定版本**（`path@vN`），缺省当前                                  |
| 31  | 搜索   | 只搜文件版本级；`=` `!=` `<` `>` `AND` `OR` 括号；全量扫描过滤                     |

### L10 可维可测（v4.0/各版修订）

| #   | 决策          | 结论                                                               |
| --- | ----------- | ---------------------------------------------------------------- |
| 32  | Op Log      | `op_id` 贯穿；阶段事件 + 汇总事件；崩溃可重建进度                                   |
| 33  | doctor      | 8 项只读健康检查，退出码可脚本化                                                |
| 34  | 崩溃一致性       | ①store → ②index → ③oplog，任意点崩溃可自愈                                |
| 35  | 故障注入        | `VCFS_FAIL_STORE_PUT/GET/DISK_FULL` + `make-fixture` / `corrupt` |
| 36  | Zero-Impact | 旁路观测：独立文件、写失败静默、不改退出码、无新增网络、总开关                                  |

### 审视决议（v5.1）

| #   | 决策               | 结论                                                    |
| --- | ---------------- | ----------------------------------------------------- |
| 37  | 沙箱分支             | 创建时固定，**不做 in-worktree checkout**；link 只在 VCFS 还原路径生效 |
| 38  | 版本链作用域           | 按（前缀,路径）各自独立，**不做全局聚合**；`vcfs log` 显示当前上下文链           |
| 39  | dirty_shared 受害方 | **自动采纳**为新版本并提示，不阻塞、免人工                               |
| 40  | 损坏标记             | dirty_shared 给 oid 打 `corrupt`；link 还原先查标记（懒校验），命中拒绝  |
| 41  | purge 顺序         | ①删 worktree → ②活引用检查 → ③删 store 对象                    |

### 服务端/客户端架构（v5.2，LFS 式）

| #   | 决策      | 结论                                                                                                 |
| --- | ------- | -------------------------------------------------------------------------------------------------- |
| 42  | 部署形态    | **LFS 式 client/server 唯一架构**（取代"纯 CLI / CLI+HTTP"两套表述）；单机模式（server 与 CLI 同机）与分布式模式（server 独立）共享核心库 |
| 43  | 唯一写者    | **server 拥有全部索引/store/oplog 与功能逻辑**；客户端只做文件访问、hash/指纹采集、git filter、worktree 创建                     |
| 44  | 性能      | 任务运行期 IO 不经 server（直接 NAS）；同设备还原 link ≈0 成本；跨设备流式 + link 失效                                        |
| 45  | 物化      | `/materialize`：同设备 server 端 link/copy；跨设备客户端中转流式                                                   |
| 46  | HTTP 鉴权 | **仅管理员操作需鉴权**（purge / prune / collection delete / fsck --repair / auth issue）；其余操作（创建/完成沙箱、上传下载、物化、元数据、收集箱日常、查询）匿名可用；删除/清理强制管理员 token。**v5.4 修订见 E1**                                  |
| 47  | 依赖      | CLI 强依赖 server 在线（server 挂 → vcfs 全不可用，接受）；与 `required=true` 一致                                    |
| 48  | 写互斥     | 单写者 → 跨机 flock 问题消失，退化为 server 进程内锁；仅多 server 实例时需外部互斥                                             |

### 设计评审修订决议（2026-08-10）

| #   | 决策 | 结论 |
| --- | --- | --- |
| D1  | 资源 owner 授权 | sandbox / collection / 版本元数据记录 `creator`；写操作（complete / meta 写 / collection add / 非 admin delete）仅 owner 或 admin，他人只读；owner 可转移（admin）。**修订 #3**（**v5.4 已取消强制授权，见 E1**；`creator` 保留为审计字段） |
| D2  | prune 的 git 数据来源 | 客户端 `vcfs report-refs` 上报分支 / tag / HEAD commit 快照；prune 基于快照判定，仍在 server 执行。**修订 #25** |
| D3  | 部署单元 | **一 server 一 repo**：一个 server 实例服务一个仓库；索引无 repo 命名空间，禁止多仓库共用 |
| D4  | smudge 拒绝语义 | 拒绝 = **非零退出** + stderr 提示；**禁止空输出 + 退出码 0**（否则 git 写空内容清空用户修改）。**修订 #10** |
| D5  | dirty_shared 归档 | 污染内容 `rename(cas/<旧oid>, cas/<新oid>)` 重新归档；新 oid 写 location、旧 oid 标 corrupt。**修订 #16** |
| D6  | corrupt 拦截入口 | 下沉到 `GET /objects/{oid}` 统一返回 409 `VCFS_CORRUPT_OBJECT`，覆盖 smudge / copy / fetch / export。**修订 #40** |
| D7  | 共享 oid 校验 | `refcount≥2` 的 oid：link 还原先查 ctime 与上次校验时间，不一致强制哈希；doctor 列长期未校验项 |
| D8  | git 写操作禁令扩展 | 新增 restore / `checkout --` / `reset --hard` / stash / `add <大文件>` / `commit -a` 禁令；smudge 对 `nlink>1` 目标先拆链（COW）再放行。**修订 #37** |
| D9  | clean 幂等 | 上传前 `HEAD /objects/{oid}`，已存在则跳过上传 |
| D10 | fsck 内容校验 | 默认抽样、`--verify-content` 全量；哈希不符标 corrupt，`--repair` 删除并处理引用 |
| D11 | 读端点默认收紧 | `auth_read` 默认 true；`GET /health` 免 token。**修订 #46**（**v5.4 已取消：读端点默认匿名开放，见 E1**） |
| D12 | 入参校验 | sandbox_id 白名单 / 长度限制；路径 Clean 后限沙箱根内；index key 防 `..`；失败 400 + 错误码 |
| D13 | 上传校验 + 配额 | server 边收边算哈希比对；`[limits]` 单对象 / 仓库 / 用户配额 |
| D14 | token 生命周期 | 首启一次性 bootstrap token；token 带 `exp`（默认 30 天）；revoke 即时生效；config.toml 0600（**v5.4：token 仅用于管理员操作**） |
| D15 | oid 引用计数 | object_index.refcount，与索引写同事务；prune / purge 依计数判定 |
| D16 | link 模式约束 | 仅 NASBackend + 同文件系统成立；否则降级 copy 并记录实际模式；RemoteBackend 下 link 告警降级。**修订 #16 / #44** |
| D17 | filter 前缀上下文 | `git rev-parse --git-dir` 判定 worktree → `sandbox/<id>/` 前缀 |
| D18 | complete 提交范围 | 强制 `git commit --only <指针路径>`。**修订 #17** |
| D19 | sandbox_id 唯一 | 全局唯一、删除后不复用；create 冲突拒绝；自动 id 加随机后缀 |
| D20 | ctime 粒度兜底 | racy 窗口强制哈希扩展到 ctime。**修订 #8** |

---

## 十二、设计评审修订（2026-08-10）

> 本节是 2026-08-10 对 v5.2 文档的一次**系统性设计评审**的修订记录，为权威修订依据。**正文各章节保持原文不动**；[十一、共识决策清单](#十一共识决策清单)已同步新增"设计评审修订决议（2026-08-10）"条目（D1–D20）。

### 12.1 设计决策对齐

**D1 资源 owner 授权模型。** 在 admin/user 两级之外引入资源 owner：
- sandbox / collection / 文件版本元数据记录 `creator`（沿用 oplog 的 `by:` 落字段）；
- 写操作（`POST /sandboxes/{id}/complete`、meta 写、`POST /collections/{name}@v/items`、非 admin 的 delete）仅 **owner 或 admin** 可执行，其他用户只读；
- owner 可转移（admin 操作）。普通用户仍可创建沙箱、上传下载对象、查询。
- **修订 #3**（owner 从"仅记录字段"升级为强制授权字段）。
- **v5.4 修订（E1）**：随鉴权模型简化为"仅管理员需鉴权"，owner 强制授权取消——`creator` 保留为审计字段，写操作不再做 owner 校验。

**D2 prune 的 git 规则数据来源：客户端 report-refs 上报。**
- `vcfs prune` 前置执行 `vcfs report-refs`：客户端将 `git branch --contains <sha>` / `git tag` / HEAD 的 commit 清单（`main:deadbeef` 等）上报 server，存为 prune refs 快照；
- `keep_branches` / `keep_commits` / `keep_tagged` 基于该快照判定；prune 仍由 server 全权执行。
- **修订 #25**（补充数据来源）。

**D3 一 server 一 repo。** 一个 `vcfs-server` 实例服务一个仓库，索引 bucket 无 repo 命名空间，禁止多仓库共用；多团队多仓库用多 server 实例。

**D4 smudge 拒绝语义钉死（修订 #10）。**
- smudge 检测到目标已修改 → 拒绝覆盖时**必须非零退出** + stderr 明确提示；
- **禁止"空输出 + 退出码 0"**——否则 git 会把空内容写入工作目录，静默清空用户修改；
- 该要求对任何 filter 拒绝路径成立，是 filter 语义底线。

### 12.2 数据完整性修正

**D5 dirty_shared 污染内容重新归档（修订 #16 补充）。**
- dirty 检测时（真实哈希已在仲裁中算出），server 在同一文件系统 `rename(cas/<旧oid>, cas/<新oid>)`——原子且零拷贝；
- object_index：新 oid → 新 location；旧 oid 保留 location 并标 `corrupt=true`；
- 边界：新 oid 已存在则直接复用（只删被污染文件）；RemoteBackend 无 rename → 用 copy-object 到新 key 再删旧 key（dirty 一次性事件，成本可接受）。

**D6 corrupt 拦截下沉到 GET 统一入口（修订 #40 扩展）。**
- server `GET /objects/{oid}` 统一检查 `corrupt`，命中返回 409 + `VCFS_CORRUPT_OBJECT`；
- smudge / copy 还原 / fetch / export 均经 GET，一个入口全覆盖；5.1"link 还原先查标记"的措辞相应改为"所有还原路径统一在 GET 拦截"。

**D7 共享 oid 轻量校验兜底（收敛懒校验窗口）。**
- 单引用 oid 保持懒校验（省 IO）；
- `refcount >= 2` 的共享 oid：每次 link 还原先做轻量检查——比对文件 ctime 与 object_index 记录的最近校验时间，不一致才强制哈希（多数情况仅一次 stat）；
- doctor 新增"长期未校验的高危共享 oid"warn 项。

**D8 git 写操作禁令扩展 + smudge COW 拆链（修订 #37 扩展）。**
- 沙箱内禁令清单扩展：`git restore`、`git checkout --`、`git reset --hard`、`git stash`、`git add <大文件路径>`、`git commit -a` / `git add -A`（涉及大文件路径时）；
- smudge 启动时检测目标 `nlink > 1`（store 硬链接）→ 先 rename 拆链（COW），让 git 写全新 inode，杜绝 O_TRUNC 中途崩溃污染共享对象；
- COW 拆链记录事件 `store.link_split`，更新该文件 `restore_mode` 为 copy，提示"已从 link 降级为 copy"；
- VCFS 自身一切写盘一律 temp + rename。

**D9 clean 幂等（避免重复上传）。**
- clean 上传前先 `HEAD /objects/{oid}` 查 oid 是否已存在，存在则跳过上传，只写指针。

**D10 fsck/doctor 内容抽样校验。**
- fsck 默认抽样校验内容哈希（每 N 抽 1；共享 oid / corrupt 高风险全查），`fsck --verify-content` 显式全量；
- 内容哈希 ≠ oid → 标 corrupt，`--repair` 从 CAS 删除并同步处理引用；
- doctor 增加"内容哈希抽样"warn 项。

### 12.3 安全修正

**D11 读端点默认收紧（修订 #46）。**
- `auth_read` 默认 `true`（读端点也需 token），开放读为显式配置；
- `GET /health` 始终免 token（供 LB / 监控探活）。
- **v5.4 修订（E1）**：`auth_read` 收紧取消，读端点默认匿名开放；`GET /health` 仍免 token。

**D12 入参校验规则（server 所有写端点前置）。**
- sandbox_id：白名单 `[A-Za-z0-9._-]`、长度 ≤64、禁止 `..`；
- 所有路径（materialize 的 input path、fetch / export 目标）：`filepath.Clean` 后必须落在沙箱根 / 目标目录内，拒绝绝对路径与 `..`；
- index key 同样校验，防 `../` 污染前缀；校验失败统一 400 + 错误码。

**D13 上传校验 + 配额。**
- `POST /objects/{oid}/upload` 服务端**边接收边算 SHA-256**，落盘时与 oid 比对，不符 → 丢弃 + 400 `VCFS_OID_MISMATCH`（几乎零额外 IO）；
- `[limits]`：`max_object_size`（默认 100GB）、`max_repo_size`、`max_user_quota`；上传前检查，超限拒绝。

**D14 token 生命周期与引导。**
- server 首启生成一次性 bootstrap token（stdout + `bootstrap.token` 权限 0600），首个 admin 用其调 `/auth/issue`，用完即废；
- token 属性 `{username, role, exp, issued_at}`，默认 30 天（`auth.token_ttl` 可调），过期需重签；`auth revoke` 即时生效；
- 客户端 `.vcfs/config.toml` 权限 0600；文档明示 `.vcfs/` 加入 .gitignore。
- **v5.4 修订（E1）**：token 仅用于管理员操作（普通操作匿名）；`auth issue` 签发的即管理员 token。

### 12.4 架构一致性修正

**D15 oid 引用计数。**
- object_index 增加 `refcount`（当前活引用数：active / completed 沙箱 inputs / outputs + collection deliverables + 主工作目录当前 oid）；
- 更新与对应索引写同一事务：sandbox create +1 / complete +1 / delete −1；collection add +1 / delete −1；track / clean 登记 +1；prune / purge −1；
- prune / purge 直接读 refcount（>0 不删，==0 可删），替代临时扫描。

**D16 link 模式约束（修订 #16 / #44）。**
- link 成立条件：**NASBackend + worktree 与 CAS 同文件系统**（server link 前 stat 两侧 dev 号比对）；
- 不成立 → 自动降级 copy，还原输出与记录标注"link 已降级为 copy"，`restore_mode` 记录**实际生效**模式；
- RemoteBackend + `--restore link` → 告警并降级（远端对象存储下 link 无意义）。

**D17 filter 前缀上下文机制。**
- filter 进程用 `git rev-parse --git-dir` 判断是否 worktree（命中 `<主仓库>/.git/worktrees/<id>` 即沙箱）→ 前缀 `sandbox/<id>/`；主仓库用裸路径。

**D18 complete 提交限定范围（修订 #17）。**
- 强制 `git commit --only <指针文件路径...>`，杜绝把用户暂存的小文件卷进完成提交；
- author 身份未配置时用 server 默认身份，`by: username` 落 oplog。

**D19 sandbox_id 不复用。**
- id 全局唯一且删除后不复用：create 时 id 已存在于 sandbox_index（含已删除记录）→ 拒绝并提示换 id；
- 自动生成 id 加随机后缀。

**D20 racy 窗口兜底扩展到 ctime（修订 #8）。**
- 指纹匹配时若 `now − ctime < 粒度窗口`（窗口按后端类型配置，NAS 更大）→ 强制哈希一次，与 mtime 同逻辑。

### 12.5 文档修正（已直接落正文）

- 修正 9.6 崩溃一致性表格格式（原首行缺列分隔、含隐藏控制字符）；`sck` → `fsck`；
- 删除文末 changelog 乱码行残留（`| 17 | ????? ...`）；
- 修正 typo：`cfs diff` → `vcfs diff`（5.1）、`cfs sandbox create` → `vcfs sandbox create`（5.2）、`equired=true` → `required=true`（5.2）、5.2 加粗标记错位；
- 指针文件 spec URL（5.1）为占位符，正式发布前需替换为真实 spec 地址（**待定**）。

### 12.6 鉴权模型修订（v5.4）

> v5.4 依据使用方要求将鉴权模型简化为**仅管理员操作需要鉴权，其余匿名可用**。以下为权威修订依据，§四鉴权段已同步。

| #   | 决策   | 结论 |
| --- | ---- | ------------------------------------------------------------ |
| E1  | 鉴权模型 | **仅管理员操作需鉴权**：`DELETE /sandboxes/{id}?purge=true`、`POST /prune`、`DELETE /collections/{name}@v`、`POST /fsck --repair`、`POST /auth/issue` 要求管理员 token；其余全部操作（创建/完成沙箱、上传下载对象、物化、元数据、收集箱日常、查询、只读诊断）**匿名可用**。**修订 #46 / D1 / D11** |
| E2  | 删除边界 | `DELETE /sandboxes/{id}` 非 purge（仅删记录/worktree、保留文件版本）为普通操作，匿名可用；仅 `?purge=true`（删 store 对象）需管理员 |
| E3  | 普通操作审计 | 管理员操作 oplog 记 `by: <username>`；普通操作 `by` 为缺省值（如 `anonymous` 或客户端上报的来源标识），`creator` 保留为审计字段 |
| E4  | 扩展性 | 未来如需收紧（如开放公网），可复启 token 体系：读端点加 `auth_read`、写端点要求有效 token；当前模型保留该能力 |

**修订联动：**

- **D1**（资源 owner 强制授权）取消：`creator` 保留为审计字段，写操作不再做 owner 校验；
- **D11**（`auth_read` 默认 true）取消：读端点默认匿名开放；`GET /health` 始终免 token；
- **D14**（token 生命周期）保留，但 token 仅用于管理员操作；
- **#46**（HTTP 鉴权）改写为"仅管理员操作需鉴权"。

---

> **文档版本**: v5.4
> **最后更新**: 2026-08-10
> **v5.4 变更**: 鉴权模型简化为**仅管理员操作需鉴权，其余匿名可用**——新增[12.6 鉴权模型修订（v5.4）](#126鉴权模型修订v54)；取消 D1 资源 owner 强制授权（`creator` 保留为审计字段）、取消 D11 `auth_read` 收紧（读端点默认匿名开放）；`DELETE /sandboxes` 非 purge 匿名，purge / prune / collection delete / fsck --repair / auth issue 需管理员；token 仅用于管理员操作。§四鉴权段、§十一 #46/D1/D11/D14 已同步。
> **v5.3 变更**: 设计评审修订（2026-08-10）——新增[十二、设计评审修订](#十二设计评审修订2026-08-10)附录集中记录评审决议；共识决策清单新增"设计评审修订决议"条目（D1–D20）；修正 9.6 崩溃一致性表格、文末 changelog 乱码行与若干 typo。
> **v5.2 变更**: 采用 **LFS 式 client/server 架构**——`vcfs-server` 唯一写者（index/store/oplog/功能逻辑），`vcfs` CLI 客户端（文件访问/git filter/worktree/哈希采集）；定义 HTTP API 端点清单与 **Bearer token 鉴权**（删除/清理强制管理员）；物化 `/materialize`（同设备 server 端 link/copy，跨设备客户端中转流式）；跨机 flock 问题随单写者消失；CLI 强依赖 server。
> **v5.1 变更**: 审视决议——沙箱内分支固定不做 checkout，link 只在 VCFS 还原路径生效；版本链按沙箱各自独立、不做全局聚合；dirty_shared 受害方**自动采纳**为新版本；dirty_shared 给 oid 打 `corrupt` 标记，link 还原先查标记（懒校验）；purge 三步删除顺序（删 worktree → 活引用检查 → 删 store 对象）写入 5.6。
> **v5.0 变更**: 新增[十一、共识决策清单](#十一共识决策清单)——汇总全部 36 项共识决策，作为评审与实施依据。
> **v4.9 变更**: `--restore` 默认值定为 **`link`**（单物理副本优先，`copy` 显式切换）；运行环境明确**仅 Linux**（Windows 仅开发调试，不承诺产品支持），路线图"跨平台适配"相应收窄。
> **v4.8 变更**: 元数据标签来源命名——**自动提取裸 key**、**手动 `meta set` 带 `manual.` 前缀**（系统自动加）；文件级元数据**绑定到指定版本，缺省当前**（`path@vN`）；自动提取文件 pattern 可配置；`meta search` 只搜文件版本级。
> **v4.7 变更**: prune 保留仲裁定为**并集**（任一规则命中即保留，全不中才删）；`retain_days=0` / `retain_recent_per_file=0` 表示规则禁用；prune 只清历史版本、不删 worktree；批量删除分批执行 + oplog + 重试 + fsck 兜底。
> **v4.6 变更**: Collection 定为**元数据清单**（add 记录点内 oid，不复制文件）；同名 create 自动**版本递增**（v1/v2/v3...，`name@v<N>` 引用）；发布可 `freeze` 冻结；新增 `collection export` 按需物化。
> **v4.5 变更**: `vcfs fetch` 语义修正——物化历史版本到**其所属沙箱**（不做主工作目录默认）；worktree 不存在则重建**同名普通目录**（不携带 git 内容）；删除"仍被引用"口径定为实现**只看当前活引用**（历史 name_index 不保护但必须警告）；删除为**硬删**（无回收站）。
> **v4.4 变更**: 新增**还原模式**（`--restore copy|link`，调用方传入）——copy 复制独立副本；link 硬链接单物理副本；link 模式共享副本被原地改写时触发 `store.dirty_shared` 处置（醒目提醒 + 波及面 + 记录新版本 + 旧版本标 `destroyed`）；版本号逐文件递增；改动信息自动兜底。
> **v4.3 变更**: Git 集成确认——指针文件自定义格式、smudge 拒绝覆盖、filter `required=true`；索引 key 按 `sandbox/<id>/` 前缀隔离多个 worktree；新增进程级索引锁 `.vcfs/.lock`；sandbox_id 可由调用方下发（未下发自动生成，CLI 新增 `--id`）。
> **v4.2 变更**: 存储层改为**单一可插拔后端**（NAS / 远端对象存储，初始化时二选一），移除双存储与本地备份概念；修改检测改为 **stat 指纹 + SHA-256 哈希仲裁**（不依赖 mtime，不牺牲精度）。
> **v4.1 变更**: 移除文件锁功能（5.9、locks.bolt、Lock Service、CLI lock/unlock、路线图与可维可测章节的相关引用）。
> **v4.0 变更**: 新增[九、可维可测设计](#九可维可测设计)（Op Log / 结构化日志 / trace / doctor / fsck / 故障注入 / 排查 Playbooks），并同步更新架构、数据模型与实施路线图。
