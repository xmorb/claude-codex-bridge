/**
 * contextSelector.ts
 *
 * Selects the most relevant files from the repository index for a given task.
 *
 * Ranking heuristics (additive score):
 *
 *   1. Filename match      – task keywords appear in the file path
 *   2. Summary overlap     – keyword intersection with the file's summary text
 *   3. Export overlap      – task keywords match exported identifiers
 *   4. Import relationship – target file imports (or is imported by) this file
 *   5. Same directory      – file is co-located with the target file
 *   6. Recency bonus       – recently modified files get a small score boost
 *
 * No external NLP library is required; the ranker uses token-based overlap
 * which is fast and deterministic.
 */

import path from "path";
import fs from "fs";
import { contextStore, FileMetadata } from "./contextStore";
import { config, repoRoot } from "./config";
import { logger } from "./logger";

// ── Types ────────────────────────────────────────────────────────────────────

export interface ContextFile {
  file: string;
  summary: string;
  snippet: string;
  relevance_score: number;
}

// ── Token helpers ────────────────────────────────────────────────────────────

/** Convert a string to a normalised set of lowercase tokens. */
function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9]/g, " ")
      .split(/\s+/)
      .filter((t) => t.length > 2)
  );
}

function jaccardOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection++;
  }
  const union = new Set([...a, ...b]).size;
  return intersection / union;
}

// ── Scoring ──────────────────────────────────────────────────────────────────

interface ScoredEntry {
  meta: FileMetadata;
  score: number;
}

function scoreEntry(
  meta: FileMetadata,
  taskTokens: Set<string>,
  targetFile: string | undefined,
  targetImports: Set<string>
): number {
  let score = 0;

  const fileTokens = tokenize(meta.file);
  const summaryTokens = tokenize(meta.summary);
  const exportTokens = tokenize(meta.exports.join(" "));
  const importTokens = new Set(meta.imports.map((i) => i.toLowerCase()));

  // 1. Filename match (strong signal – weight 3)
  score += jaccardOverlap(taskTokens, fileTokens) * 3;

  // 2. Summary overlap (weight 2)
  score += jaccardOverlap(taskTokens, summaryTokens) * 2;

  // 3. Export name overlap (weight 2)
  score += jaccardOverlap(taskTokens, exportTokens) * 2;

  // 4. Import relationship (weight 2.5)
  if (targetFile) {
    const targetBase = path.basename(targetFile, path.extname(targetFile));
    // This file imports the target file.
    for (const imp of meta.imports) {
      if (imp.includes(targetBase)) {
        score += 2.5;
        break;
      }
    }
    // The target file imports this file.
    const thisBase = path.basename(meta.file, path.extname(meta.file));
    if (targetImports.has(thisBase)) score += 2.5;
  }

  // 5. Same directory as target file (weight 1)
  if (targetFile) {
    const targetDir = path.dirname(targetFile);
    const fileDir = path.dirname(meta.file);
    if (fileDir === targetDir) score += 1;
    // Parent directory match.
    if (
      targetDir.startsWith(fileDir + path.sep) ||
      fileDir.startsWith(targetDir + path.sep)
    ) {
      score += 0.5;
    }
  }

  // 6. Recency bonus (weight 0.3) – normalise to last 7 days.
  const ageMs = Date.now() - meta.lastModifiedMs;
  const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
  if (ageMs < sevenDaysMs) {
    score += (1 - ageMs / sevenDaysMs) * 0.3;
  }

  return score;
}

/** Read the imports of the target file so we can factor in import-graph proximity. */
function getTargetImports(targetFile: string): Set<string> {
  const meta = contextStore.get(targetFile);
  if (meta) {
    return new Set(
      meta.imports.map((i) => path.basename(i, path.extname(i)).toLowerCase())
    );
  }

  // Fallback: read the file directly if it isn't indexed yet.
  const absPath = path.join(repoRoot, targetFile);
  try {
    const content = fs.readFileSync(absPath, "utf-8");
    const importPattern = /import\s+.*?\s+from\s+['"]([^'"]+)['"]/g;
    const results = new Set<string>();
    let match: RegExpExecArray | null;
    while ((match = importPattern.exec(content)) !== null) {
      results.add(path.basename(match[1], path.extname(match[1])).toLowerCase());
    }
    return results;
  } catch {
    return new Set();
  }
}

// ── Public API ───────────────────────────────────────────────────────────────

export interface SelectContextOptions {
  taskDescription: string;
  targetFile?: string;
  limit?: number;
}

/**
 * Return up to `limit` context files ranked by relevance to `taskDescription`.
 * Files that match `targetFile` exactly are excluded (Codex will generate that
 * file, not read it as context).
 */
export function selectContext(options: SelectContextOptions): ContextFile[] {
  const { taskDescription, targetFile, limit = config.context_file_limit } = options;

  if (!contextStore.isPopulated()) {
    logger.warn("context_selector", "Context store is empty – run indexRepository first.");
    return [];
  }

  const taskTokens = tokenize(taskDescription);
  const targetImports = targetFile ? getTargetImports(targetFile) : new Set<string>();

  const scored: ScoredEntry[] = contextStore
    .all()
    .filter((m) => m.file !== targetFile) // Exclude the target file itself.
    .map((meta) => ({
      meta,
      score: scoreEntry(meta, taskTokens, targetFile, targetImports),
    }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  logger.debug("context_selector", `Selected ${scored.length} context files`, {
    files: scored.map((s) => ({ file: s.meta.file, score: s.score.toFixed(3) })),
  });

  return scored.map(({ meta, score }) => ({
    file: meta.file,
    summary: meta.summary,
    snippet: meta.snippet ?? "",
    relevance_score: Math.round(score * 1000) / 1000,
  }));
}
