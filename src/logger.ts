/**
 * logger.ts
 *
 * Structured, level-filtered logger for the plugin.
 *
 * All output is written to stderr so that MCP tool stdout is never polluted
 * with log noise.  Each line is a JSON object so that log aggregators can
 * parse entries without regex gymnastics.
 *
 * Usage:
 *   import { logger } from "./logger";
 *   logger.info("context_selector", "Ranked 4 files", { scores: [...] });
 *   logger.error("patch_engine", "Write failed", { error: err.message });
 */

import { config, LogLevel } from "./config";

// ── Types ────────────────────────────────────────────────────────────────────

interface LogEntry {
  ts: string;       // ISO-8601 timestamp
  level: LogLevel;
  module: string;   // Caller module name (e.g. "codex_client")
  msg: string;
  data?: unknown;
}

// ── Level ordering ───────────────────────────────────────────────────────────

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

// ── Core writer ──────────────────────────────────────────────────────────────

function write(level: LogLevel, module: string, msg: string, data?: unknown): void {
  if (LEVEL_ORDER[level] < LEVEL_ORDER[config.logging_level]) return;

  const entry: LogEntry = {
    ts: new Date().toISOString(),
    level,
    module,
    msg,
    ...(data !== undefined ? { data } : {}),
  };

  process.stderr.write(JSON.stringify(entry) + "\n");
}

// ── Public API ───────────────────────────────────────────────────────────────

export const logger = {
  debug: (module: string, msg: string, data?: unknown) =>
    write("debug", module, msg, data),

  info: (module: string, msg: string, data?: unknown) =>
    write("info", module, msg, data),

  warn: (module: string, msg: string, data?: unknown) =>
    write("warn", module, msg, data),

  error: (module: string, msg: string, data?: unknown) =>
    write("error", module, msg, data),
};
