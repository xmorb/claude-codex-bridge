/**
 * config.ts
 *
 * Loads and validates the plugin configuration from claude-codex.config.json
 * in the repository root (or the path specified by CODEX_CONFIG_PATH).
 * Falls back to /config/default.config.json when no user config is present.
 *
 * All other modules import the singleton `config` exported from here so that
 * configuration is resolved exactly once at startup.
 */

import fs from "fs";
import path from "path";

// ── Types ────────────────────────────────────────────────────────────────────

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface PluginConfig {
  /** OpenAI model identifier used for code generation (e.g. "gpt-4o", "code-davinci-002"). */
  codex_model: string;

  /** When true, Claude receives the generated code for review before applying. */
  review_enabled: boolean;

  /**
   * When true the patch is written to disk automatically after passing
   * validation.  When false, apply_patch must be called explicitly.
   */
  auto_apply_patches: boolean;

  /** Maximum number of context files injected into a Codex prompt. */
  context_file_limit: number;

  /** Verbosity of the structured logger. */
  logging_level: LogLevel;

  /**
   * Maximum tokens to include from a single context file snippet.
   * Prevents prompt bloat for very large source files.
   */
  max_snippet_tokens: number;

  /**
   * Maximum number of retry attempts for transient OpenAI API errors
   * (rate limits, 5xx responses).
   */
  api_max_retries: number;

  /** Base delay in milliseconds between retry attempts (doubles each attempt). */
  api_retry_base_delay_ms: number;

  /**
   * Glob patterns (relative to repo root) for files that must never be
   * read or patched by the plugin.
   */
  restricted_paths: string[];

  /** Glob patterns for files to skip during repository indexing. */
  index_ignore_patterns: string[];
}

// ── Constants ────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG_PATH = path.resolve(
  __dirname,
  "..",
  "config",
  "default.config.json"
);

const USER_CONFIG_FILENAME = "claude-codex.config.json";

// ── Loader ───────────────────────────────────────────────────────────────────

function loadJSON(filePath: string): Partial<PluginConfig> {
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(raw) as Partial<PluginConfig>;
  } catch {
    return {};
  }
}

function resolveUserConfigPath(): string | null {
  // Explicit override via environment variable.
  if (process.env.CODEX_CONFIG_PATH) {
    return path.resolve(process.env.CODEX_CONFIG_PATH);
  }

  // Walk up from CWD looking for the config file (stops at filesystem root).
  let dir = process.env.CODEX_REPO_ROOT
    ? path.resolve(process.env.CODEX_REPO_ROOT)
    : process.cwd();

  for (let i = 0; i < 10; i++) {
    const candidate = path.join(dir, USER_CONFIG_FILENAME);
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}

function buildConfig(): PluginConfig {
  const defaults = loadJSON(DEFAULT_CONFIG_PATH) as PluginConfig;
  const userConfigPath = resolveUserConfigPath();
  const userOverrides = userConfigPath ? loadJSON(userConfigPath) : {};

  const merged: PluginConfig = { ...defaults, ...userOverrides };

  // Validate required fields.
  if (!merged.codex_model) {
    throw new Error("[claude-codex-bridge] config: codex_model is required.");
  }

  const validLevels: LogLevel[] = ["debug", "info", "warn", "error"];
  if (!validLevels.includes(merged.logging_level)) {
    merged.logging_level = "info";
  }

  return merged;
}

// ── Singleton export ─────────────────────────────────────────────────────────

export const config: PluginConfig = buildConfig();

/** Absolute path to the repository root used for all file operations. */
export const repoRoot: string = process.env.CODEX_REPO_ROOT
  ? path.resolve(process.env.CODEX_REPO_ROOT)
  : process.cwd();
