# Claude Codex Bridge

A lightweight, installable MCP plugin for Claude Code that enables Claude to
delegate code generation tasks to OpenAI's GPT-4o / Codex models through a
structured **Delegation Mode** workflow.

---

## Architecture Overview

```
┌──────────────────────────────────────────────────────────────────┐
│  Claude Code Session                                             │
│                                                                  │
│  User ──► Claude (analysis + task spec) ──► MCP Tool Calls      │
│                                                  │               │
│                           ┌──────────────────────┘               │
│                           ▼                                      │
│              ┌─────────────────────────┐                        │
│              │  claude-codex-bridge    │                        │
│              │  MCP Server (tools.ts)  │                        │
│              └──────┬──────────────────┘                        │
│                     │                                            │
│          ┌──────────┼──────────────────┐                        │
│          ▼          ▼                  ▼                        │
│   contextIndexer  codexClient     patchEngine                   │
│   contextStore    (OpenAI API)    (file writer)                  │
│   contextSelector                                                │
│   targetFilePredictor                                            │
└──────────────────────────────────────────────────────────────────┘
```

### Delegation Mode Workflow

```
1. User describes task
        │
        ▼
2. Claude builds TaskSpec (goal, requirements, constraints)
        │
        ▼
3. get_context tool ──► contextIndexer scans repo
                    ──► contextSelector ranks files
                    ──► targetFilePredictor guesses target
        │
        ▼
4. codex_generate tool ──► codexClient builds prompt
                       ──► OpenAI API generates code
                       ──► Response parsed into { generated_code, notes, patch }
        │
        ▼
5. Claude reviews output (optionally refines)
        │
        ▼
6. apply_patch tool ──► patchEngine validates patch
                    ──► writes file (with backup)
```

---

## Module Reference

| File | Purpose |
|------|---------|
| `src/tools.ts` | MCP server entry-point. JSON-RPC 2.0 dispatcher. Bootstraps index on startup. |
| `src/codexClient.ts` | OpenAI API client. Builds structured prompts, handles retries, parses `GENERATED_CODE / PATCH / NOTES` sections. |
| `src/contextStore.ts` | In-memory index of `FileMetadata` records. Fast lookup by file path. |
| `src/contextIndexer.ts` | Walks the repo, extracts exports/imports/summaries, populates the store. |
| `src/contextSelector.ts` | Ranks indexed files by relevance to a task using token overlap + import-graph + directory heuristics. |
| `src/targetFilePredictor.ts` | Predicts the single most likely target file for a task. |
| `src/patchEngine.ts` | Parses, validates, and applies structured patches. Supports `create / modify / replace` actions. Writes `.codex.bak` backups. |
| `src/config.ts` | Loads `claude-codex.config.json` (or defaults), exposes typed `config` singleton. |
| `src/logger.ts` | Structured JSON logger to stderr. Level-filtered. |
| `config/default.config.json` | Shipped defaults for all config keys. |
| `manifest.json` | Plugin manifest: tool schemas, env var declarations, MCP metadata. |

---

## Exposed Tools

### `codex_generate`

Generate code using OpenAI Codex from a structured task specification.

**Input:**
```typescript
{
  task_spec: {
    goal: string;
    target_file: string;
    language: string;
    requirements: string[];
    constraints?: string[];
  };
  context_files: Array<{ file: string; snippet: string }>;
  target_file: string;
}
```

**Output:**
```typescript
{
  generated_code: string;   // Complete file or focused diff
  notes: string;            // Codex explanation / caveats
  patch: string;            // Ready-to-apply patch string
}
```

---

### `get_context`

Retrieve ranked context files for a task.

**Input:**
```typescript
{
  task_description: string;
  target_file?: string;
  limit?: number;           // Defaults to config.context_file_limit
}
```

**Output:**
```typescript
{
  context_files: Array<{
    file: string;
    summary: string;
    snippet: string;
    relevance_score: number;
  }>;
  target_file_prediction: string | null;
  prediction_confidence: "high" | "medium" | "low";
  prediction_reason: string;
}
```

---

### `apply_patch`

Validate and apply a structured patch to the repository.

**Input:**
```typescript
{
  patch: string;    // Patch string in Claude Codex Bridge format
  dry_run?: boolean;
}
```

**Output:**
```typescript
{
  success: boolean;
  message: string;
  preview?: string;   // Populated when dry_run=true
}
```

**Patch format:**
```
FILE: src/routes/auth.ts
ACTION: create

PATCH:
<full file content for create/replace>
```

```
FILE: src/services/email.ts
ACTION: modify

PATCH:
 (context line)
- old line to remove
+ new line to add
 (context line)
```

---

## Configuration

Copy `claude-codex.config.json` to your project root:

```json
{
  "codex_model": "gpt-4o",
  "review_enabled": true,
  "auto_apply_patches": false,
  "context_file_limit": 3,
  "logging_level": "info",
  "max_snippet_tokens": 400,
  "api_max_retries": 3,
  "api_retry_base_delay_ms": 1000,
  "restricted_paths": [".env", ".env.local", "secrets"],
  "index_ignore_patterns": ["node_modules", ".git", "dist"]
}
```

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `codex_model` | string | `"gpt-4o"` | OpenAI model ID used for generation |
| `review_enabled` | boolean | `true` | Claude reviews output before apply |
| `auto_apply_patches` | boolean | `false` | Auto-write patches without explicit `apply_patch` call |
| `context_file_limit` | number | `3` | Max context files injected into Codex prompt |
| `logging_level` | string | `"info"` | `debug` \| `info` \| `warn` \| `error` |
| `max_snippet_tokens` | number | `400` | Max tokens per context snippet |
| `api_max_retries` | number | `3` | Retry attempts for transient API errors |
| `api_retry_base_delay_ms` | number | `1000` | Base back-off delay (doubles each retry) |
| `restricted_paths` | string[] | see default | File patterns that are never read or patched |
| `index_ignore_patterns` | string[] | see default | Directories/files skipped during indexing |

---

## Security

- **Path traversal guard** – all paths are resolved relative to repo root; any path that resolves outside the root is rejected.
- **Restricted paths** – `.env`, secrets files, and private keys are blocked by default.
- **Patch validation** – every patch is parsed and validated before a single byte is written.
- **File backup** – a `.codex.bak` copy is created before modifying any existing file.
- **Prompt size guard** – requests exceeding ~28 000 estimated tokens are rejected before hitting the API.
- **No auto-apply by default** – `auto_apply_patches: false` means every patch must be explicitly approved by Claude (and the user) before hitting disk.

---

## Installation

### Prerequisites

- Node.js ≥ 18
- Claude Code ≥ 1.0.0
- An OpenAI API key with access to the desired model

### 1. Clone and Build

```bash
git clone https://github.com/your-org/claude-codex-bridge.git
cd claude-codex-bridge
npm install
npm run build
```

### 2. Set Your API Key

```bash
export OPENAI_API_KEY="sk-..."
```

Add this to your shell profile (`~/.bashrc`, `~/.zshrc`) to persist it.

### 3. Register with Claude Code

Add the MCP server to your Claude Code settings file
(`~/.claude/settings.json` or the project-local `.claude/settings.json`):

```json
{
  "mcpServers": {
    "claude-codex-bridge": {
      "command": "node",
      "args": ["/absolute/path/to/claude-codex-bridge/dist/tools.js"],
      "env": {
        "OPENAI_API_KEY": "${OPENAI_API_KEY}",
        "CODEX_REPO_ROOT": "${workspaceFolder}"
      }
    }
  }
}
```

### 4. Copy Config to Your Project

```bash
cp /path/to/claude-codex-bridge/claude-codex.config.json /your/project/root/
```

Edit `claude-codex.config.json` to match your project's needs.

### 5. Verify

Start a Claude Code session in your project:

```
> List the available MCP tools
```

Claude should report `codex_generate`, `apply_patch`, and `get_context` as
available tools.

---

## Quick Start Prompt

Once installed, give Claude this prompt to kick off a delegation session:

```
You have access to the Claude Codex Bridge plugin.
Use get_context to understand the repository, build a structured task
specification, call codex_generate to produce the implementation, review
the output, then call apply_patch to write the file.

Task: <describe your coding task here>
```

---

## Example Workflow

See [`examples/exampleWorkflow.md`](examples/exampleWorkflow.md) for a
complete end-to-end walkthrough of the "Add a login endpoint" scenario.

---

## License

MIT
