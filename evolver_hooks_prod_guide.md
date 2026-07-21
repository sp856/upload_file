# evolver_hooks_prod.js 使用指导

## 1. 概述

`evolver_hooks_prod.js` 将 evolver 的 4 个钩子集成到 Claude Agent SDK 中，专为**离线部署**设计。

### 1.1 前置条件

- 项目目录下已有 `.evolver/gep/`（`evolver init` 生成）
- evolver 源码已部署到离线机器（联网打包 → 解包）
- Node.js ≥ 22.12

### 1.2 目录结构

```
/opt/evolver/                          # evolver 离线解包目录
└── node_modules/@evomap/evolver/
    └── src/adapters/scripts/          # ← scriptsDir 指向这里
        ├── _runtimePaths.js
        ├── _memoryFiltering.js
        ├── _lockPaths.js
        ├── evolver-session-start.js
        ├── evolver-task-recall.js
        ├── evolver-signal-detect.js
        └── evolver-session-end.js

/opt/project/                          # 你的 Agent 项目
├── .evolver/
│   ├── workspace-id
│   └── gep/genes.json
├── evolver_hooks_prod.js
└── your-agent.js
```

---

## 2. 配置参数

```javascript
import { buildEvolverHooks } from "./evolver_hooks_prod.js";

const hooks = await buildEvolverHooks({
  projectRoot: "/opt/project",     // 必填：项目根目录（含 .evolver/）
  scriptsDir: "/opt/evolver/...",  // 必填：evolver scripts 目录
  nodeBin:    "/opt/node/bin/node",// 可选：默认 process.execPath
  logLevel:   "info",              // 可选：silent|error|info|debug
  failOpen:   true,                // 可选：出错是否静默降级
});
```

| 参数 | 必填 | 默认值 | 说明 |
|------|:--:|--------|------|
| `projectRoot` | ✅ | — | 含 `.evolver/gep/` 的目录 |
| `scriptsDir` | ✅ | — | evolver 的 `src/adapters/scripts/` 目录 |
| `nodeBin` | | `process.execPath` | Node.js 可执行路径 |
| `logLevel` | | `"info"` | `silent` / `error` / `info` / `debug` |
| `failOpen` | | `true` | 环境异常时静默降级，不阻断 Agent |

---

## 3. 四个钩子

```
会话开始
    ↓
SessionStart ──→ 注入历史记忆
    "Recent 3 outcomes (2 success, 1 failed): ..."
    ↓
你发 prompt
    ↓
UserPromptSubmit ──→ 匹配基因/胶囊，注入策略
    "Matched gene_repair_from_errors. Strategy: ..."
    ↓
Claude 执行任务（Write/Edit 触发下一次）
    ↓
PostToolUse ──→ 检测进化信号
    ↓
...(重复 UserPromptSubmit → PostToolUse)...
    ↓
会话结束
    ↓
Stop ──→ 记录结果到 memory_graph.jsonl
```

| 钩子 | 事件 | 脚本 | 超时 |
|------|------|------|:--:|
| `SessionStart` | 会话开始 | `evolver-session-start.js` | 3s |
| `UserPromptSubmit` | 每次发 prompt | `evolver-task-recall.js` | 5s |
| `PostToolUse` | Write/Edit 后 | `evolver-signal-detect.js` | 2s |
| `Stop` | 会话结束 | `evolver-session-end.js` | 8s |

---

## 4. 使用方式

### 4.1 直接传入 hooks

```javascript
import { buildEvolverHooks } from "./evolver_hooks_prod.js";

const hooks = await buildEvolverHooks({
  projectRoot: "/opt/project",
  scriptsDir: "/opt/evolver/node_modules/@evomap/evolver/src/adapters/scripts",
});

for await (const msg of query({
  prompt: "帮我修这个 setup 违例",
  options: { cwd: "/opt/project", hooks },
})) { ... }
```

### 4.2 便捷包装

```javascript
import { withEvolver } from "./evolver_hooks_prod.js";

const queryEvolver = withEvolver(query, {
  projectRoot: "/opt/project",
  scriptsDir: "/opt/evolver/node_modules/@evomap/evolver/src/adapters/scripts",
});

for await (const msg of queryEvolver({ prompt: "..." })) { ... }
```

---

## 5. 部署流程

### 5.1 联网机打包

```bash
mkdir evolver-offline && cd evolver-offline
npm init -y
npm install @evomap/evolver
tar czf evolver-offline.tar.gz node_modules/
```

### 5.2 离线机解包

```bash
mkdir -p /opt/evolver && cd /opt/evolver
tar xzf /tmp/evolver-offline.tar.gz
```

### 5.3 启动 evolver 后台守护进程

```bash
/opt/node/bin/node /opt/evolver/node_modules/@evomap/evolver/index.js --loop
```

---

## 6. 维测建议

上线初期：

```javascript
const hooks = await buildEvolverHooks({
  projectRoot: "/opt/project",
  scriptsDir: "/opt/evolver/node_modules/@evomap/evolver/src/adapters/scripts",
  logLevel: "debug",   // 看全量日志
  failOpen: false,     // 异常抛错，不要静默
});
```

稳定后改回：

```javascript
logLevel: "error",
failOpen: true,
```

日志示例（`logLevel: "debug"`）：

```
[2026-07-21T10:30:01.123Z] [evolver:info] 开始环境检查 {"projectRoot":"/opt/project",...}
[2026-07-21T10:30:01.127Z] [evolver:debug] 尝试 scriptsDir {"scriptsDir":"/opt/evolver/...","exists":true}
[2026-07-21T10:30:01.128Z] [evolver:info] scriptsDir 就绪 {"files":["evolver-session-start.js",...]}
[2026-07-21T10:30:01.130Z] [evolver:info] 环境检查通过
[2026-07-21T10:30:02.500Z] [evolver:info] SessionStart: 注入完成 {"contextLength":340}
[2026-07-21T10:30:03.100Z] [evolver:info] TaskRecall: 注入完成 {"contextLength":520}
```

所有日志输出到 stderr，不影响 Agent 通信。

---

## 7. 故障排查

| 现象 | 检查 |
|------|------|
| 钩子未触发 | `logLevel: "debug"` 看钩子是否被调用 |
| 无历史记忆注入 | `.evolver/memory/evolution/memory_graph.jsonl` 是否有数据 |
| 无基因匹配 | `gep/genes.json` 是否存在，`evolver --loop` 是否在运行 |
| 脚本执行失败 | `scriptsDir` 路径是否正确，`nodeBin` 是否能执行 |
| 静默失败 | 检查 `failOpen` 是否为 `true` |
