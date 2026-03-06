/**
 * contextIndexer.ts
 *
 * Walks the repository file tree, parses each source file, and populates the
 * contextStore with FileMetadata records.
 *
 * Parsing strategy (no heavy AST parser required):
 *   - Regex-based export detection  →  export function/class/const/type/interface
 *   - Regex-based import detection  →  import ... from "..."  /  require("...")
 *   - Summary generation            →  first JSDoc/block comment OR first line
 *                                      of the file, truncated to 120 chars.
 *
 * The indexer deliberately avoids TypeScript compiler API dependencies so it
 * works in any Node.js environment without a tsconfig.
 */

import fs from "fs";
import path from "path";
import { config, repoRoot } from "./config";
import { contextStore, FileMetadata } from "./contextStore";
import { logger } from "./logger";

// ── Constants ────────────────────────────────────────────────────────────────

const MAX_FILE_SIZE_BYTES = 512 * 1024; // 512 KB – skip very large files

/** Source file extensions that are worth indexing. */
const INDEXABLE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs",
  ".py", ".go", ".rs", ".java", ".rb", ".cs",
  ".json", ".yaml", ".yml", ".toml",
]);

/** Default patterns to skip during traversal. */
const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", ".next",
  ".nuxt", "coverage", "__pycache__", ".venv", "venv",
  ".tox", "target", "vendor",
]);

// ── Regex patterns ───────────────────────────────────────────────────────────

const EXPORT_PATTERNS = [
  /export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|type|interface|enum)\s+(\w+)/g,
  /export\s*\{\s*([^}]+)\s*\}/g,
  /module\.exports\s*=\s*\{([^}]+)\}/g,
  /^def\s+(\w+)/gm,               // Python functions
  /^class\s+(\w+)/gm,             // Python/Go/Java classes
  /^func\s+(\w+)/gm,              // Go functions
  /^pub\s+fn\s+(\w+)/gm,          // Rust public functions
];

const IMPORT_PATTERNS = [
  /import\s+.*?\s+from\s+['"]([^'"]+)['"]/g,
  /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /^import\s+['"]([^'"]+)['"]/gm,           // side-effect imports
  /^from\s+['"]?(\S+)['"]?\s+import/gm,     // Python from X import
  /^import\s+"([^"]+)"/gm,                  // Go imports
  /^use\s+([\w:]+)/gm,                      // Rust use
];

// ── Helpers ──────────────────────────────────────────────────────────────────

function shouldIgnore(relPath: string): boolean {
  const parts = relPath.split(path.sep);

  // Check against configured ignore patterns (simple prefix/suffix match).
  for (const pattern of config.index_ignore_patterns) {
    if (relPath.includes(pattern)) return true;
  }

  // Skip default ignored directories anywhere in the path.
  for (const part of parts) {
    if (DEFAULT_IGNORE_DIRS.has(part)) return true;
    if (part.startsWith(".") && part !== "." && parts.indexOf(part) === 0) {
      return true;
    }
  }

  return false;
}

function extractMatches(content: string, patterns: RegExp[]): string[] {
  const results = new Set<string>();

  for (const pattern of patterns) {
    // Reset lastIndex for global regexes.
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(content)) !== null) {
      if (match[1]) {
        // Handle comma-separated export lists like export { a, b, c }
        const parts = match[1].split(",").map((s) => s.trim().split(/\s+as\s+/)[0].trim());
        for (const p of parts) {
          if (p && /^\w+$/.test(p)) results.add(p);
        }
      }
    }
  }

  return Array.from(results);
}

function extractSummary(content: string, filePath: string): string {
  // 1. Try JSDoc / block comment at the top of the file.
  const jsdocMatch = content.match(/^(?:\/\*\*[\s\S]*?\*\/|\/\*[\s\S]*?\*\/|#\s+.+)/);
  if (jsdocMatch) {
    const raw = jsdocMatch[0]
      .replace(/^\/\*+/, "")
      .replace(/\*+\/$/, "")
      .replace(/^\s*\*\s?/gm, "")
      .replace(/^#+\s*/gm, "")
      .trim()
      .split("\n")[0]
      .trim();
    if (raw.length > 10) return raw.slice(0, 120);
  }

  // 2. First non-empty, non-import line.
  const lines = content.split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (
      trimmed.length > 10 &&
      !trimmed.startsWith("import") &&
      !trimmed.startsWith("require") &&
      !trimmed.startsWith("//") &&
      !trimmed.startsWith("*") &&
      !trimmed.startsWith("from")
    ) {
      return trimmed.slice(0, 120);
    }
  }

  // 3. Fallback: derive from filename.
  return `File: ${path.basename(filePath)}`;
}

function truncateToTokens(content: string, maxTokens: number): string {
  // Rough approximation: 1 token ≈ 4 characters for code.
  const maxChars = maxTokens * 4;
  if (content.length <= maxChars) return content;
  return content.slice(0, maxChars) + "\n// ... (truncated)";
}

function parseFile(absPath: string, relPath: string): FileMetadata | null {
  let content: string;

  try {
    const stat = fs.statSync(absPath);
    if (stat.size > MAX_FILE_SIZE_BYTES) {
      logger.debug("context_indexer", `Skipping large file: ${relPath}`);
      return null;
    }

    content = fs.readFileSync(absPath, "utf-8");

    return {
      file: relPath,
      summary: extractSummary(content, relPath),
      exports: extractMatches(content, EXPORT_PATTERNS),
      imports: extractMatches(content, IMPORT_PATTERNS),
      snippet: truncateToTokens(content, config.max_snippet_tokens),
      sizeBytes: stat.size,
      lastModifiedMs: stat.mtimeMs,
    };
  } catch (err) {
    logger.warn("context_indexer", `Failed to parse file: ${relPath}`, {
      error: (err as Error).message,
    });
    return null;
  }
}

// ── Traversal ────────────────────────────────────────────────────────────────

function walkDir(dir: string, rootDir: string, results: string[]): void {
  let entries: fs.Dirent[];

  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const absPath = path.join(dir, entry.name);
    const relPath = path.relative(rootDir, absPath);

    if (shouldIgnore(relPath)) continue;

    if (entry.isDirectory()) {
      walkDir(absPath, rootDir, results);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (INDEXABLE_EXTENSIONS.has(ext)) {
        results.push(absPath);
      }
    }
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

/**
 * Perform a full repository index.
 * Clears the existing contextStore and rebuilds it from scratch.
 *
 * @param root  Absolute path to the repository root.  Defaults to `repoRoot`.
 */
export async function indexRepository(root: string = repoRoot): Promise<void> {
  logger.info("context_indexer", `Starting repository index at: ${root}`);

  const allFiles: string[] = [];
  walkDir(root, root, allFiles);

  logger.info("context_indexer", `Found ${allFiles.length} indexable files`);

  const entries: FileMetadata[] = [];
  for (const absPath of allFiles) {
    const relPath = path.relative(root, absPath);
    const meta = parseFile(absPath, relPath);
    if (meta) entries.push(meta);
  }

  contextStore.setAll(entries);

  logger.info("context_indexer", `Index complete. Indexed ${entries.length} files.`);
}

/**
 * Re-index a single file (e.g. after it has been modified by apply_patch).
 */
export function reindexFile(absPath: string, root: string = repoRoot): void {
  const relPath = path.relative(root, absPath);
  const meta = parseFile(absPath, relPath);
  if (meta) {
    contextStore.upsert(meta);
    logger.debug("context_indexer", `Re-indexed: ${relPath}`);
  }
}
