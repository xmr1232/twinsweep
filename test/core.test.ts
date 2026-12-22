import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtemp, mkdir, writeFile, utimes, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
  findDuplicates,
  selectForRemoval,
  keepIndex,
  formatBytes,
  collectFiles,
  ScanCancelled,
  type FileEntry,
} from "../src/core";

let root = "";
const SIZE = 200_000;

function oldDate(iso: string): Date {
  return new Date(iso);
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "twinsweep-core-"));
  await mkdir(path.join(root, "a"));
  await mkdir(path.join(root, "b"));
  await mkdir(path.join(root, "c", "deep"), { recursive: true });
  await mkdir(path.join(root, "node_modules"), { recursive: true });
  await mkdir(path.join(root, ".hidden"), { recursive: true });

  const x = Buffer.alloc(SIZE, 65); // 'A'
  const y = Buffer.alloc(SIZE, 66); // 'B' - same size, different bytes
  const photo = path.join(root, "a", "photo.bin");
  const copy1 = path.join(root, "b", "copy1.jpg");
  const copy2 = path.join(root, "c", "deep", "copy2.jpg");
  await writeFile(photo, x);
  await writeFile(copy1, x);
  await writeFile(copy2, x);
  await writeFile(path.join(root, "a", "unique.bin"), y);

  // Distinct modification times: photo oldest, copy1 middle, copy2 newest.
  await utimes(photo, oldDate("2020-01-01T00:00:00Z"), oldDate("2020-01-01T00:00:00Z"));
  await utimes(copy1, oldDate("2021-06-01T00:00:00Z"), oldDate("2021-06-01T00:00:00Z"));
  await utimes(copy2, oldDate("2022-12-01T00:00:00Z"), oldDate("2022-12-01T00:00:00Z"));

  // Tiny duplicates (below the 1 KB default).
  await writeFile(path.join(root, "a", "small1.txt"), "tiny duplicate");
  await writeFile(path.join(root, "b", "small2.txt"), "tiny duplicate");

  // Excluded folder duplicates.
  await writeFile(path.join(root, "node_modules", "vendor.js"), "module.exports = 1;".repeat(200));
  await writeFile(path.join(root, "a", "vendor.js"), "module.exports = 1;".repeat(200));

  // Hidden folder duplicates.
  await writeFile(path.join(root, ".hidden", "h1.dat"), "h".repeat(4000));
  await writeFile(path.join(root, ".hidden", "h2.dat"), "h".repeat(4000));

  // Excluded extension duplicates.
  await writeFile(path.join(root, "a", "one.log"), "log line ".repeat(300));
  await writeFile(path.join(root, "b", "two.log"), "log line ".repeat(300));
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

describe("findDuplicates", () => {
  test("finds exact duplicates, rejects same-size files with different content, respects filters", async () => {
    const res = await findDuplicates({
      roots: [root],
      minSize: 1024,
      excludeDirs: ["node_modules"],
      excludeExts: [".log"],
    });
    expect(res.groups.length).toBe(1);
    const g = res.groups[0];
    expect(g.files.length).toBe(3);
    expect(g.size).toBe(SIZE);
    expect(g.wasted).toBe(SIZE * 2);
    expect(g.files.map((f) => f.name)).toEqual(["photo.bin", "copy1.jpg", "copy2.jpg"]);
    expect(g.files.some((f) => f.name === "unique.bin")).toBe(false);
    expect(g.files.some((f) => f.name === "vendor.js")).toBe(false);
    expect(g.files.some((f) => f.name.startsWith("h"))).toBe(false);
    expect(g.files.some((f) => f.name.endsWith(".log"))).toBe(false);
    expect(res.scannedFiles).toBeGreaterThan(0);
    expect(res.durationMs).toBeGreaterThanOrEqual(0);
  });

  test("includes hidden files and excluded extensions when asked, with minSize 0", async () => {
    const res = await findDuplicates({ roots: [root], minSize: 0, includeHidden: true });
    const names = res.groups.map((g) => g.files[0].name).sort();
    expect(names).toContain("photo.bin");
    expect(names).toContain(".log".length > 0 ? "one.log" : "one.log");
    expect(names).toContain("h1.dat");
    expect(names).toContain("small1.txt");
    // node_modules is still excluded by the default folder list.
    expect(res.groups.some((g) => g.files.some((f) => f.name === "vendor.js"))).toBe(false);
  });

  test("emits progress updates and ends in the done phase", async () => {
    const phases = new Set<string>();
    let lastHashed = 0;
    const res = await findDuplicates(
      { roots: [root], minSize: 1024, excludeDirs: ["node_modules"] },
      {
        onProgress: (p) => {
          phases.add(p.phase);
          lastHashed = Math.max(lastHashed, p.hashedFiles);
        },
      },
    );
    expect(res.groups.length).toBeGreaterThan(0);
    expect(phases.has("done")).toBe(true);
    expect(lastHashed).toBeGreaterThan(0);
  });

  test("supports cancellation with ScanCancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      findDuplicates({ roots: [root], minSize: 0 }, { signal: controller.signal }),
    ).rejects.toBeInstanceOf(ScanCancelled);
  });

  test("accepts a single file as a root and never counts it twice", async () => {
    const file = path.join(root, "a", "photo.bin");
    const walked = await collectFiles({ roots: [file, root], minSize: 0, excludeDirs: ["node_modules"] });
    const listed = [...walked.bySize.values()].flat().filter((f) => f.path === file);
    expect(listed.length).toBe(1);
    const res = await findDuplicates({ roots: [file, path.join(root, "a")], minSize: 0, excludeDirs: ["node_modules"] });
    for (const g of res.groups) {
      const paths = g.files.map((f) => f.path);
      expect(new Set(paths).size).toBe(paths.length);
    }
  });

  test("missing roots do not throw", async () => {
    const res = await findDuplicates({ roots: [path.join(root, "does-not-exist")], minSize: 0 });
    expect(res.groups.length).toBe(0);
    expect(res.skipped).toBe(1);
  });
});

describe("selection helpers", () => {
  const files: FileEntry[] = [
    { path: "C:/Users/me/Downloads/long/path/photo.bin", name: "photo.bin", dir: "d", size: 10, mtimeMs: 2000 },
    { path: "C:/a/copy1.jpg", name: "copy1.jpg", dir: "d", size: 10, mtimeMs: 1000 },
    { path: "C:/Users/me/Pictures/copy2.jpg", name: "copy2.jpg", dir: "d", size: 10, mtimeMs: 3000 },
  ];

  test("keep oldest / newest / shortest", () => {
    expect(keepIndex(files, "oldest")).toBe(1);
    expect(keepIndex(files, "newest")).toBe(2);
    expect(keepIndex(files, "shortest")).toBe(1);
  });

  test("selectForRemoval removes everything except the kept copy", () => {
    const remove = selectForRemoval(files, "oldest");
    expect(remove.length).toBe(2);
    expect(remove).not.toContain(files[1].path);
    expect(remove).toContain(files[0].path);
    expect(remove).toContain(files[2].path);
  });

  test("shortest keeps the copy with the shortest path", () => {
    const tied: FileEntry[] = [
      { path: "/very/long/path/to/file.bin", name: "file.bin", dir: "d", size: 1, mtimeMs: 500 },
      { path: "/short/file.bin", name: "file.bin", dir: "d", size: 1, mtimeMs: 900 },
    ];
    expect(keepIndex(tied, "shortest")).toBe(1);
  });
});

describe("formatBytes", () => {
  test("formats common sizes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
    expect(formatBytes(1024)).toBe("1.00 KB");
    expect(formatBytes(1536)).toBe("1.50 KB");
    expect(formatBytes(200000)).toBe("195 KB");
    expect(formatBytes(1048576)).toBe("1.00 MB");
    expect(formatBytes(5 * 1024 * 1024 * 1024)).toBe("5.00 GB");
  });
});
