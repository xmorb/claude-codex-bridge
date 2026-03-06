/**
 * codexClient.ts
 *
 * HTTP client for the OpenAI Chat Completions API used to drive code
 * generation ("Codex" mode).
 *
 * Responsibilities:
 *   - Build a structured system + user prompt from the task specification
 *     and injected context files.
 *   - POST the request to the OpenAI API with configurable model, temperature,
 *     and token limits.
 *   - Retry on transient failures (429 rate-limit, 5xx server errors) with
 *     exponential back-off.
 *   - Parse and normalise the response into { generated_code, notes, patch }.
 *   - Enforce a hard limit on total prompt tokens to avoid surprise billing.
 *
 * No external SDK is used intentionally – only the built-in Node.js `https`
 * module – so the plugin has zero mandatory runtime dependencies beyond
 * Node ≥ 18.  If you prefer the openai npm package, swapping the transport
 * layer is straightforward.
 */

import https from "https";
import { config } from "./config";
import { logger } from "./logger";

// ── Types ────────────────────────────────────────────────────────────────────

export interface TaskSpec {
  goal: string;
  target_file: string;
  language: string;
  requirements: string[];
  constraints?: string[];
}

export interface ContextFileInput {
  file: string;
  snippet: string;
}

export interface CodexRequest {
  task_spec: TaskSpec;
  context_files: ContextFileInput[];
  target_file: string;
}

export interface CodexResponse {
  generated_code: string;
  notes: string;
  patch: string;
}

// ── Prompt builder ───────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `\
You are an expert software engineer acting as a code generation backend.
You receive a structured task specification and relevant repository context.
Your job is to generate high-quality, production-ready code that satisfies
the specification while respecting all stated constraints.

Output format — respond with ONLY the following three sections, in order:

### GENERATED_CODE
<complete file content or precise diff — never truncate>

### PATCH
FILE: <relative/path/to/file>
ACTION: <create|modify|replace>

<patch in unified diff format — use + prefix for added lines, - for removed>

### NOTES
<brief explanation of decisions made, trade-offs, or caveats (max 200 words)>

Rules:
- Do not add markdown code fences around the PATCH section.
- The GENERATED_CODE section must be the complete target file content when
  ACTION is "create" or "replace", and a focused diff when ACTION is "modify".
- Honour every constraint in the specification; if a constraint cannot be
  satisfied, explain why in NOTES.
- Do not introduce dependencies that are not already present in the context.
`;

function buildUserMessage(req: CodexRequest): string {
  const { task_spec, context_files } = req;

  const contextSection =
    context_files.length > 0
      ? context_files
          .map(
            (f) =>
              `=== Context: ${f.file} ===\n${f.snippet}\n=== End: ${f.file} ===`
          )
          .join("\n\n")
      : "(no additional context provided)";

  const requirementsList = task_spec.requirements
    .map((r, i) => `  ${i + 1}. ${r}`)
    .join("\n");

  const constraintsList =
    task_spec.constraints && task_spec.constraints.length > 0
      ? task_spec.constraints.map((c, i) => `  ${i + 1}. ${c}`).join("\n")
      : "  (none specified)";

  return `\
## Task Specification

Goal: ${task_spec.goal}
Target file: ${task_spec.target_file}
Language: ${task_spec.language}

Requirements:
${requirementsList}

Constraints:
${constraintsList}

## Repository Context

${contextSection}

Generate the implementation now.`;
}

// ── Response parser ──────────────────────────────────────────────────────────

function parseCodexResponse(rawContent: string): CodexResponse {
  const extract = (section: string): string => {
    const start = rawContent.indexOf(`### ${section}`);
    if (start === -1) return "";
    const contentStart = rawContent.indexOf("\n", start) + 1;
    const nextSection = rawContent.indexOf("### ", contentStart);
    const end = nextSection === -1 ? rawContent.length : nextSection;
    return rawContent.slice(contentStart, end).trim();
  };

  return {
    generated_code: extract("GENERATED_CODE"),
    patch: extract("PATCH"),
    notes: extract("NOTES"),
  };
}

// ── HTTP transport ───────────────────────────────────────────────────────────

interface OpenAIMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface OpenAIRequestBody {
  model: string;
  messages: OpenAIMessage[];
  temperature: number;
  max_tokens: number;
}

function httpsPost(body: OpenAIRequestBody, apiKey: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);

    const options: https.RequestOptions = {
      hostname: "api.openai.com",
      path: "/v1/chat/completions",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
        Authorization: `Bearer ${apiKey}`,
      },
    };

    const req = https.request(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf-8");
        if (res.statusCode && res.statusCode >= 400) {
          reject(
            Object.assign(new Error(`OpenAI API error ${res.statusCode}: ${raw}`), {
              statusCode: res.statusCode,
            })
          );
        } else {
          resolve(raw);
        }
      });
    });

    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

// ── Rate-limit guard ─────────────────────────────────────────────────────────

/**
 * Minimal token estimator (1 token ≈ 4 chars for English/code).
 * Used only to enforce a hard prompt-size guard, not for billing.
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

const MAX_PROMPT_TOKENS = 28_000; // Leave headroom for response.

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Send a code generation request to the OpenAI API and return the parsed
 * response.  Retries on rate-limit (429) and server errors (5xx) with
 * exponential back-off.
 */
export async function generateWithCodex(req: CodexRequest): Promise<CodexResponse> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(
      "[claude-codex-bridge] OPENAI_API_KEY environment variable is not set."
    );
  }

  const userMessage = buildUserMessage(req);
  const promptTokens = estimateTokens(SYSTEM_PROMPT) + estimateTokens(userMessage);

  if (promptTokens > MAX_PROMPT_TOKENS) {
    throw new Error(
      `[claude-codex-bridge] Prompt too large (~${promptTokens} tokens). ` +
      `Reduce context_file_limit or max_snippet_tokens in your config.`
    );
  }

  const body: OpenAIRequestBody = {
    model: config.codex_model,
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userMessage },
    ],
    temperature: 0.2,
    max_tokens: 4096,
  };

  const maxRetries = config.api_max_retries;
  let delayMs = config.api_retry_base_delay_ms;

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    try {
      logger.info("codex_client", `Sending request to OpenAI (attempt ${attempt})`, {
        model: config.codex_model,
        estimatedPromptTokens: promptTokens,
      });

      const rawResponse = await httpsPost(body, apiKey);
      const parsed = JSON.parse(rawResponse) as {
        choices: Array<{ message: { content: string } }>;
        usage?: { prompt_tokens: number; completion_tokens: number };
      };

      const content = parsed.choices?.[0]?.message?.content ?? "";

      if (parsed.usage) {
        logger.info("codex_client", "OpenAI token usage", parsed.usage);
      }

      if (!content) {
        throw new Error("[claude-codex-bridge] Empty response from OpenAI API.");
      }

      return parseCodexResponse(content);
    } catch (err) {
      const error = err as Error & { statusCode?: number };
      const isRetryable =
        error.statusCode === 429 ||
        (error.statusCode !== undefined && error.statusCode >= 500);

      if (isRetryable && attempt <= maxRetries) {
        logger.warn("codex_client", `Retryable error, waiting ${delayMs}ms`, {
          attempt,
          statusCode: error.statusCode,
          message: error.message,
        });
        await sleep(delayMs);
        delayMs *= 2;
        continue;
      }

      logger.error("codex_client", "Request failed", { message: error.message });
      throw error;
    }
  }

  // TypeScript flow — unreachable.
  throw new Error("[claude-codex-bridge] Exhausted retries.");
}
