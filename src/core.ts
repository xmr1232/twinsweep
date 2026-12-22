import { promises as fs } from "node:fs";
import * as path from "node:path";

export interface FileEntry {
  path: string;
  name: string;
  dir: string;
  size: number;
  mtimeMs: number;
}

export interface DuplicateGroup {
  id: string;
  size: number;
  hash: string;
  files: FileEntry[];
  wasted: number;
}

export interface ScanProgress {
  phase: "walking" | "hashing" | "done";
  scannedFiles: number;
  candidateFiles: number;
  hashedFiles: number;
  totalToHash: number;
  hashedBytes: number;
}

export interface ScanResult {
  groups: DuplicateGroup[];
  scannedFiles: number;
  totalBytes: number;
  candidateFiles: number;
  hashedFiles: number;
  hashedBytes: number;
  skipped: number;
  durationMs: number;
}

export interface ScanOptions {
  roots: string[];
  minSize?: number;
  excludeDirs?: string[];
  excludeExts?: string[];
  includeHidden?: boolean;
}

export interface ScanHooks {
  onProgress?: (progress: ScanProgress) => void;
  signal?: AbortSignal;
}

export type KeepStrategy = "oldest" | "newest" | "shortest";

export const DEFAULT_EXCLUDE_DIRS = [
  "node_modules",
  ".git",
  "$RECYCLE.BIN",
  "System Volume Information",
  ".twinsweep",
];

export class ScanCancelled extends Error {
  constructor() {
    super("Scan cancelled");
    this.name = "ScanCancelled";
  }
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = n;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  const digits = i === 0 || value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${units[i]}`;
}

const READ_CHUNK = 1024 * 1024;
const QUICK_WINDOW = 64 * 1024;

/** Full SHA-256 of a file, streamed in 1 MB chunks. */
export async function hashFile(filePath: string): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256");
  const fh = await fs.open(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(READ_CHUNK);
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, READ_CHUNK, null);
      if (bytesRead <= 0) break;
      hasher.update(buf.subarray(0, bytesRead));
    }
  } finally {
    await fh.close();
  }
  return hasher.digest("hex");
}

/**
 * Cheap fingerprint: for small files this is the full SHA-256 ("F:" prefix).
 * For larger files it hashes the first and last 64 KB plus the size ("P:" prefix).
 */
export async function quickHash(filePath: string, size: number): Promise<string> {
  if (size <= QUICK_WINDOW * 2) return "F:" + (await hashFile(filePath));
  const fh = await fs.open(filePath, "r");
  try {
    const head = Buffer.alloc(QUICK_WINDOW);
    await fh.read(head, 0, QUICK_WINDOW, 0);
    const tail = Buffer.alloc(QUICK_WINDOW);
    await fh.read(tail, 0, QUICK_WINDOW, size - QUICK_WINDOW);
    const digest = new Bun.CryptoHasher("sha256")
      .update(head)
      .update(tail)
      .update(String(size))
      .digest("hex");
    return "P:" + digest;
  } finally {
    await fh.close();
  }
}

export interface WalkResult {
  bySize: Map<number, FileEntry[]>;
  scannedFiles: number;
  totalBytes: number;
  skipped: number;
}

export async function collectFiles(
  opts: ScanOptions,
  onProgress?: (scannedFiles: number) => void,
  checkAbort: () => void = () => {},
): Promise<WalkResult> {
  const roots = (opts.roots ?? []).map((r) => path.resolve(String(r).trim())).filter(Boolean);
  const minSize = Math.max(0, opts.minSize ?? 0);
  const includeHidden = !!opts.includeHidden;
  const excludeDirs = new Set(
    (opts.excludeDirs ?? DEFAULT_EXCLUDE_DIRS)
      .map((s) => String(s).trim().replace(/[\\/]+$/, "").toLowerCase())
      .filter(Boolean),
  );
  const excludeExts = new Set(
    (opts.excludeExts ?? [])
      .map((s) => {
        let v = String(s).trim().toLowerCase();
        if (!v) return "";
        if (!v.startsWith(".")) v = "." + v;
        return v;
      })
      .filter(Boolean),
  );

  const bySize = new Map<number, FileEntry[]>();
  let scannedFiles = 0;
  let totalBytes = 0;
  let skipped = 0;
  const stack: string[] = [];
  const seen = new Set<string>();
  const seenFiles = new Set<string>();

  const considerFile = async (full: string) => {
    const name = path.basename(full);
    if (!includeHidden && name.startsWith(".")) return;
    const ext = path.extname(name).toLowerCase();
    if (ext && excludeExts.has(ext)) return;
    // A file root can also be reached through a folder root; count each path once.
    const fileKey = process.platform === "win32" ? full.toLowerCase() : full;
    if (seenFiles.has(fileKey)) return;
    seenFiles.add(fileKey);
    let st;
    try {
      st = await fs.stat(full);
    } catch {
      skipped++;
      return;
    }
    if (!st.isFile()) return;
    scannedFiles++;
    totalBytes += st.size;
    if (st.size < minSize) return;
    const entry: FileEntry = { path: full, name, dir: path.dirname(full), size: st.size, mtimeMs: st.mtimeMs };
    const list = bySize.get(st.size);
    if (list) list.push(entry);
    else bySize.set(st.size, [entry]);
  };

  for (const root of roots) {
    let st;
    try {
      st = await fs.stat(root);
    } catch {
      skipped++;
      continue;
    }
    if (st.isDirectory()) stack.push(root);
    else if (st.isFile()) await considerFile(root);
    else skipped++;
  }

  let dirsVisited = 0;
  while (stack.length > 0) {
    checkAbort();
    const dir = stack.pop() as string;
    const key = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);

    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      skipped++;
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isSymbolicLink()) {
        skipped++;
        continue;
      }
      if (ent.isDirectory()) {
        if (!includeHidden && ent.name.startsWith(".")) continue;
        if (excludeDirs.has(ent.name.toLowerCase())) continue;
        stack.push(full);
        continue;
      }
      if (!ent.isFile()) continue;
      await considerFile(full);
    }
    dirsVisited++;
    if (dirsVisited % 4 === 0) onProgress?.(scannedFiles);
  }
  onProgress?.(scannedFiles);

  return { bySize, scannedFiles, totalBytes, skipped };
}

export async function findDuplicates(opts: ScanOptions, hooks: ScanHooks = {}): Promise<ScanResult> {
  const startedAt = Date.now();
  const progress: ScanProgress = {
    phase: "walking",
    scannedFiles: 0,
    candidateFiles: 0,
    hashedFiles: 0,
    totalToHash: 0,
    hashedBytes: 0,
  };
  let lastEmit = 0;
  const emit = (force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 100) return;
    lastEmit = now;
    hooks.onProgress?.({ ...progress });
  };
  const checkAbort = () => {
    if (hooks.signal?.aborted) throw new ScanCancelled();
  };

  const walked = await collectFiles(
    opts,
    (scanned) => {
      progress.scannedFiles = scanned;
      emit();
    },
    checkAbort,
  );

  // Stage 1: group by exact byte size. Only size collisions can be duplicates.
  const candidateGroups: FileEntry[][] = [];
  let candidateFiles = 0;
  for (const list of walked.bySize.values()) {
    if (list.length > 1) {
      candidateGroups.push(list);
      candidateFiles += list.length;
    }
  }
  progress.candidateFiles = candidateFiles;
  progress.totalToHash = candidateFiles;
  progress.phase = "hashing";
  emit(true);

  let skipped = walked.skipped;

  // Stage 2: cheap fingerprint (full hash for small files, head+tail for large ones).
  const quickBuckets = new Map<string, FileEntry[]>();
  for (const list of candidateGroups) {
    for (const f of list) {
      checkAbort();
      progress.hashedFiles++;
      progress.hashedBytes += f.size;
      try {
        const key = await quickHash(f.path, f.size);
        const bucket = quickBuckets.get(key);
        if (bucket) bucket.push(f);
        else quickBuckets.set(key, [f]);
      } catch {
        skipped++;
      }
      emit();
    }
  }

  // Stage 3: full SHA-256 for remaining collisions only.
  const fullBuckets = new Map<string, FileEntry[]>();
  const addFull = (hash: string, f: FileEntry) => {
    const bucket = fullBuckets.get(hash);
    if (bucket) bucket.push(f);
    else fullBuckets.set(hash, [f]);
  };
  for (const [key, list] of quickBuckets) {
    if (list.length < 2) continue;
    if (key.startsWith("F:")) {
      const hash = key.slice(2);
      for (const f of list) addFull(hash, f);
      continue;
    }
    for (const f of list) {
      checkAbort();
      progress.totalToHash++;
      try {
        addFull(await hashFile(f.path), f);
      } catch {
        skipped++;
      }
      progress.hashedFiles++;
      emit();
    }
  }

  const groups: DuplicateGroup[] = [];
  for (const [hash, list] of fullBuckets) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.length - b.path.length || a.path.localeCompare(b.path));
    const size = list[0].size;
    groups.push({ id: hash.slice(0, 12), size, hash, files: list, wasted: size * (list.length - 1) });
  }
  groups.sort((a, b) => b.wasted - a.wasted || b.size - a.size || a.files[0].name.localeCompare(b.files[0].name));

  progress.phase = "done";
  emit(true);
  return {
    groups,
    scannedFiles: walked.scannedFiles,
    totalBytes: walked.totalBytes,
    candidateFiles,
    hashedFiles: progress.hashedFiles,
    hashedBytes: progress.hashedBytes,
    skipped,
    durationMs: Date.now() - startedAt,
  };
}

/** Index of the copy worth keeping for a given strategy. */
export function keepIndex(files: FileEntry[], strategy: KeepStrategy): number {
  if (files.length === 0) return -1;
  const better = (a: FileEntry, b: FileEntry): boolean => {
    switch (strategy) {
      case "newest":
        return a.mtimeMs > b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.path.length < b.path.length);
      case "shortest":
        return a.path.length < b.path.length || (a.path.length === b.path.length && a.mtimeMs < b.mtimeMs);
      case "oldest":
      default:
        return a.mtimeMs < b.mtimeMs || (a.mtimeMs === b.mtimeMs && a.path.length < b.path.length);
    }
  };
  let best = 0;
  for (let i = 1; i < files.length; i++) {
    if (better(files[i], files[best])) best = i;
  }
  return best;
}

/** Paths to remove: every copy except the one chosen by the strategy. */
export function selectForRemoval(files: FileEntry[], strategy: KeepStrategy): string[] {
  const keep = keepIndex(files, strategy);
  return files.filter((_, i) => i !== keep).map((f) => f.path);
}
