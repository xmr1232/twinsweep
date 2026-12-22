import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { connect } from "node:net";
import { createServer } from "../src/server";

let server: ReturnType<typeof createServer>["server"];
let base = "";
let port = 0;
let root = "";
let qdir = "";
let photo = "";
let copy1 = "";
let copy2 = "";

const exists = async (p: string): Promise<boolean> => {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
};

async function post(route: string, body: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

async function scan(minSize = 1024): Promise<any> {
  const start = await post("/api/scan", { roots: [root], minSize, excludeDirs: ["node_modules"], excludeExts: [".log"] });
  expect(start.status).toBe(200);
  const jobId = start.data.jobId;
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`${base}/api/job/${jobId}`);
    const job: any = await res.json();
    if (job.state !== "running") return job;
    await Bun.sleep(50);
  }
  throw new Error("scan did not finish");
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "twinsweep-api-root-"));
  qdir = await mkdtemp(path.join(os.tmpdir(), "twinsweep-api-q-"));
  await mkdir(path.join(root, "a"), { recursive: true });
  await mkdir(path.join(root, "b"), { recursive: true });
  await mkdir(path.join(root, "c"), { recursive: true });
  await mkdir(path.join(root, "node_modules"), { recursive: true });
  const x = Buffer.alloc(150_000, 67);
  photo = path.join(root, "a", "photo.jpg");
  copy1 = path.join(root, "b", "photo-copy.jpg");
  copy2 = path.join(root, "c", "photo-backup.jpg");
  await writeFile(photo, x);
  await writeFile(copy1, x);
  await writeFile(copy2, x);
  await writeFile(path.join(root, "a", "unique.bin"), Buffer.alloc(150_000, 68));
  await writeFile(path.join(root, "node_modules", "lib1.js"), "x".repeat(5000));
  await writeFile(path.join(root, "b", "lib2.js"), "x".repeat(5000));
  const s = createServer({ port: 0, quarantineDir: qdir });
  server = s.server;
  base = s.url;
  port = s.port;
});

function rawRequest(request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(request));
    let data = "";
    socket.on("data", (chunk) => (data += chunk.toString()));
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
}

afterAll(async () => {
  try { server.stop(true); } catch {}
  await rm(root, { recursive: true, force: true });
  await rm(qdir, { recursive: true, force: true });
});

describe("HTTP API", () => {
  test("serves the UI and health endpoint", async () => {
    const html = await fetch(base + "/");
    expect(html.status).toBe(200);
    const text = await html.text();
    expect(text).toContain("TwinSweep");
    const health: any = await (await fetch(base + "/api/health")).json();
    expect(health.ok).toBe(true);
    expect(health.platform).toBe(process.platform);
    const home: any = await (await fetch(base + "/api/home")).json();
    expect(Array.isArray(home.shortcuts)).toBe(true);
  });

  test("validates folder paths", async () => {
    const good = await post("/api/validate-dir", { path: root });
    expect(good.data.ok).toBe(true);
    expect(good.data.path).toBe(root);
    const bad = await post("/api/validate-dir", { path: path.join(root, "missing-folder") });
    expect(bad.data.ok).toBe(false);
    const file = await post("/api/validate-dir", { path: photo });
    expect(file.data.ok).toBe(false);
  });

  test("rejects scans without valid roots", async () => {
    const res = await post("/api/scan", { roots: [] });
    expect(res.status).toBe(400);
  });

  test("blocks cross-origin POSTs, non-JSON POSTs and foreign Host headers", async () => {
    // A malicious page sending a "simple" text/plain POST with a foreign Origin must not reach the API.
    const foreignOrigin = await fetch(base + "/api/quarantine/purge", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://evil.example" },
      body: "{}",
    });
    expect(foreignOrigin.status).toBe(403);

    const plainText = await fetch(base + "/api/quarantine/purge", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "{}",
    });
    expect(plainText.status).toBe(415);

    // DNS-rebinding style request: valid content type, but Host is not loopback.
    const rebinding = await rawRequest(
      `POST /api/quarantine/purge HTTP/1.1\r\nHost: evil.example:${port}\r\nContent-Type: application/json\r\nOrigin: http://evil.example:${port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
    );
    expect(rebinding.startsWith("HTTP/1.1 403")).toBe(true);

    const badHostGet = await rawRequest(`GET /api/home HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`);
    expect(badHostGet.startsWith("HTTP/1.1 403")).toBe(true);

    // Same-origin browser requests still work.
    const sameOrigin = await fetch(base + "/api/validate-dir", {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({ path: root }),
    });
    expect(sameOrigin.status).toBe(200);
  });

  test("finds duplicate groups and reports wasted space", async () => {
    const job = await scan();
    expect(job.state).toBe("done");
    expect(job.result.groups.length).toBe(1);
    const g = job.result.groups[0];
    expect(g.files.length).toBe(3);
    expect(g.wasted).toBe(300_000);
    expect(g.files.some((f: any) => f.name === "unique.bin")).toBe(false);
    expect(g.files.some((f: any) => f.name.startsWith("lib"))).toBe(false);
  });

  test("quarantine moves files, undo restores them byte-for-byte", async () => {
    const before = await readFile(copy1);
    const act = await post("/api/action", { paths: [copy1], mode: "quarantine" });
    expect(act.status).toBe(200);
    expect(act.data.ok).toBe(true);
    expect(act.data.moved).toBe(1);
    expect(act.data.freedBytes).toBe(150_000);
    expect(act.data.movedPaths).toEqual([copy1]);
    expect(typeof act.data.batchId).toBe("string");
    expect(await exists(copy1)).toBe(false);

    const list: any = await (await fetch(base + "/api/quarantine")).json();
    expect(list.count).toBe(1);
    expect(list.batches.length).toBe(1);

    // Refuses to act on files inside quarantine.
    const bad = await post("/api/action", { paths: [act.data.batchId], mode: "quarantine" });
    expect(bad.status).toBe(400);

    const restored = await post("/api/restore", { batchId: act.data.batchId });
    expect(restored.data.restored).toBe(1);
    expect(restored.data.failed).toBe(0);
    expect(await exists(copy1)).toBe(true);
    expect((await readFile(copy1)).equals(before)).toBe(true);

    const after: any = await (await fetch(base + "/api/quarantine")).json();
    expect(after.count).toBe(0);
  });

  test("restore does not overwrite a file that reappeared at the original path", async () => {
    const act = await post("/api/action", { paths: [copy2], mode: "quarantine" });
    expect(act.data.moved).toBe(1);
    await writeFile(copy2, "new content at original path");
    const restored = await post("/api/restore", { batchId: act.data.batchId });
    expect(restored.data.restored).toBe(0);
    expect(restored.data.failed).toBe(1);
    expect(await readFile(copy2, "utf8")).toBe("new content at original path");
    // Cleanup the stuck batch.
    const purge = await post("/api/quarantine/purge", {});
    expect(purge.data.ok).toBe(true);
    const list: any = await (await fetch(base + "/api/quarantine")).json();
    expect(list.count).toBe(0);
  });

  test("rejects missing paths and unknown modes", async () => {
    const missing = await post("/api/action", { paths: [path.join(root, "nope.txt")], mode: "quarantine" });
    expect(missing.status).toBe(400);
    const mode = await post("/api/action", { paths: [photo], mode: "explode" });
    expect(mode.status).toBe(400);
  });

  test("trash mode removes files (Recycle Bin on Windows, unlink elsewhere)", async () => {
    const extra = path.join(root, "c", "trash-me.txt");
    await writeFile(extra, "trash me please ".repeat(50));
    const act = await post("/api/action", { paths: [extra], mode: "trash" });
    expect(act.status).toBe(200);
    expect(act.data.moved).toBe(1);
    expect(act.data.movedPaths).toEqual([extra]);
    expect(await exists(extra)).toBe(false);
  });

  test("scan can be cancelled", async () => {
    const start = await post("/api/scan", { roots: [root], minSize: 0 });
    const cancel = await post(`/api/job/${start.data.jobId}/cancel`, {});
    expect(cancel.data.ok).toBe(true);
    let job: any = null;
    for (let i = 0; i < 100; i++) {
      job = await (await fetch(`${base}/api/job/${start.data.jobId}`)).json();
      if (job.state !== "running") break;
      await Bun.sleep(30);
    }
    // A tiny folder may finish before the cancel arrives; both outcomes are valid.
    expect(["cancelled", "done"]).toContain(job.state);
  });

  test("unknown job returns 404", async () => {
    const res = await fetch(base + "/api/job/doesnotexist");
    expect(res.status).toBe(404);
  });
});
