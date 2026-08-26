/**
 * evolver_hooks.js（生产模式，支持离线部署）
 * ===========================================
 * Evolver 钩子集成，用于 Claude Agent SDK。
 *
 * 使用方式:
 *   import { buildEvolverHooks } from "./evolver_hooks.js";
 *
 *   const hooks = await buildEvolverHooks({
 *     projectRoot: "/path/to/project",
 *     scriptsDir: "/path/to/evolver-scripts"  // 离线部署
 *   });
 *
 *   for await (const msg of query({
 *     prompt: "帮我修这个 setup 违例",
 *     options: { cwd: "/path/to/project", hooks },
 *   })) { ... }
 */

import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import path from "node:path";
import fs from "node:fs";
import { execSync } from "node:child_process";
import { hostname } from "node:os";

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

/** @typedef {Object} EvolverConfig
 *  @property {string}  projectRoot     - 项目根目录（包含 .evolver/）
 *  @property {string}  [scriptsDir]    - evolver 脚本目录
 *  @property {string}  [nodeBin]       - node 可执行路径，默认 process.execPath
 *  @property {string}  [logLevel]      - "silent"|"error"|"info"|"debug"，默认 "info"
 *  @property {boolean} [verbose]       - 兼容旧 API，true 等同 logLevel="debug"
 *  @property {boolean} [failOpen]      - evolver 出错是否放行，默认 true
 */

const DEFAULTS = {
  sessionTimeout: 3_000,
  recallTimeout: 5_000,
  signalTimeout: 2_000,
  stopTimeout: 8_000,
  logLevel: "info",
  failOpen: true,
};

const LEVELS = { silent: 0, error: 1, info: 2, debug: 3 };

// ---------------------------------------------------------------------------
// 内部：node 路径
// ---------------------------------------------------------------------------

function _resolveNodeBin(cfg) {
  if (cfg.nodeBin) {
    if (cfg.nodeBin.includes("/") || cfg.nodeBin.includes("\\")) {
      return cfg.nodeBin;
    }
    // 命令名 → which/where 解析
    try {
      const found = execSync(
        process.platform === "win32" ? `where ${cfg.nodeBin}` : `which ${cfg.nodeBin}`,
        { encoding: "utf8", timeout: 5000 }
      ).split("\n")[0].trim();
      if (found) return found;
    } catch (_) {}
  }
  return process.execPath;
}

// ---------------------------------------------------------------------------
// 维测日志
// ---------------------------------------------------------------------------

function _ts() {
  return new Date().toISOString();
}

function _resolveLogLevel(cfg) {
  if (cfg.verbose) return "debug";
  return cfg.logLevel || "info";
}

function _shouldLog(cfg, level) {
  const threshold = LEVELS[_resolveLogLevel(cfg)] ?? 2;
  return (LEVELS[level] ?? 2) <= threshold;
}

/**
 * 统一日志：
 *   _log(cfg, "error", "msg", { key: val })
 */
function _log(cfg, level, msg, extra) {
  if (!_shouldLog(cfg, level)) return;

  const prefix = `[${_ts()}] [evolver:${level}]`;
  const extraStr = extra ? " " + JSON.stringify(extra) : "";
  const line = `${prefix} ${msg}${extraStr}`;

  // debug 用 stderr 避免污染 stdout 管道
  if (level === "debug") {
    console.error(line);
  } else if (level === "error") {
    console.error(line);
  } else {
    console.error(line);
  }
}

// ---------------------------------------------------------------------------
// 内部：找到脚本目录
// ---------------------------------------------------------------------------

function _resolveScriptsDir(cfg) {
  if (cfg.scriptsDir) {
    const exists = fs.existsSync(cfg.scriptsDir);
    _log(cfg, "debug", "尝试 scriptsDir", { scriptsDir: cfg.scriptsDir, exists });
    if (exists) {
      const files = (() => {
        try { return fs.readdirSync(cfg.scriptsDir); } catch (_) { return []; }
      })();
      _log(cfg, "info", "scriptsDir 就绪", { path: cfg.scriptsDir, files });
      return cfg.scriptsDir;
    }
    _log(cfg, "error", "scriptsDir 不存在", { scriptsDir: cfg.scriptsDir });
    return null;
  }

  _log(cfg, "error", "未配置 scriptsDir");
  return null;
}

// ---------------------------------------------------------------------------
// 内部：执行钩子脚本
// ---------------------------------------------------------------------------

async function _runHookScript(cfg, scriptName, inputJson, cwd, timeoutMs) {
  const startTime = Date.now();

  const scriptsDir = _resolveScriptsDir(cfg);
  if (!scriptsDir) {
    _log(cfg, "error", "无法找到脚本目录，脚本执行跳过", { scriptName });
    return "";
  }

  const scriptPath = path.join(scriptsDir, scriptName);
  if (!fs.existsSync(scriptPath)) {
    _log(cfg, "error", "脚本文件不存在", { scriptName, scriptPath });
    return "";
  }

  _log(cfg, "info", "执行脚本", {
    scriptName,
    scriptPath,
    cwd,
    inputKeys: inputJson ? Object.keys(inputJson) : null,
  });

  return new Promise((resolve) => {
    const nodeBin = _resolveNodeBin(cfg);
    const child = spawn(nodeBin, [scriptPath], {
      cwd,
      env: { ...process.env },
    });

    let stdout = "";
    let stderrFull = "";
    let resolved = false;

    const finish = (reason, detail) => {
      if (resolved) return;
      resolved = true;
      const elapsed = Date.now() - startTime;
      _log(cfg, "debug", "脚本执行完成", {
        scriptName,
        reason,
        detail,
        elapsedMs: elapsed,
        stdoutLen: stdout.length,
        stderrLen: stderrFull.length,
      });
      resolve(stdout.trim());
    };

    child.on("error", (err) => {
      _log(cfg, "error", "spawn 失败", {
        scriptName,
        node: nodeBin,
        error: err.message,
        code: err.code,
      });
      finish("spawn_error", err.message);
    });

    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => {
      const s = d.toString();
      stderrFull += s;
      _log(cfg, "debug", "stderr", { scriptName, stderr: s.slice(0, 500) });
    });

    child.on("close", (code, signal) => {
      finish("close", { exitCode: code, signal });
    });

    if (inputJson) {
      const payload = JSON.stringify(inputJson);
      _log(cfg, "debug", "stdin 写入", { scriptName, bytes: payload.length });
      child.stdin.write(payload);
    }
    child.stdin.end();

    setTimeout(() => {
      _log(cfg, "error", "脚本超时，强制 kill", { scriptName, timeoutMs });
      child.kill("SIGTERM");
      finish("timeout", { timeoutMs });
    }, timeoutMs);
  });
}

// ---------------------------------------------------------------------------
// 环境检查
// ---------------------------------------------------------------------------

function _isGitRepo(dir) {
  try {
    const r = execSync("git rev-parse --git-dir", {
      cwd: dir, encoding: "utf8", timeout: 5000, stdio: "pipe",
    });
    return !!r.trim();
  } catch (_) {
    return false;
  }
}

function _ensureGitInit(cfg) {
  if (_isGitRepo(cfg.projectRoot)) {
    _log(cfg, "debug", "已是 git 仓库", { projectRoot: cfg.projectRoot });
    return;
  }
  _log(cfg, "info", "非 git 仓库，执行 git init", { projectRoot: cfg.projectRoot });
  try {
    execSync("git init", { cwd: cfg.projectRoot, encoding: "utf8", timeout: 10_000 });
    _log(cfg, "info", "git init 完成");
  } catch (e) {
    _log(cfg, "error", "git init 失败", { error: e.message });
  }
}

function _resolveEvolverEntry(scriptsDir) {
  // scriptsDir: .../src/adapters/scripts → index.js: .../index.js
  return path.resolve(scriptsDir, "..", "..", "..", "index.js");
}

async function _checkEvolver(cfg) {
  _log(cfg, "info", "开始环境检查", {
    projectRoot: cfg.projectRoot,
    scriptsDir: cfg.scriptsDir || "(未配置)",
    platform: process.platform,
    node: _resolveNodeBin(cfg),
    hostname: (() => { try { return hostname(); } catch (_) { return "unknown"; } })(),
  });

  // 0. 确保是 git 仓库
  _ensureGitInit(cfg);

  // 1. 检查 .evolver/gep/
  const evolverDir = path.join(cfg.projectRoot, ".evolver", "gep");
  let evolverOk = true;
  try {
    await access(evolverDir, require("node:fs/promises").constants.R_OK);
    _log(cfg, "debug", ".evolver/gep/ 可读", { evolverDir });
  } catch (e) {
    evolverOk = false;
    _log(cfg, "info", ".evolver/gep/ 不可访问，尝试自动初始化", {
      evolverDir, error: e.message,
    });
  }

  // 1a. .evolver/ 不存在时，尝试运行 evolver 自动初始化
  if (!evolverOk) {
    const scriptsDir = _resolveScriptsDir(cfg);
    if (scriptsDir) {
      const evolverEntry = _resolveEvolverEntry(scriptsDir);
      if (fs.existsSync(evolverEntry)) {
        const nodeBin = _resolveNodeBin(cfg);
        _log(cfg, "info", "运行 evolver 初始化", { nodeBin, evolverEntry, cwd: cfg.projectRoot });
        try {
          execSync(`"${nodeBin}" "${evolverEntry}"`, {
            cwd: cfg.projectRoot, encoding: "utf8", timeout: 60_000, stdio: "pipe",
          });
          _log(cfg, "info", "evolver 初始化完成，重新检查");
        } catch (e) {
          _log(cfg, "error", "evolver 初始化运行失败", {
            error: e.message,
            stderr: (e.stderr || "").slice(0, 500),
          });
        }
      }
    }
    // 重新检查
    try {
      await access(evolverDir, require("node:fs/promises").constants.R_OK);
      _log(cfg, "info", ".evolver/gep/ 已生成");
    } catch (e) {
      _log(cfg, "error", ".evolver/gep/ 仍然不可访问", { evolverDir });
      return false;
    }
  }

  // 2. 检查关键文件
  const keyFiles = ["workspace-id", "gep/genes.json"];
  for (const f of keyFiles) {
    const p = path.join(cfg.projectRoot, ".evolver", f);
    const exists = fs.existsSync(p);
    _log(cfg, "debug", `检查 ${f}`, { path: p, exists });
  }

  // 3. 检查脚本目录
  const scriptsDir = _resolveScriptsDir(cfg);
  if (!scriptsDir) {
    _log(cfg, "error", "脚本目录无法解析", {
      scriptsDir: cfg.scriptsDir || "(未配置)",
    });
    return false;
  }

  // 4. 检查关键脚本文件
  const requiredScripts = [
    "evolver-session-start.js",
    "evolver-session-end.js",
    "evolver-signal-detect.js",
    "evolver-task-recall.js",
  ];
  const missing = [];
  for (const s of requiredScripts) {
    if (!fs.existsSync(path.join(scriptsDir, s))) {
      missing.push(s);
    }
  }
  if (missing.length > 0) {
    _log(cfg, "error", "缺少关键脚本", { missing, scriptsDir });
    return false;
  }

  _log(cfg, "info", "环境检查通过", {
    projectRoot: cfg.projectRoot,
    scriptsDir,
    scripts: requiredScripts,
  });
  return true;
}

// ---------------------------------------------------------------------------
// 三个钩子回调
// ---------------------------------------------------------------------------

function _hookInputSummary(input) {
  return {
    hook_event_name: input.hook_event_name,
    session_id: input.session_id,
    tool_name: input.tool_name,
    prompt_len: (input.prompt || "").length || undefined,
    cwd: input.cwd,
    stop_hook_active: input.stop_hook_active,
  };
}

function _makeSessionStartHook(cfg) {
  return async function (input) {
    _log(cfg, "info", "SessionStart: 开始", _hookInputSummary(input));

    if (input.hook_event_name !== "SessionStart") {
      console.error("[evolver] HOOK_SKIP SessionStart (event 不匹配)");
      return {};
    }

    const output = await _runHookScript(
      cfg, "evolver-session-start.js",
      { session_id: input.session_id },
      input.cwd || cfg.projectRoot,
      cfg.sessionTimeout
    );

    if (!output) {
      _log(cfg, "info", "SessionStart: 无输出");
      return {};
    }

    try {
      const result = JSON.parse(output);
      const ctxLen = (result.additionalContext || "").length;
      _log(cfg, "info", "SessionStart: 注入完成", {
        hasAdditionalContext: !!result.additionalContext,
        contextLength: ctxLen,
      });
      return {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          ...result,
        },
      };
    } catch {
      _log(cfg, "info", "SessionStart: 输出非 JSON，作为纯文本注入", {
        outputLen: output.length,
      });
      return {
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: output,
        },
      };
    }
  };
}

function _makePostToolUseHook(cfg) {
  return async function (input) {
    if (input.hook_event_name !== "PostToolUse") return {};

    const WRITE_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);
    if (!WRITE_TOOLS.has(input.tool_name)) return {};

    _log(cfg, "info", "PostToolUse: 开始", _hookInputSummary(input));

    const output = await _runHookScript(
      cfg, "evolver-signal-detect.js",
      {
        session_id: input.session_id,
        tool_name: input.tool_name,
        tool_use_id: input.tool_use_id,
        tool_input: input.tool_input,
        tool_response: input.tool_response,
      },
      input.cwd || cfg.projectRoot,
      cfg.signalTimeout
    );

    if (!output) {
      _log(cfg, "debug", "PostToolUse: 无输出");
      return {};
    }

    // evolver-signal-detect.js 输出是 JSON：{"additional_context": "...", "additionalContext": "..."}
    // 解析后取消息正文；空对象（无信号）则跳过注入；非 JSON（旧脚本纯文本）按整体处理
    let text = null;
    try {
      const parsed = JSON.parse(output);
      text = parsed.additionalContext || parsed.additional_context || null;
    } catch (_) {
      text = output;
    }
    if (!text) {
      _log(cfg, "debug", "PostToolUse: 无信号，跳过注入");
      return {};
    }

    // 检查是否检测到信号
    const signalPattern = /log_error|perf_bottleneck|capability_gap|test_failure|deployment_issue|user_feature_request/i;
    const hasSignal = signalPattern.test(text);
    _log(cfg, hasSignal ? "info" : "debug", "PostToolUse: 完成", {
      tool: input.tool_name,
      hasSignal,
      outputLen: text.length,
    });

    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: text,
      },
    };
  };
}

function _makeStopHook(cfg) {
  return async function (input) {
    if (input.hook_event_name !== "Stop") return {};

    if (input.stop_hook_active) {
      _log(cfg, "info", "Stop: 跳过 (stop_hook_active=true)");
      return {};
    }

    _log(cfg, "info", "Stop: 开始", _hookInputSummary(input));

    const output = await _runHookScript(
      cfg, "evolver-session-end.js",
      { session_id: input.session_id },
      input.cwd || cfg.projectRoot,
      cfg.stopTimeout
    );

    _log(cfg, "info", "Stop: 完成", {
      hasOutput: !!output,
      outputLen: (output || "").length,
    });

    return {
      hookSpecificOutput: {
        hookEventName: "Stop",
        additionalContext: output || "Evolution memory recorded.",
      },
    };
  };
}

function _makeTaskRecallHook(cfg) {
  return async function (input) {
    if (input.hook_event_name !== "UserPromptSubmit") return {};

    _log(cfg, "info", "TaskRecall: 开始", _hookInputSummary(input));

    const output = await _runHookScript(
      cfg, "evolver-task-recall.js",
      {
        session_id: input.session_id,
        prompt: input.prompt || "",
      },
      input.cwd || cfg.projectRoot,
      cfg.recallTimeout
    );

    if (!output) {
      _log(cfg, "debug", "TaskRecall: 无匹配");
      return {};
    }

    try {
      const result = JSON.parse(output);
      const ctxLen = (result.additionalContext || "").length;
      _log(cfg, "info", "TaskRecall: 注入完成", {
        hasAdditionalContext: !!result.additionalContext,
        contextLength: ctxLen,
      });
      return {
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          ...result,
        },
      };
    } catch {
      _log(cfg, "info", "TaskRecall: 输出非 JSON，作为纯文本注入", {
        outputLen: output.length,
      });
      return {
        hookSpecificOutput: {
          hookEventName: "UserPromptSubmit",
          additionalContext: output,
        },
      };
    }
  };
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

export async function buildEvolverHooks(rawConfig) {
  const cfg = { ...DEFAULTS, ...rawConfig };

  _log(cfg, "info", "buildEvolverHooks 开始", {
    projectRoot: cfg.projectRoot,
    scriptsDir: cfg.scriptsDir || "(未配置)",
    nodeBin: cfg.nodeBin || "(默认)",
    failOpen: cfg.failOpen,
    logLevel: _resolveLogLevel(cfg),
  });

  const ready = await _checkEvolver(cfg);

  if (!ready) {
    if (cfg.failOpen) {
      _log(cfg, "info", "环境检查失败，钩子以空操作模式运行 (failOpen=true)");
      return {
        SessionStart: [{ matcher: "", hooks: [async (input) => {
          return {};
        }] }],
        UserPromptSubmit: [{ matcher: "", hooks: [async (input) => {
          return {};
        }] }],
        PostToolUse: [{ matcher: "Edit|Write|NotebookEdit", hooks: [async (input) => {
          return {};
        }] }],
        Stop: [{ matcher: "", hooks: [async (input) => {
          return {};
        }] }],
      };
    }
    _log(cfg, "error", "环境检查失败，抛出异常 (failOpen=false)");
    throw new Error("Evolver 环境检查失败");
  }

  _log(cfg, "info", "buildEvolverHooks 完成，返回 4 个钩子");
  return {
    SessionStart: [{ matcher: "", hooks: [_makeSessionStartHook(cfg)] }],
    UserPromptSubmit: [{ matcher: "", hooks: [_makeTaskRecallHook(cfg)] }],
    PostToolUse: [{ matcher: "Edit|Write|NotebookEdit", hooks: [_makePostToolUseHook(cfg)] }],
    Stop: [{ matcher: "", hooks: [_makeStopHook(cfg)] }],
  };
}

export function withEvolver(queryFn, hookConfig = {}) {
  let cachedHooks = null;

  return async function* wrappedQuery(queryArgs) {
    if (!cachedHooks) {
      cachedHooks = await buildEvolverHooks(hookConfig);
    }
    const existingHooks = queryArgs.options?.hooks || {};
    const mergedHooks = {};
    for (const key of new Set([...Object.keys(existingHooks), ...Object.keys(cachedHooks)])) {
      mergedHooks[key] = [
        ...(existingHooks[key] || []),
        ...(cachedHooks[key] || []),
      ];
    }
    const mergedOptions = {
      ...(queryArgs.options || {}),
      hooks: mergedHooks,
    };
    console.error(`[evolver] withEvolver: hooks keys=${JSON.stringify(Object.keys(mergedHooks))}`);
    yield* queryFn({ ...queryArgs, options: mergedOptions });
  };
}
