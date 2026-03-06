/**
 * contextStore.ts
 *
 * In-memory store for the repository index built by contextIndexer.ts.
 *
 * Responsibilities:
 *   - Hold the set of FileMetadata records built during indexing.
 *   - Provide fast lookup by file path.
 *   - Expose iteration helpers used by contextSelector and targetFilePredictor.
 *
 * The store is intentionally kept in memory (not persisted to disk) so the
 * plugin stays stateless across restarts.  For large repositories a future
 * version could serialize to a .codex-index.json file.
 */

// ── Types ────────────────────────────────────────────────────────────────────

export interface FileMetadata {
  /** Relative path from repo root, e.g. "src/routes/users.ts". */
  file: string;

  /** One-line plain-English description of what the file does. */
  summary: string;

  /** Identifiers exported by the file (functions, classes, constants). */
  exports: string[];

  /** Module specifiers imported by the file. */
  imports: string[];

  /**
   * The first `max_snippet_tokens` worth of content for context injection.
   * Populated lazily by contextSelector when needed.
   */
  snippet?: string;

  /** File size in bytes, used to skip very large files. */
  sizeBytes: number;

  /** Last-modified timestamp (ms since epoch) from the filesystem. */
  lastModifiedMs: number;
}

// ── Store implementation ─────────────────────────────────────────────────────

class ContextStore {
  private index: Map<string, FileMetadata> = new Map();

  /** Replace the entire index (called after a full re-index). */
  setAll(entries: FileMetadata[]): void {
    this.index.clear();
    for (const entry of entries) {
      this.index.set(entry.file, entry);
    }
  }

  /** Upsert a single entry (useful for incremental updates). */
  upsert(entry: FileMetadata): void {
    this.index.set(entry.file, entry);
  }

  /** Remove a file from the index (e.g. after deletion). */
  remove(file: string): void {
    this.index.delete(file);
  }

  /** Retrieve metadata for a specific file path, or undefined if not indexed. */
  get(file: string): FileMetadata | undefined {
    return this.index.get(file);
  }

  /** Return all indexed entries as an array. */
  all(): FileMetadata[] {
    return Array.from(this.index.values());
  }

  /** Total number of indexed files. */
  size(): number {
    return this.index.size;
  }

  /** True when the store contains at least one entry. */
  isPopulated(): boolean {
    return this.index.size > 0;
  }

  /** Clear the entire index. */
  clear(): void {
    this.index.clear();
  }
}

// ── Singleton export ─────────────────────────────────────────────────────────

export const contextStore = new ContextStore();
