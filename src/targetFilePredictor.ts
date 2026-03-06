/**
 * targetFilePredictor.ts
 *
 * Predicts which repository file is the most likely target for a given task.
 *
 * Strategy (in order of confidence):
 *
 *   1. Explicit path mention  – if the task description contains a string that
 *      matches (case-insensitive) an indexed file path, use it directly.
 *
 *   2. Keyword scoring        – rank all indexed files using the same token-
 *      overlap heuristics as contextSelector, but with an extra weight for
 *      file-path segments matching task keywords (e.g. "auth" → auth.ts).
 *
 *   3. Naming convention map  – map common task verbs to conventional
 *      directory prefixes (e.g. "route" / "endpoint" → src/routes/).
 *
 *   4. Fallback               – return the highest-ranked file from the index,
 *      or null if the store is empty.
 *
 * The result is a single string (relative repo path) or null.
 */

import path from "path";
import { contextStore } from "./contextStore";
import { logger } from "./logger";

// ── Convention map ───────────────────────────────────────────────────────────

/**
 * Maps task-description keywords to directory prefixes that are likely to
 * contain the target file.  Used as a tie-breaker when scores are close.
 */
const CONVENTION_MAP: Array<{ keywords: string[]; dirHints: string[] }> = [
  { keywords: ["route", "endpoint", "handler", "api"],     dirHints: ["routes", "api", "handlers", "controllers"] },
  { keywords: ["model", "schema", "entity", "orm"],        dirHints: ["models", "entities", "schemas", "db"] },
  { keywords: ["service", "business", "logic"],            dirHints: ["services", "lib", "core", "business"] },
  { keywords: ["middleware", "guard", "interceptor"],      dirHints: ["middleware", "guards", "interceptors"] },
  { keywords: ["util", "helper", "common", "shared"],      dirHints: ["utils", "helpers", "common", "shared", "lib"] },
  { keywords: ["config", "setting", "env"],                dirHints: ["config", "configs", "settings"] },
  { keywords: ["test", "spec", "fixture"],                 dirHints: ["test", "tests", "__tests__", "spec", "specs"] },
  { keywords: ["migration", "seed", "database"],           dirHints: ["migrations", "seeds", "db", "database"] },
  { keywords: ["component", "widget", "ui"],               dirHints: ["components", "widgets", "ui", "views"] },
  { keywords: ["hook", "store", "state", "redux", "zustand"], dirHints: ["hooks", "store", "stores", "state"] },
  { keywords: ["type", "interface", "dto", "typings"],     dirHints: ["types", "interfaces", "dtos", "typings"] },
];

// ── Token helpers (duplicated locally to avoid circular deps) ────────────────

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9/._-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

function overlap(a: string[], b: Set<string>): number {
  return a.filter((t) => b.has(t)).length;
}

// ── Scoring ──────────────────────────────────────────────────────────────────

function scoreForTarget(filePath: string, taskTokens: string[], taskTokenSet: Set<string>): number {
  let score = 0;

  const fileTokens = tokenize(filePath);
  const fileTokenSet = new Set(fileTokens);

  // Overlap between task keywords and path segments.
  score += overlap(taskTokens, fileTokenSet) * 2;

  // Bonus for each task token that appears as a standalone path segment.
  const segments = filePath.split(path.sep);
  for (const seg of segments) {
    const segBase = path.basename(seg, path.extname(seg)).toLowerCase();
    if (taskTokenSet.has(segBase)) score += 3;
  }

  // Convention map bonus.
  for (const { keywords, dirHints } of CONVENTION_MAP) {
    const keywordMatch = keywords.some((k) => taskTokenSet.has(k));
    if (keywordMatch) {
      const dirMatch = dirHints.some((hint) =>
        filePath.toLowerCase().includes(`/${hint}/`) ||
        filePath.toLowerCase().startsWith(`${hint}/`)
      );
      if (dirMatch) score += 1.5;
    }
  }

  return score;
}

// ── Explicit mention detection ───────────────────────────────────────────────

function findExplicitMention(taskDescription: string): string | null {
  const all = contextStore.all();
  const lower = taskDescription.toLowerCase();

  // Check if any indexed file path appears verbatim in the task text.
  for (const meta of all) {
    if (lower.includes(meta.file.toLowerCase())) {
      return meta.file;
    }
    // Also match basename without extension (e.g. "auth" → "src/routes/auth.ts").
    const base = path.basename(meta.file, path.extname(meta.file)).toLowerCase();
    if (base.length > 3 && lower.includes(base)) {
      // Higher-confidence check: the word appears as a whole word.
      const pattern = new RegExp(`\\b${base}\\b`);
      if (pattern.test(lower)) {
        return meta.file;
      }
    }
  }

  return null;
}

// ── Public API ───────────────────────────────────────────────────────────────

export interface PredictTargetResult {
  target_file: string | null;
  confidence: "high" | "medium" | "low";
  reason: string;
}

/**
 * Predict the most likely target file for `taskDescription`.
 */
export function predictTargetFile(taskDescription: string): PredictTargetResult {
  if (!contextStore.isPopulated()) {
    logger.warn("target_file_predictor", "Context store is empty.");
    return { target_file: null, confidence: "low", reason: "Repository not indexed." };
  }

  // 1. Explicit mention in the task text.
  const explicit = findExplicitMention(taskDescription);
  if (explicit) {
    logger.debug("target_file_predictor", `Explicit mention found: ${explicit}`);
    return { target_file: explicit, confidence: "high", reason: "Explicit file mention in task description." };
  }

  // 2. Score all indexed files.
  const taskTokens = tokenize(taskDescription);
  const taskTokenSet = new Set(taskTokens);

  const scored = contextStore
    .all()
    .map((meta) => ({
      file: meta.file,
      score: scoreForTarget(meta.file, taskTokens, taskTokenSet),
    }))
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return { target_file: null, confidence: "low", reason: "No files matched task keywords." };
  }

  const top = scored[0];
  const second = scored[1];

  // Confidence is "medium" when the top score is clearly ahead, "low" otherwise.
  const gap = second ? top.score - second.score : top.score;
  const confidence: "high" | "medium" | "low" =
    gap >= 2 ? "medium" : "low";

  logger.debug("target_file_predictor", `Top prediction: ${top.file} (score ${top.score.toFixed(2)})`, {
    top3: scored.slice(0, 3),
  });

  return {
    target_file: top.file,
    confidence,
    reason: `Highest keyword-overlap score (${top.score.toFixed(2)}).`,
  };
}
