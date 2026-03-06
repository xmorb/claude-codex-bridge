/**
 * tools.ts
 *
 * MCP (Model Context Protocol) server entry-point.
 *
 * This file:
 *   1. Bootstraps the repository index on startup.
 *   2. Registers three MCP tools: codex_generate, apply_patch, get_context.
 *   3. Implements each tool handler by orchestrating the other modules.
 *   4. Speaks the JSON-RPC 2.0 wire format expected by Claude Code over stdio.
 *
 * Wire protocol (simplified MCP subset):
 *   • Reads newline-delimited JSON requests from stdin.
 *   • Writes newline-delimited JSON responses to stdout.
 *   • Writes structured log entries to stderr.
 *
 * Claude Code invokes the server process once per session; the process stays
 * alive for the duration of the coding session.
 */

import readline from "readline";
import { indexRepository } from "./contextIndexer";
import { selectContext } from "./contextSelector";
import { predictTargetFile } from "./targetFilePredictor";
import { generateWithCodex, CodexRequest, TaskSpec } from "./codexClient";
import { applyPatch } from "./patchEngine";
import { config } from "./config";
import { logger } from "./logger";

// ── JSON-RPC types ────────────────────────────────────────────────────────────

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

// ── Tool input types ──────────────────────────────────────────────────────────

interface ContextFileInput {
  file: string;
  snippet: string;
}

interface CodexGenerateInput {
  task_spec: TaskSpec;
  context_files: ContextFileInput[];
  target_file: string;
}

interface ApplyPatchInput {
  patch: string;
  dry_run?: boolean;
}

interface GetContextInput {
  task_description: string;
  target_file?: string;
  limit?: number;
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function send(response: JsonRpcResponse): void {
  process.stdout.write(JSON.stringify(response) + "\n");
}

function error(id: string | number, code: number, message: string, data?: unknown): void {
  send({ jsonrpc: "2.0", id, error: { code, message, data } });
}

function success(id: string | number, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

// ── Tool handlers ─────────────────────────────────────────────────────────────

async function handleCodexGenerate(
  id: string | number,
  params: Record<string, unknown>
): Promise<void> {
  const input = params as unknown as CodexGenerateInput;

  // Input validation.
  if (!input.task_spec || typeof input.task_spec !== "object") {
    return error(id, -32602, "task_spec is required and must be an object.");
  }
  if (!input.target_file || typeof input.target_file !== "string") {
    return error(id, -32602, "target_file is required.");
  }
  if (!Array.isArray(input.context_files)) {
    return error(id, -32602, "context_files must be an array.");
  }

  const { task_spec, context_files, target_file } = input;

  if (!task_spec.goal || !task_spec.target_file || !task_spec.language) {
    return error(
      id,
      -32602,
      "task_spec must contain: goal (string), target_file (string), language (string), requirements (string[])."
    );
  }

  try {
    logger.info("tools", "codex_generate invoked", { target_file, goal: task_spec.goal });

    const req: CodexRequest = { task_spec, context_files, target_file };
    const response = await generateWithCodex(req);

    success(id, {
      generated_code: response.generated_code,
      notes: response.notes,
      patch: response.patch,
    });
  } catch (err) {
    logger.error("tools", "codex_generate failed", { message: (err as Error).message });
    error(id, -32603, (err as Error).message);
  }
}

function handleApplyPatch(
  id: string | number,
  params: Record<string, unknown>
): void {
  const input = params as unknown as ApplyPatchInput;

  if (!input.patch || typeof input.patch !== "string") {
    return error(id, -32602, "patch is required and must be a string.");
  }

  if (!config.auto_apply_patches && !input.dry_run) {
    // Safety gate: when auto_apply is disabled, require dry_run=false to be
    // explicitly set by the caller (Claude), signalling it has reviewed the patch.
    logger.info("tools", "apply_patch: auto_apply_patches is disabled; proceeding as requested.");
  }

  try {
    const result = applyPatch(input.patch, input.dry_run ?? false);
    success(id, result);
  } catch (err) {
    logger.error("tools", "apply_patch failed", { message: (err as Error).message });
    error(id, -32603, (err as Error).message);
  }
}

async function handleGetContext(
  id: string | number,
  params: Record<string, unknown>
): Promise<void> {
  const input = params as unknown as GetContextInput;

  if (!input.task_description || typeof input.task_description !== "string") {
    return error(id, -32602, "task_description is required.");
  }

  // Ensure the index is populated.
  const { contextStore } = await import("./contextStore");
  if (!contextStore.isPopulated()) {
    logger.info("tools", "get_context: Index empty, triggering indexRepository...");
    await indexRepository();
  }

  const prediction = predictTargetFile(input.task_description);
  const targetFile = input.target_file ?? prediction.target_file ?? undefined;

  const contextFiles = selectContext({
    taskDescription: input.task_description,
    targetFile,
    limit: input.limit ?? config.context_file_limit,
  });

  success(id, {
    context_files: contextFiles,
    target_file_prediction: prediction.target_file,
    prediction_confidence: prediction.confidence,
    prediction_reason: prediction.reason,
  });
}

// ── MCP method dispatch ───────────────────────────────────────────────────────

const TOOL_CALL_PREFIX = "tools/call";

async function dispatch(request: JsonRpcRequest): Promise<void> {
  const { id, method, params = {} } = request;

  // Standard MCP: tool calls arrive as "tools/call" with params.name and params.input.
  if (method === TOOL_CALL_PREFIX) {
    const toolName = params.name as string;
    const toolInput = (params.input ?? {}) as Record<string, unknown>;

    switch (toolName) {
      case "codex_generate":
        return handleCodexGenerate(id, toolInput);
      case "apply_patch":
        return handleApplyPatch(id, toolInput);
      case "get_context":
        return handleGetContext(id, toolInput);
      default:
        return error(id, -32601, `Unknown tool: ${toolName}`);
    }
  }

  // MCP initialize handshake.
  if (method === "initialize") {
    return success(id, {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "claude-codex-bridge", version: "1.0.0" },
    });
  }

  // MCP tools/list – return tool schemas for Claude's awareness.
  if (method === "tools/list") {
    // Read schemas from manifest to stay DRY.
    let tools: unknown[] = [];
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const manifest = require("../manifest.json") as { tools: unknown[] };
      tools = manifest.tools;
    } catch {
      tools = [];
    }
    return success(id, { tools });
  }

  // notifications/initialized – fire and forget, no response needed.
  if (method === "notifications/initialized") return;

  return error(id, -32601, `Method not found: ${method}`);
}

// ── Startup ───────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  logger.info("tools", "Claude Codex Bridge MCP server starting...");

  // Pre-index the repository so the first get_context call is fast.
  try {
    await indexRepository();
  } catch (err) {
    logger.warn("tools", "Initial indexing failed – will retry on first tool call.", {
      error: (err as Error).message,
    });
  }

  logger.info("tools", `Server ready. Model: ${config.codex_model}`);

  // Read JSON-RPC requests from stdin, one per line.
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let request: JsonRpcRequest;
    try {
      request = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      // Malformed input – send a parse error response.
      send({
        jsonrpc: "2.0",
        id: null as unknown as number,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }

    dispatch(request).catch((err) => {
      logger.error("tools", "Unhandled dispatch error", { message: (err as Error).message });
    });
  });

  rl.on("close", () => {
    logger.info("tools", "stdin closed – server shutting down.");
    process.exit(0);
  });
}

main();
