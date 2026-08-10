# VCFS 外部调用者使用指南（场景化使用说明 + 内部处理逻辑）

> 本文依据 `usegurde.md` 的 8 个版本控制用户旅程场景，描述**外部调用者**在各场景下的使用说明；并在最后单开一章（第十章）详述各场景背后的**内部处理逻辑**。
>
> 权威依据：
> - `vcfs-design.md` **v5.4**（系统设计、共识决策 D1–D20、鉴权模型 E1–E4）
> - `vcfs-api-cli-reference.md` **v2.1**（CLI + HTTP 调用接口规范，区分内/外部调用面）
>
> 读者对象：使用 VCFS 做文件与版本管理的外部调用者——最终用户、自动化脚本、任务调度器、CI，以及需直接集成 HTTP API 的外部系统。

---

## 目录

- [一、外部调用者全景与前置准备](#一外部调用者全景与前置准备)
- [二、场景 1：新加入成员](#二场景-1新加入成员)
- [三、场景 2：日常编辑与任务运行](#三场景-2日常编辑与任务运行)
- [四、场景 3：版本回溯](#四场景-3版本回溯)
- [五、场景 4：版本发布](#五场景-4版本发布)
- [六、场景 5：版本删除](#六场景-5版本删除)
- [七、场景 6：版本清理](#七场景-6版本清理)
- [八、场景 7：元数据管理](#八场景-7元数据管理)
- [九、场景 8：新的输入件发布](#九场景-8新的输入件发布)
- [十、内部处理逻辑（专章）](#十内部处理逻辑专章)
  - [10.1 总体架构与职责划分](#101-总体架构与职责划分)
  - [10.2 通用机制（贯穿所有场景）](#102-通用机制贯穿所有场景)
  - [10.3 各场景内部处理流程详解](#103-各场景内部处理流程详解)
  - [10.4 命令 → HTTP 调用序列总表](#104-命令--http-调用序列总表)
  - [10.5 异常与边界处理](#105-异常与边界处理)

---

## 一、外部调用者全景与前置准备

### 1.1 谁是外部调用者

VCFS 不启动任务、不调度流水线、不编排工作流。它只负责两件事：**准备文件环境**（创建沙箱、还原大文件输入）和**管好产物**（捕获输出、版本、发布、清理）。因此外部调用者是 VCFS 的"驱动器"：

| 外部调用者 | 典型动作 | 主要入口 |
|-----------|---------|---------|
| 最终用户 | 初始化、track、沙箱创建/完成、查看、回溯、发布 | `vcfs` CLI |
| 自动化脚本 / 任务调度器 | 任务前创建沙箱、任务后完成沙箱（捕获输出） | `vcfs` CLI（非交互、固定退出码） |
| CI | 拉取输入、运行构建、发布产物 | `vcfs` CLI |
| 外部系统 | 跳过 CLI 直接集成 | HTTP API（与 CLI 同语义） |
| 管理员（运维） | server 初始化、启动、token 签发/吊销 | `vcfs-server`（本地命令，不走 HTTP） |

### 1.2 前置准备（一次性）

外部调用者上手前，需要由管理员完成一次性的部署与初始化：

**① 部署 `vcfs-server`（管理员）：**

```bash
# 初始化 server 数据目录，存储后端 NAS / 远端对象存储 二选一，不可切换
vcfs-server init --data /var/lib/vcfs --backend nas

# 启动 HTTP 服务（唯一写者，常驻）。首启输出一次性 bootstrap token
vcfs-server serve --addr :8080

# 用 bootstrap token 签发管理员 token（仅管理员操作需要）
vcfs-server auth issue <username>
```

> 部署形态两种：**单机模式**（server 与 CLI 同机，`http://127.0.0.1:<port>`）适合单人/开发；**分布式模式**（server 独立部署，客户端经 LAN 调用）适合团队。两者核心库一致。**一 server 一 repo**（D3）：一个 server 实例只服务一个仓库。

**② 客户端初始化（每位成员）：**

```bash
# 安装 vcfs（部署产物）
$ vcfs --version

# 初始化 .vcfs/（config.toml 记录 server 地址、token；加入 .gitignore）
$ vcfs init --server http://<server-addr>:8080 [--token <admin-token>]

# 声明哪些大文件扩展名由 VCFS 管理（写入 .gitattributes 与 git filter 配置）
$ vcfs track "*.onnx" "*.csv" "*.bin" "*.parquet"
```

### 1.3 鉴权模型（v5.4，外部调用者须知）

| 操作类别 | 是否需要鉴权 |
|---------|-------------|
| **普通操作**：创建/完成沙箱、上传/下载对象、物化、元数据读写、收集箱日常（create/add/freeze/export）、全部查询与对比、`sandbox delete`（非 purge） | **否（匿名可用）** |
| **管理员操作**：`sandbox delete --purge`、`prune`、`collection delete`、`fsck --repair`、`auth issue` | **是（需管理员 token）** |

> 含义：绝大多数日常场景（创建沙箱、完成任务、查看、回溯、发布组装、添加元数据）**不需要任何 token**，可直接使用；只有破坏性或治理性操作（删大文件、清理、删收集箱、修复）才需要管理员 token。

### 1.4 三个重要的通用约束

1. **CLI 强依赖 server 在线**：所有命令最终都经 HTTP 调 server；server 挂 → `vcfs` 全不可用。
2. **沙箱内分支固定**：沙箱内**禁止** `git checkout / switch / rebase / cherry-pick / restore / reset --hard / stash / add <大文件> / commit -a` 等会触发 smudge 的 git 写操作（D8）。要换版本/换分支，必须新建沙箱。
3. **删除/清理均为硬删**：无回收站；`--dry-run` 清单 + oplog 记录是唯一的"已删凭证"。

---

## 二、场景 1：新加入成员

**场景目标**：新成员安装客户端、建立个人基线分支、初始化仓库、确认仓库状态，具备开工条件。

### 2.1 外部调用者操作步骤

```bash
# ① 安装（部署产物）
$ vcfs --version

# ② 创建个人基线分支（git 操作，VCFS 记录分支环境，不干涉分支策略）
$ git clone git@company.com:project/repo.git
$ cd repo
$ git checkout -b alice-baseline

# ③ 初始化 VCFS（写 .vcfs/，记录 server 地址）
$ vcfs init --server http://<server-addr>:8080

# ④ 查看仓库状态（确认大文件追踪与改动情况）
$ vcfs status

  Tracked files: 47
    ✓ Unchanged: 47
    ✗ Modified:   0
```

### 2.2 外部调用者注意事项

- `vcfs init` 只写本地 `.vcfs/` 配置并验证 server 连通；**不会**上传或改动任何仓库内容。
- `vcfs track` 在仓库级完成一次后，filter 配置随 `.gitattributes` 进 Git，新成员 clone 后自动生效。
- `vcfs status` 的退出码：0 = 检测完成（**改动存在与否不反映在退出码**）；非 0 = 检测失败（如 server 不可达）。
- 个人基线分支是普通 Git 分支；沙箱的隔离空间（worktree）在场景 2 创建任务沙箱时按需生成。

### 2.3 对应内部处理（详见 10.3.1）

`vcfs init` → 写本地配置 + `GET /health` 验证连通；`vcfs status` → `GET /index/files` 拉取指纹 → 本地 stat 快速比对（快速路径不读文件）。

---

## 三、场景 2：日常编辑与任务运行

**场景目标**：编辑 task flow 与 config，创建运行沙箱（保证所有输入可用），启动并运行任务；任务完成后把输出文件入库；查看看板、比较不同 task flow 下的结果差异。

### 3.1 步骤 1：编辑 task flow 与 config

在主工作目录或直接在新沙箱中编辑小文件（脚本、配置），用 Git 正常管理：

```bash
$ vim flows/train.py configs/exp1.yaml        # 编辑
$ git add configs/exp1.yaml                    # 小文件走 Git，不经 VCFS
$ git commit -m "调整 learning_rate"
```

> 注意：大文件（被 `vcfs track` 管理的扩展名）**不能**用 `git add <大文件>` 直接加——clean filter 会接管（见场景 8）；沙箱内也禁止该操作（D8）。

### 3.2 步骤 2：创建运行沙箱（启动任务前）

```bash
$ vcfs sandbox create \
    --id task-train-20260810-01 \      # 调用方下发 id（可选，省略自动生成）
    --restore link \                    # link 单物理副本零拷贝（只读复用）；任务会改写输入用 copy
    --inputs "dataset=data/dataset.csv" \
    --message "实验: 基线训练"

  ✓ Sandbox created: sandbox/task-train-20260810-01
  ✓ Path: .vcfs/sandboxes/task-train-20260810-01/
  ✓ Inputs restored (link: 单物理副本, 零拷贝):
      data/dataset.csv → oid:abc123 (500 MB, from store)

  Sandbox ready. VCFS has no further involvement until completion.
```

**外部调用者须知：**

- **返回的沙箱路径即任务的运行环境**。worktree 中已含全部小文件（脚本、配置）+ 已还原的大文件输入。此后直到任务完成，VCFS 不参与。
- `--inputs "name=路径"` 支持多个输入，逗号分隔；路径为沙箱内相对路径。
- **还原模式**：默认 `link`（硬链接单物理副本，省磁盘、零拷贝，适合只读复用）；`--restore copy`（复制独立副本，适合任务会改写输入）。link 模式还原的输入**被原地改写会波及所有共享该 oid 的对象**（见 10.5 dirty_shared 处置）。
- 输入文件必须已被 `vcfs track` 追踪（否则报错，先 track 再创建）。
- **沙箱内禁止触发 smudge 的 git 写操作**（见 1.4）；换配置版本 → 新建沙箱。

### 3.3 步骤 3：在沙箱中运行任务

```bash
$ cd .vcfs/sandboxes/task-train-20260810-01/
$ python flows/train.py --config configs/exp1.yaml    # 使用已还原的输入
$ ls output/
  model.onnx  metrics.json                            # 任务产出
```

- 任务运行期 IO **不经 server**（大文件直接访问 NAS 副本），性能不受影响。
- 沙箱内的小文件改动（如调 config）按正常 Git 提交；VCFS 的 complete 提交**不会**触碰这些未提交改动（见下）。

### 3.4 步骤 4：任务完成，捕获输出（被 VCFS 调回）

```bash
$ vcfs sandbox complete sandbox/task-train-20260810-01 \
    --outputs "model=output/model.onnx, metrics=output/metrics.json"

  ✓ Sandbox sandbox/task-train-20260810-01 completed.
  Outputs captured:
    output/model.onnx    → oid: sha256:def456  (2.1 GB)  → VCFS
    output/metrics.json  → oid: sha256:789abc  (1.2 KB)  → VCFS
  Git in sandbox: sandbox@commit_xyz
```

**外部调用者须知：**

- 输出的 `name=路径` 由调用方命名；大文件内容进入 CAS，沙箱中自动生成指针文件的完成提交。
- VCFS **只提交大文件指针文件**（`git commit --only <指针>`，D18），不会把沙箱里未提交的小文件/脚本/配置卷进完成提交——脚本提交由外部流程/用户自行处理。
- 重复 complete 同一沙箱 → 409 拒绝（`VCFS_ALREADY_COMPLETED`）。
- 本操作**无需鉴权**。

### 3.5 步骤 5：查看看板、比较不同 task flow 的差异

```bash
# 看板总览（指标列来自输出文件自动提取的元数据，如 accuracy/loss）
$ vcfs sandbox dashboard

  Recent sandboxes:
  ┌──────────────────┬──────────┬──────────┬──────────┐
  │ Sandbox          │ Input    │ Accuracy │ Loss     │
  ├──────────────────┼──────────┼──────────┼──────────┤
  │ task-train-...01 │ ds       │ 0.945    │ 0.123    │
  │ 20260806-002     │ ds       │ 0.951    │ 0.102    │
  └──────────────────┴──────────┴──────────┴──────────┘

# 比较两个沙箱（配置 diff、输入 oid、输出 oid + 指标）
$ vcfs sandbox diff sandbox/task-train-20260810-01 sandbox/20260806-002

  Comparing ...:
  Config diff (from Git):
    configs/exp1.yaml: learning_rate: 0.001 → 0.0005 ...
  Inputs:   data/dataset.csv: oid:abc123 → oid:abc123 (unchanged)
  Outputs:  output/model.onnx: oid:def456 → oid:xyz111
            accuracy:  0.945 → 0.951 (+0.006)
```

**须知**：`sandbox diff` / `collection diff` **只对比元数据**（oid、size、时间、指标、手动 KV），不逐字节对比文件内容——oid 不同即内容不同。`dashboard` 可配置展示哪些指标列。

---

## 四、场景 3：版本回溯

**场景目标**：多次尝试后，觉得某个历史版本的配置/结果最好，想基于它重新开始；或把某个历史版本物化出来对比。

### 4.1 步骤 1：查看版本历史

```bash
# 沙箱历史（找到"配置最好"的那个）
$ vcfs sandbox list --status completed

  SANDBOX               STATUS     CREATED      INPUTS  OUTPUTS
  sandbox/20260806-003   completed  Aug 06 15:00  1       2
  sandbox/20260806-002   completed  Aug 06 12:00  1       2
  sandbox/20260806-001   completed  Aug 06 10:00  1       2   ← 这个配置最好

# 单文件版本链
$ vcfs log output/model.onnx
  v1 ...  v2 ...  v3 ...   （各含 oid、size、commit、时间、by、message、自动指标）
```

### 4.2 步骤 2：基于历史沙箱创建新沙箱（整体回溯）

```bash
$ vcfs sandbox create \
    --from sandbox/20260806-001 \
    --message "基于 #001 的配置重新实验"

  ✓ Sandbox created: sandbox/20260807-001
  ✓ Based on: sandbox/20260806-001 (Git: main@commit_abc)
  ✓ Inputs restored from #001:
      data/dataset.csv → oid:abc123
  ✓ Outputs from #001 available for reference:
      output/model.onnx, output/metrics.json
  Sandbox ready.
```

- 新沙箱复用历史沙箱的 **Git commit + 输入**，历史输出按需还原供参考；新沙箱记录 `parent = 历史沙箱`。

### 4.3 步骤 3：单文件版本回溯（fetch）

```bash
# 目标沙箱 worktree 存在 → 物化进其工作目录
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

**须知**：
- `fetch` 的默认目标是**该版本所属沙箱**（不做主工作目录默认），可用 `--sandbox` 显式指定。
- 版本标 `destroyed`（内容已丢失）时 fetch 拒绝（410 `VCFS_VERSION_DESTROYED`，仅可追溯）。
- fetch **不自动 commit**，是否提交由用户决定。

---

## 五、场景 4：版本发布

**场景目标**：将多个模块的交付件统一组装发布。从不同沙箱的输出中按模块精选交付件，组装为命名发布（Collection），可查看、比较、冻结、导出。

### 5.1 步骤 1：创建收集箱并注明用途

```bash
$ vcfs collection create v1.0.0 --purpose "客户交付版本"
  ✓ v1.0.0@v1 created

# 同名再次创建 → 自动递增版本，不覆盖
$ vcfs collection create v1.0.0 --purpose "客户交付版本(修订)"
  ✓ v1.0.0@v2 created
```

### 5.2 步骤 2：查找所有模块的交付件历史

```bash
$ vcfs collection search
  module/model:
    sandbox/20260806-003 → output/model.onnx  (accuracy: 0.961)
    sandbox/20260806-002 → output/model.onnx  (accuracy: 0.951)
  module/data:
    sandbox/20260806-003 → data/dataset_v2.csv
    sandbox/20260806-001 → data/dataset.csv
  module/viz:
    sandbox/20260805-001 → output/dashboard.html
```

### 5.3 步骤 3：按模块添加交付件

```bash
$ vcfs collection add v1.0.0 \
    --module model \
    --from sandbox/20260806-003 \
    --file output/model.onnx

$ vcfs collection add v1.0.0 \
    --module data \
    --from sandbox/20260806-003 \
    --file data/dataset_v2.csv
```

- Collection 是**元数据清单**（module → oid）：add 时记录**当前 oid 点内快照**，**不复制文件**；导出时按需物化。
- 版本引用用 `name@v<N>` 精确指定，缺省为最新版本。
- 冻结后的收集箱**禁止 add/remove**（409 `VCFS_COLLECTION_FROZEN`）。

### 5.4 步骤 4：查看发布

```bash
$ vcfs collection show v1.0.0@v2
  name: v1.0.0@v2   purpose: 客户交付版本(修订)   frozen: false
  deliverables:
    module/model → output/model.onnx  (oid:def456, from sandbox/20260806-003)
    module/data  → data/dataset_v2.csv (oid:new456, from sandbox/20260806-003)
```

### 5.5 步骤 5：比较发布 / 冻结 / 导出

```bash
$ vcfs collection diff v0.9.0@v1 v1.0.0@v2      # 对比模块清单 + oid + 指标，不对比文件内容

$ vcfs collection freeze v1.0.0@v2              # 发布冻结：禁 add/remove；冻结版本 deliverables 仍是"活引用"（purge 受保护）
$ vcfs collection export v1.0.0@v2 --to /release/ --restore link   # 按需物化导出
```

### 5.6 外部调用者须知

- `collection delete <name>@v` 是**管理员操作**（需管理员 token）；只删元数据清单，**不删文件本体**。
- 冻结版本被引用的 oid 在 `prune`/`purge` 时受保护（refcount 保护）。

---

## 六、场景 5：版本删除

**场景目标**：按 task 删除运行时沙箱（保留版本）；或进一步删除该 task 的大文件版本控制（保留脚本版本）。

### 6.1 方式一：按 task 删除运行时沙箱（保留版本数据）

```bash
$ vcfs sandbox delete sandbox/task-train-20260810-01

  Sandbox .vcfs/sandboxes/task-train-20260810-01 will be deleted.
  Sandbox record and all file versions will be KEPT.
  Proceed? [y/N] y
  ✓ Sandbox deleted. Record and versions retained.
```

- 只删 worktree 目录；沙箱记录和所有大文件版本**保留**，之后仍可 `fetch` 回溯。
- **无需鉴权**（普通操作）。

### 6.2 方式二：按 task 删除版本控制（删大文件，保留脚本）

```bash
$ vcfs sandbox delete sandbox/task-train-20260810-01 --purge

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

**外部调用者须知：**

- purge = 删 worktree + 从所选后端删除**该沙箱独有**的大文件 + **保留** Git 中脚本/配置版本 + 记录标记为 purged。
- **仍被引用的文件不删**（活引用 = 其他沙箱 inputs/outputs、collection deliverables、主工作目录当前文件）。只要还有一个活引用，store 对象（含 link 共享的物理文件）就不删。
- **需要管理员 token**（删 store 对象属管理员操作）。
- 删除是**硬删**，无回收站；`--dry-run` 先看影响面再确认。

---

## 七、场景 6：版本清理

**场景目标**：项目结束或存储膨胀时，由用户配置保留策略，预览后批量清理历史版本。

### 7.1 步骤 1：配置保留策略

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

> 语义：**并集仲裁**——任何一条规则命中即**保留**；只有所有规则都不命中的版本才是删除候选。`retain_recent_per_file = 0` / `retain_days = 0` 表示该规则**禁用**。

### 7.2 步骤 2：预览清理

```bash
$ vcfs prune --dry-run
  Candidates: 42  objects, 10.7 GB reclaimable
  Protected by: collection 15 | active_sandbox 8 | branch 3
```

### 7.3 步骤 3：执行清理

```bash
$ vcfs prune --confirm
  Deleted: 40, Failed: 2 (will be reported; run fsck --repair for reconciliation)
```

**外部调用者须知：**

- **管理员操作**（需管理员 token）。
- prune **只清历史版本**（未被任何当前活引用覆盖的 oid）；**不删 worktree 目录**（由 `sandbox delete` 负责）。
- **危险组合警示**：若 `retain_recent_per_file=0` 且 `retain_days=0` 且无任何分支/commit/collection/tag 命中，则所有历史版本都会被硬删——此时即使已传 `--confirm` 也**强制二次确认**。建议始终保留至少一条规则（如 `retain_recent_per_file = 3`）作安全底线。
- 分批删除，每批结果写 oplog（已删/失败分列）；失败 oid 重试；最终仍失败 → 命令报错但已删不回滚、失败保留，`fsck --repair` 兜底对账。
- 硬删不可恢复；dry-run 清单 + oplog 是唯一"已删凭证"。

---

## 八、场景 7：元数据管理

**场景目标**：为大文件版本、沙箱、收集箱添加自定义 KV 元数据，并支持查看与搜索。

### 8.1 添加元数据

```bash
# 文件版本级（可指定 @vN 绑定某版本，缺省绑定当前版本）
$ vcfs meta set output/model.onnx@v3 \
    framework "pytorch" \
    note "最终版"
  # → 存为 manual.framework、manual.note（系统自动加 manual. 前缀）

# Sandbox 级
$ vcfs sandbox meta set sandbox/20260806-003 \
    experiment "hyperparameter-search"

# Collection 级
$ vcfs collection meta set v1.0.0 \
    approved_by "项目经理"
```

### 8.2 查看和搜索

```bash
$ vcfs meta get output/model.onnx@v3
  # 自动（accuracy/loss 等，裸 key）+ 手动（manual.*）KV

$ vcfs meta search --where "accuracy>0.95 AND manual.framework=pytorch"
  # 只搜文件版本级；支持 = != < > AND OR 括号

$ vcfs meta fields
  # 列出可用/已用字段
```

**外部调用者须知：**

- **key 命名规则**：自动提取（complete 时从命中的 `*metrics*.json` 等输出读扁平 KV）= 裸 key（`accuracy`）；手动 `meta set` = 系统自动加 `manual.` 前缀（`manual.framework`）。自动的 `accuracy` 与手动的 `manual.accuracy` 天然不同 key，同名不冲突。
- 文件级元数据**绑定到指定版本**（`path@vN`），缺省当前版本——历史版本可以单独打标（如"有 bug"）。
- 删除元数据只能删 `manual.` 前缀项；删自动提取的裸 key → 403。
- 自动提取文件的 pattern 可配置：`[metadata.auto_extract] patterns = ["*metrics*.json", "*result*.json"]`。

---

## 九、场景 8：新的输入件发布

**场景目标**：发现新的输入大文件（如新的传感器数据），纳入版本控制、生成元数据、确认可见。

### 9.1 步骤 1：发现新文件并添加到版本控制

```bash
# 方式 A：按 glob 追加追踪规则
$ vcfs track "*.parquet"

# 方式 B：扫描目录，自动发现并登记未追踪的大文件（推荐用于新输入件）
$ vcfs track --discover ./new_data/
  Discovered & tracked: new_data/sensor_082023.csv (200 MB)

# 之后正常 git add + commit（大文件经 clean filter 上传 CAS，Git 只存指针）
$ git add new_data/
$ git commit -m "添加传感器数据"
```

### 9.2 步骤 2：生成元数据

```bash
$ vcfs meta set new_data/sensor_082023.csv \
    source "sensor-03" \
    date_range "2023-08-01 ~ 2023-08-31"
  # → manual.source、manual.date_range
```

### 9.3 步骤 3：查看新文件

```bash
$ vcfs status
  Newly tracked: new_data/sensor_082023.csv (200 MB)
```

**外部调用者须知**：

- `--discover` 内部逐个走 clean 登记流程：本地 SHA-256 → HEAD 幂等检查（D9）→ 上传 CAS → 登记索引（新版本 + 指纹 + refcount+1）。
- 新输入件纳入版本控制后，即可在场景 2 的 `sandbox create --inputs "name=路径"` 中被引用为任务输入。

---

## 十、内部处理逻辑（专章）

> 本章从"外部调用者执行一条命令后，客户端与 server 内部到底做了什么"的视角展开。外部调用者通常无需关心细节，但当**排查问题、评估性能/安全边界、或直接集成 HTTP API** 时，本章是权威参考。

### 10.1 总体架构与职责划分

VCFS 是 **LFS 式 client/server 唯一架构**：`vcfs-server` 是**唯一写者**（拥有全部索引 / store / oplog / 功能逻辑），`vcfs` CLI 是**瘦客户端**（只做文件访问、hash/指纹采集、git filter、worktree 创建）。

```
                    入口层
  vcfs-server（唯一写者·常驻） ◄── HTTP ──► vcfs CLI（客户端）
        │                                 clean/smudge/status/...
  功能层（server）：Sandbox/Collection Manager · 对比看板 · Prune · Metadata · 修改检测仲裁
        │
  数据层（server 所有）：CAS 文件存储 · BoltDB 索引（index/sandbox/collection/oplog）· Git 集成（指针解析）
        │
  存储层（server 后端）：Storage Backend（NAS / 远端对象存储，初始化二选一）
                         物化：同设备 server 端 link/copy；跨设备客户端中转流式
```

| 职责 | 运行位置 |
|------|---------|
| 工作目录/沙箱文件访问、算 hash、算 stat 指纹 | **客户端** |
| git filter（clean/smudge）、git worktree 创建 | **客户端** |
| 大文件还原/捕获落地（同设备物化 / 跨设备中转流式） | server 端物化 + 客户端配合 |
| 全部索引（index/sandbox/collection/oplog）、store、元数据、功能层逻辑 | **server（唯一写者）** |
| 鉴权 | **server** |

**关键推论（外部调用者应理解）：**
- 所有数据写入必须经 server；客户端不直接读写索引。
- 任务运行期 IO **不经 server**（工作目录大文件直接访问 NAS 副本），性能不受 server 拖累。
- CLI 强依赖 server 在线（server 挂 → `vcfs` 全不可用，接受此约束）。

### 10.2 通用机制（贯穿所有场景）

#### 10.2.1 指针文件与 git filter

Git 中存**指针文件**（约 150B），大文件实际内容在 CAS：

```
version https://vcfs.github.com/spec/v1
oid sha256:abc123def456...
size 2147483648
```

- **clean**（`git add` 大文件时）：stdin 大文件 → stdout 指针文件。内部：算 SHA-256 → `HEAD /objects/{oid}`（幂等，已存在跳过上传，D9）→ `POST /objects/{oid}/upload` → `POST /index/register` → 写指针。
- **smudge**（`git checkout` 大文件时）：stdin 指针 → stdout 完整文件。内部：解析 oid → **COW 拆链**（目标 `nlink>1` 先 rename 拆链写全新 inode，记录 `store.link_split` 并降级 copy，D8）→ 工作目录已修改则**拒绝覆盖**（非零退出 + stderr，严禁空输出+退出码 0，D4）→ `GET /objects/{oid}`（corrupt → 409）→ 输出内容，一切写盘 temp + rename。

#### 10.2.2 修改检测（stat 指纹 + 哈希仲裁）

为每个追踪文件持久化指纹 `(size, mtime, ctime, inode, known_oid)`：

- 指纹**全部匹配** → 判定未变，**不读文件**（快速路径）；
- 任一失配 → 读文件算 SHA-256 **仲裁**，刷新指纹/oid；
- **racy 窗口兜底（D20）**：指纹匹配但 `now − mtime/ctime` 落回一个粒度窗口内 → 即使匹配也**强制哈希一次**，杜绝同粒度内改写漏检（Linux 上内容写入必然更新 ctime，且 ctime 无法被用户伪造 → 不漏检）。

#### 10.2.3 还原模式与 dirty_shared / corrupt

- 还原模式 `link`（默认，硬链接单物理副本，仅 NASBackend + 同文件系统成立，否则**自动降级 copy** 并记录实际模式，D16）/ `copy`（独立副本）。
- **共享副本被原地改写（dirty_shared）**：检测到 link 还原文件内容被改写 → 提醒 + 记 oplog `store.dirty_shared` + 给旧 oid 打 `corrupt` 损坏标记 + 污染内容 `rename` 重新归档为新 oid（D5）+ 受害方自动采纳为新版本。此后任何还原路径（smudge/copy/fetch/export）统一在 `GET /objects/{oid}` 拦截，命中 corrupt → 409 `VCFS_CORRUPT_OBJECT`（D6）。详见 10.5.1。

#### 10.2.4 refcount 引用计数（D15）

`object_index` 维护每个 oid 的当前活引用数，与对应索引写**同一事务**：

- `+1`：sandbox create（inputs）/ complete（outputs）/ collection add / track / clean 登记 / index register；
- `−1`：sandbox delete / collection delete / prune / purge；
- prune / purge 直接读 refcount：`>0` 不删，`==0` 才可删。

#### 10.2.5 崩溃一致性写序（server 内串行）

写入顺序固定：**① 后端（幂等可重放）→ ② 索引（单事务提交）→ ③ oplog（事后追踪）**。任意点崩溃可自愈：

| 崩溃点 | 状态 | 恢复 |
|--------|------|------|
| ① 与 ② 之间 | CAS 有文件、索引无记录（孤儿 oid） | doctor 上报 → `fsck --repair` 一律清理（不补记） |
| ② 与 ③ 之间 | 索引已更新、缺汇总事件 | 由阶段事件重建"操作实际已完成"，重复 ② 幂等无副作用 |
| ② 进行中 | 索引单事务提交，无半写 | 重试即可 |

#### 10.2.6 鉴权边界（server 侧）

管理员操作端点：`DELETE /sandboxes/{id}?purge=true`、`POST /prune`、`DELETE /collections/{name}@v`、`POST /fsck`（repair=true）、`POST /auth/issue`。其余（创建/完成沙箱、对象上传下载、物化、元数据、收集箱日常、查询、只读诊断、非 purge 删除）匿名可用。管理员操作 oplog 记 `by: <username>`；普通操作 `by` 为缺省值（如 `anonymous`）。

### 10.3 各场景内部处理流程详解

#### 10.3.1 场景 1：新成员初始化

**`vcfs init`**：① 创建 `.vcfs/`（config.toml、logs/，权限 0600）→ ② 写 config.toml（server 地址、token、本地配置）→ ③ `.vcfs/` 加入 .gitignore → ④ `GET /health` 验证连通 → ⑤ 成功。server 不可达 → 报错退出 1，本地配置仍保留。

**`vcfs status`**：① `GET /index/files?prefix=<前缀>` 拉取 file_index 指纹 → ② 逐文件本地 stat 采集 `(size, mtime, ctime, inode)` → ③ 全匹配 → 未变，不读文件（快速路径）→ ④ racy 窗口兜底强制哈希（D20）→ ⑤ 失配 → 算 SHA-256 仲裁：同 known_oid → `POST /index/fingerprint`（仅刷新指纹）；异 → `POST /index/register`（登记新版本）+ dirty_shared 检测 → ⑥ 输出分类结果（clean/modified/newly tracked）。

#### 10.3.2 场景 2：沙箱创建与任务完成

**`vcfs sandbox create` 内部（客户端 ↔ server 协作）：**

```
CLI                              server
 │ ① 定 sandbox_id（调用方下发或自动生成+随机后缀，D19；
 │    白名单 [A-Za-z0-9._-] ≤64 禁 ..，D12）
 │ ② 记录环境: git_commit = HEAD sha, git_branch = 当前分支
 │ ③ git worktree add .vcfs/sandboxes/<id> <commit>   ← 客户端 git
 │    （--from 用历史沙箱的 commit）
 │ ④ 解析 inputs 路径 → oid（--from 取父沙箱记录；否则查当前 file_index，
 │    未追踪 → 报错提示先 track）
 │ ⑤ POST /materialize {files:[{path,oid,mode}]}
 │      ────────────────────────────► 查 corrupt(D6) / link 成立条件(D16)/
 │                                       共享 oid 轻量校验(D7)
 │       ◄── 同设备: server 端 link/copy 完成;
 │          跨设备: 返回 stream_files
 │ ⑥ GET /objects/{oid} ×N（跨设备流式写入）──► 流式下行
 │ ⑦ POST /sandboxes {…记录 inputs、restore_mode、creator…}
 │      ────────────────────────────► 校验 id 唯一(D19)/格式(D12)/
 │                                     路径越界(D12)、写 sandbox_index、
 │                                     inputs 各 oid refcount+1(D15)、记 oplog
 │       ◄── 201 {status:active}
 │ ⑧ 返回沙箱路径
```

要点：worktree 创建在客户端；输入还原经 `/materialize`（同设备零拷贝、跨设备流式）；沙箱登记与 refcount 在 server 单事务完成。`POST /materialize` 内部：逐文件查 corrupt → link 成立条件（NASBackend + 同文件系统，stat 两侧 dev 号比对，不成立自动降级 copy）→ 共享 oid（refcount≥2）比对 ctime 与最近校验时间，不一致强制哈希（D7）→ 同设备 server 端 link/copy；跨设备返回 `stream_files` 由客户端 `GET /objects/{oid}` 中转。

**`vcfs sandbox complete` 内部：**

```
CLI                              server
 │ ① 逐输出本地 SHA-256 → oid
 │ ② POST /objects/{oid}/upload ×N ──► 限额检查(D13)、边收边算哈希比对(D13)、
 │                                     写后端、oplog store.put
 │ ③ 沙箱内 git add 仅大文件指针文件（不触碰小文件/脚本/配置未提交改动）
 │ ④ git commit --only <指针路径...> 生成完成提交（D18，author 未配置用
 │    server 默认身份，by 落 oplog）
 │ ⑤ POST /sandboxes/{id}/complete {outputs, final_commit}
 │      ────────────────────────────► 校验 output oid 均在 CAS →
 │                                     更新 sandbox_index(outputs/completed_at) →
 │                                     按 [metadata.auto_extract] patterns 命中输出
 │                                     读扁平 KV 存裸 key 元数据 →
 │                                     标记 completed → 各 oid refcount+1(D15)
 │       ◄── 200 {status:completed, auto_extracted_metadata}
 │ ⑥ 输出
```

要点：上传走 CAS（同设备可经 `/materialize` 让 server 直接取 worktree 路径）；完成提交**只含指针文件**（D18），用户对脚本/配置的未提交改动不受影响；自动提取指标在 server 完成。

**`vcfs sandbox diff` / `dashboard` 内部**：`GET /sandboxes/{id1}`、`/sandboxes/{id2}` + 各自版本元数据；Git 配置 diff 由客户端本地 `git diff` 两个 worktree（若均存在）；`dashboard` = `GET /sandboxes` + `GET /meta/search` 聚合，指标列来自自动提取元数据。**均不对比文件内容**。

#### 10.3.3 场景 3：版本回溯

**`vcfs sandbox create --from <id>` 内部**：① 读历史沙箱的 `git_commit` 与 `inputs` → ② 创建 worktree 基于历史 commit → ③ 还原历史输入（按 restore 模式）→ ④ 可选还原历史输出供参考 → ⑤ 记录新沙箱，`parent = 历史 sandbox_id`。

**`vcfs fetch <file>@vN` 内部**：① `GET /index/versions` 解析 `@vN` → oid（status=destroyed → 拒绝 410）→ ② 确定目标沙箱（由 name_index 前缀 `sandbox/<id>/` 决定，`--sandbox` 可覆盖）→ ③ 目标 worktree 存在 → 物化进工作目录；不存在 → 创建**同名普通目录**（只放文件，无 .git，不可作 git 工作区）→ ④ 按 restore 模式物化（link/copy/stream；corrupt 在 `GET /objects` 统一 409 拦截）→ ⑤ 不自动 commit。

#### 10.3.4 场景 4：版本发布（Collection）

| 操作 | 内部处理 |
|------|---------|
| `collection create <name>` | `POST /collections`：**同名自动递增版本 v1/v2/v3**（不覆盖）；记录 creator |
| `collection search` | `GET /collections/search`：server 按 module 聚合各沙箱输出 + 指标 |
| `collection add <name>@v` | `POST /collections/{name}@v/items`：记录**点内 oid 快照**（module→oid），**不复制文件**；oid 必须在 CAS；**refcount+1**（D15）；已冻结 → 409 |
| `collection show/list/diff` | `GET /collections`：清单/详情/双版本对比（模块清单 + oid + 指标，不对比内容） |
| `collection freeze` | `POST /collections/{name}@v/freeze`：冻结后禁 add/remove；冻结版本 deliverables 仍为**活引用**（refcount 保护，prune/purge 不删） |
| `collection export` | 取清单 → 按需物化：同设备 `POST /materialize`（server 端 link/copy）；跨设备客户端中转流式；corrupt 拦截 |
| `collection delete` | `DELETE /collections/{name}@v`（**管理员**）：只删元数据清单 + refcount−1，**不删文件本体** |

#### 10.3.5 场景 5：版本删除

**`sandbox delete`（非 purge）内部**：① 预检列出影响面（dry-run 必需）→ ② 确认 y/N → ③ 客户端删 worktree → ④ `DELETE /sandboxes/{id}`：删记录、各 oid refcount−1（D15）、**文件版本保留**。

**`sandbox delete --purge` 内部（三步顺序必须遵守，L5#41）：**

```
① 删 worktree（解开该沙箱对 store 对象的硬链接）
② 再做活引用检查（此时该沙箱已不占引用，避免"自己引用自己"误判不可删）
   → refcount 仲裁（D15）：>0 不删、==0 可删
③ 仍无活引用 → 从所选后端删 store 对象
```

- 历史 name_index 记录**不保护** oid——但 dry-run 必须列出"该 oid 还出现在 N 条历史记录中，删除后 `fetch@旧版本` 将失败"。
- 被其他沙箱/collection/主工作目录活引用的 oid **不删**（只警告）。硬删无回收站；oplog 记录 before/after。

#### 10.3.6 场景 6：版本清理（prune）

**`vcfs prune` 内部：**

```
CLI                              server
 │ ① 前置 report-refs：客户端采集 git branch --contains <sha> / git tag /
 │    HEAD commit 快照（main:deadbeef 等）→ POST /refs/report 存为 prune refs 快照（D2）
 │ ② POST /prune {mode:dry-run} ──────► 基于 refs 快照 + [retention] 并集仲裁
 │                                        + refcount 判定（>0 不删）
 │ ③ 输出候选 oid 清单 + 保护来源统计
 │ ④ [危险组合检测]：全规则禁用且无分支/commit/collection/tag 命中
 │    → 即使 confirm 也拒绝，需 force_danger:true 二次确认
 │ ⑤ POST /prune {mode:confirm} ──────► 分批删除，每批结果写 oplog（已删/失败分列）；
 │                                        失败重试；最终失败 → 已删不回滚、失败保留，
 │                                        fsck --repair 兜底对账
```

要点：prune 只清**历史版本**（未被任何当前活引用覆盖的 oid：active 沙箱、保留在盘的 completed 沙箱文件、主工作目录当前文件、collection/frozen 引用）；**不删 worktree**。

#### 10.3.7 场景 7：元数据

- 存储：BoltDB `metadata` bucket，key = `{target_type}:{target_id}:{key}`；target_type ∈ file | sandbox | collection；file 的 target_id = `<前缀>/<path>@vN`（**绑定具体版本**）。
- 写：`PUT /meta/{target_type}/{target_id}/{key}`，body `{"value":...}`；手动 key 系统自动加 `manual.` 前缀；key 校验防 `../`（D12）。
- 读：`GET /meta/{target_type}/{target_id}` 返回全部 KV；`GET /meta/search?where=` 只搜文件版本级，支持 `= != < > AND OR ()`，全量扫描过滤；`GET /meta/fields` 列出字段。
- 自动提取：`complete` 时对命中 `[metadata.auto_extract] patterns` 的输出对象读扁平 KV，存**裸 key**（如 `accuracy`）。

#### 10.3.8 场景 8：新输入件登记

**`vcfs track --discover <dir>` 内部**：① patterns 追加 `.gitattributes`；② 写 `.git/config` 的 `[filter "vcfs"]`（required=true）；③ 扫描目录下未追踪大文件，逐个走 clean 登记：本地 SHA-256 → `HEAD /objects/{oid}`（D9 幂等）→ `POST /objects/{oid}/upload` → `POST /index/register`（name_index 新版本 + file_index 指纹 + **refcount+1**）→ ④ 输出新增追踪清单。后续 `git add new_data/` 时 clean filter 重复走同一登记链路。

**`POST /index/register` 是登记枢纽**：track / clean / status（内容变）/ dirty 采纳 共用——内容变化 → name_index 新版本 + file_index 更新 + refcount+1。

### 10.4 命令 → HTTP 调用序列总表

| CLI 命令 / 阶段 | 内部 HTTP 调用序列 |
|----------------|--------------------|
| `vcfs init` | `GET /health` |
| `vcfs track <file>`（clean 登记） | `HEAD /objects/{oid}` → `POST /objects/{oid}/upload` → `POST /index/register` |
| `vcfs status` | `GET /index/files?prefix=` →（逐失配文件）`POST /index/fingerprint` 或 `POST /index/register` |
| `vcfs log / diff / fetch` | `GET /index/versions` → `GET /meta`；fetch 另 `GET /objects/{oid}`（或 `/materialize`） |
| `clean`（git filter） | `HEAD /objects/{oid}` → `POST /objects/{oid}/upload` → `POST /index/register` |
| `smudge`（git filter） | `GET /objects/{oid}`（409 corrupt 拦截） |
| `sandbox create` | `POST /materialize` ×n → `POST /sandboxes` |
| `sandbox complete` | `POST /objects/{oid}/upload` ×n（或 `/materialize`）→ `POST /sandboxes/{id}/complete` |
| `sandbox list/show/diff/dashboard` | `GET /sandboxes`、`GET /sandboxes/{id}`、`GET /sandboxes/dashboard`、`GET /meta/search` |
| `sandbox delete [--purge]` | `DELETE /sandboxes/{id}[?purge=true]` |
| `collection create/add/show/diff/freeze/export/delete` | `POST /collections`、`POST /collections/{n}@v/items`、`GET /collections`、`POST freeze/export`、`DELETE` |
| `vcfs report-refs` | `POST /refs/report` |
| `prune` | `POST /refs/report` → `POST /prune {mode}` |
| `meta set/get/search/fields` | `PUT /meta`、`GET /meta`、`GET /meta/search`、`GET /meta/fields` |
| `doctor` | `GET /health` + `POST /sandboxes/report-worktrees` |
| `fsck` | `POST /fsck` |
| `events / trace` | `GET /events` |

### 10.5 异常与边界处理

#### 10.5.1 dirty_shared / corrupt 跨端协作

触发：`status` / `complete` / `clean` 检测到指纹失配 → 哈希仲裁 → 内容被改写且原为共享（refcount≥2）：

| 步骤 | 执行方 | 动作 |
|------|--------|------|
| 1 检测 | 客户端 | 指纹失配 → 读文件算 SHA-256 仲裁（racy 窗口含 ctime，D20） |
| 2 上报 | 客户端 | `POST /index/register`（新 oid）触发 server dirty 判定 |
| 3 归档（D5） | server | 同文件系统 `rename(cas/<旧oid>, cas/<新oid>)` 重新归档（原子零拷贝）；新 oid 已存在则只删污染文件；RemoteBackend 用 copy-object + 删旧 |
| 4 索引 | server | object_index：新 oid → 新 location；旧 oid 保留 location 并标 `corrupt=true`；name_index：受害沙箱登记新版本，原版本标 `destroyed`；写事件 `store.dirty_shared` |
| 5 波及面 | server | 列出仍引用旧 oid 的对象（其他沙箱/主工作目录），提示同步受影响 |
| 6 受害方采纳 | client+server | 受害沙箱下次被触碰（非自身修改）→ 自动登记为新版本（沿用当前内容哈希）+ 提示"内容已被共享副本覆盖"，不阻塞不人工 |
| 拦截 | server | `GET /objects/{oid}` 统一查 corrupt → 409 `VCFS_CORRUPT_OBJECT`（D6），覆盖 smudge/copy/fetch/export 全部还原路径 |
| 校验 | server+client | refcount≥2 的共享 oid：link 还原先比 ctime 与最近校验时间，不一致强制哈希（D7） |

> 受害方长期不被触碰时，其 name_index 仍指向旧 oid、显示旧版本号，而物理内容已被改写——这是**正常状态**（link 模式下用户接受"共享副本可能被改写"），被访问时自动采纳即可，无需后台遍历修正。doctor 中 `destroyed` 版本豁免引用完整性检查、`corrupt` 对象单独列项。

#### 10.5.2 上传校验与配额（D13）

`POST /objects/{oid}/upload`：① `[limits]` 检查（`max_object_size` 默认 100GB / `max_repo_size` / `max_user_quota`）超限 → 413 `VCFS_QUOTA_EXCEEDED`；② **边接收边算 SHA-256**，落盘时与 oid 比对，不符 → 丢弃 + 400 `VCFS_OID_MISMATCH`（几乎零额外 IO）；③ 幂等：oid 已存在直接返回；④ 写所选后端；⑤ 记 oplog `store.put`。**上传本身不改变 refcount**——由登记动作（register / complete / add / track）在同一事务内 +1。

#### 10.5.3 入参校验（D12，server 所有写端点前置）

- sandbox_id：白名单 `[A-Za-z0-9._-]`、长度 ≤64、禁止 `..`（`VCFS_BAD_SANDBOX_ID`）；
- 所有路径（materialize 的 input path、fetch/export 目标）：`filepath.Clean` 后必须落在沙箱根/目标目录内，拒绝绝对路径与 `..`（`VCFS_PATH_OUT_OF_ROOT`）；
- index key 同样校验防 `../` 污染前缀；校验失败统一 400 + 错误码。

#### 10.5.4 可维可测兜底（对外部调用者排障有用）

- **`vcfs doctor`**：只读健康检查（server 连通、四 bolt 索引、后端可读写、引用完整性、未决操作、corrupt 对象、共享 oid 长期未校验）；退出码 0=全 ok，非 0=存在 fail，可脚本化巡检。
- **`vcfs fsck [--repair]`**：一致性检查 + 内容哈希抽样校验（`--verify-content` 全量，D10）；哈希≠oid → 标 corrupt；`--repair` 清理孤儿 oid 并同步处理引用，修复前自动备份涉及桶，全过程写 oplog。**repair 为管理员操作**。
- **`vcfs trace <op_id>` / `vcfs events`**：一次操作的全链路阶段时间线 / 按沙箱、oid、op 类型筛选事件——排障时先 trace 定位到具体环节（如 store.put 失败），再 `doctor --check-backend` 确认后端状态。均为纯只读。
- 故障注入（测试/诊断）：`VCFS_FAIL_STORE_PUT=1` / `VCFS_FAIL_STORE_GET=1` / `VCFS_FAIL_DISK_FULL=1`，`--retry 0` 快速失败。

---

## 附录：usegurde.md 场景 → VCFS 功能/命令对照

| usegurde.md 场景 | 对应 VCFS 能力 | 核心命令 |
|-----------------|---------------|---------|
| 旅程 1 新加入成员 | 初始化 + 修改检测 | `vcfs init` / `vcfs track` / `vcfs status` |
| 旅程 2 日常编辑 | 沙箱管理 + 捕获产物 + 看板对比 | `sandbox create` / `sandbox complete` / `sandbox dashboard` / `sandbox diff` |
| 旅程 3 版本回溯 | 历史沙箱重建 + 单文件回溯 | `sandbox create --from` / `fetch` / `log` |
| 旅程 4 版本发布 | 发布收集箱 | `collection create/search/add/show/diff/freeze/export` |
| 旅程 5 版本删除 | 沙箱删除（保留/删版本） | `sandbox delete [--purge]` |
| 旅程 6 版本清理 | 保留策略清理 | `[retention]` 配置 + `prune --dry-run` / `--confirm` / `--stats` |
| 旅程 7 元数据管理 | 三级元数据 CRUD + 搜索 | `meta set/get/search/fields`、`sandbox meta set`、`collection meta set` |
| 旅程 8 新的输入件发布 | 新输入件登记 + 元数据 | `track --discover` / `track`、`meta set`、`status` |

---

> **文档版本**: v1.0
> **最后更新**: 2026-08-10
> **依据**: `vcfs-design.md` v5.4 · `vcfs-api-cli-reference.md` v2.1 · `usegurde.md`
