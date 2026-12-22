import indexHtml from "./ui/index.html" with { type: "text" };
import stylesCss from "./ui/styles.css" with { type: "text" };
import appJs from "./ui/app.js" with { type: "text" };
import { promises as fs, existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  findDuplicates,
  formatBytes,
  ScanCancelled,
  type ScanOptions,
  type ScanProgress,
  type ScanResult,
} from "./core";

export const VERSION = "1.0.1";
const DEFAULT_PORT = 41730;

type JobState = "running" | "done" | "error" | "cancelled";

interface Job {
  id: string;
  state: JobState;
  progress: ScanProgress;
  result?: ScanResult;
  error?: string;
  createdAt: number;
  finishedAt?: number;
  controller: AbortController;
}

interface QuarantineItem {
  original: string;
  storedName: string;
  size: number;
}

interface QuarantineManifest {
  id: string;
  createdAt: number;
  items: QuarantineItem[];
}

export interface ServerOptions {
  port?: number;
  hostname?: string;
  quarantineDir?: string;
}

interface ActionRequest {
  paths?: unknown;
  mode?: unknown;
  batchId?: unknown;
}

const json = (data: unknown, status = 200): Response => Response.json(data, { status });

const isWin = process.platform === "win32";

async function moveFile(src: string, dest: string): Promise<void> {
  try {
    await fs.rename(src, dest);
  } catch (err: any) {
    if (err && err.code === "EXDEV") {
      await fs.copyFile(src, dest);
      await fs.unlink(src);
    } else {
      throw err;
    }
  }
}

function runProcess(cmd: string[], opts: { timeoutMs?: number } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
      }, opts.timeoutMs);
    }
    Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).then(
      ([stdout, stderr, code]) => {
        if (timer) clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      },
    );
  });
}

async function pickFolderNative(): Promise<string | null> {
  const script = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$d.Description = 'Choose a folder to scan for duplicates'",
    "$d.ShowNewFolderButton = $false",
    "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) }",
  ].join("\n");
  const res = await runProcess(["powershell.exe", "-NoProfile", "-STA", "-Command", script], { timeoutMs: 300000 });
  const selected = res.stdout.trim();
  return selected.length > 0 ? selected : null;
}

async function recycleWindows(paths: string[]): Promise<{ moved: number; failed: number; errors: string[] }> {
  if (paths.length === 0) return { moved: 0, failed: 0, errors: [] };
  const tmpList = path.join(os.tmpdir(), `twinsweep-trash-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  await fs.writeFile(tmpList, paths.join("\r\n"), "utf8");
  const escaped = tmpList.replace(/'/g, "''");
  const script = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName Microsoft.VisualBasic",
    "$ok = 0; $err = 0; $messages = @()",
    `Get-Content -LiteralPath '${escaped}' -Encoding UTF8 | ForEach-Object {`,
    "  if ([string]::IsNullOrWhiteSpace($_)) { return }",
    "  try { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($_, 'OnlyErrorDialogs', 'SendToRecycleBin'); $ok++ }",
    "  catch { $err++; $messages += $_.Exception.Message }",
    "}",
    'Write-Output ("RESULT " + $ok + " " + $err)',
  ].join("\n");
  try {
    const res = await runProcess(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script], { timeoutMs: 300000 });
    const m = res.stdout.match(/RESULT\s+(\d+)\s+(\d+)/);
    if (!m) return { moved: 0, failed: paths.length, errors: ["Recycle Bin failed: " + (res.stderr.trim() || "unknown error")] };
    const moved = Number(m[1]);
    const failed = Number(m[2]);
    return { moved, failed, errors: failed > 0 ? [`${failed} file(s) could not be sent to the Recycle Bin.`] : [] };
  } finally {
    await fs.rm(tmpList, { force: true }).catch(() => {});
  }
}

export function createServer(options: ServerOptions = {}) {
  const hostname = options.hostname ?? "127.0.0.1";
  const quarantineDir = options.quarantineDir ?? path.join(os.homedir(), ".twinsweep", "quarantine");
  const jobs = new Map<string, Job>();

  const isInsideQuarantine = (p: string): boolean => {
    const rel = path.relative(path.resolve(quarantineDir), path.resolve(p));
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  };

  async function readManifest(batchId: string): Promise<QuarantineManifest | null> {
    try {
      const raw = await fs.readFile(path.join(quarantineDir, batchId, "manifest.json"), "utf8");
      return JSON.parse(raw) as QuarantineManifest;
    } catch {
      return null;
    }
  }

  async function listBatches(): Promise<Array<{ id: string; createdAt: number; count: number; bytes: number }>> {
    let names: string[] = [];
    try {
      names = (await fs.readdir(quarantineDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
    } catch {
      return [];
    }
    const batches: Array<{ id: string; createdAt: number; count: number; bytes: number }> = [];
    for (const id of names) {
      const m = await readManifest(id);
      if (!m) continue;
      batches.push({
        id: m.id,
        createdAt: m.createdAt,
        count: m.items.length,
        bytes: m.items.reduce((sum, it) => sum + (it.size || 0), 0),
      });
    }
    batches.sort((a, b) => b.createdAt - a.createdAt);
    return batches;
  }

  async function restoreBatch(batchId: string): Promise<{ restored: number; failed: number; errors: string[] }> {
    const dir = path.join(quarantineDir, batchId);
    const manifest = await readManifest(batchId);
    if (!manifest) return { restored: 0, failed: 0, errors: [`Batch ${batchId} not found.`] };
    let restored = 0;
    let failed = 0;
    const errors: string[] = [];
    const remaining: QuarantineItem[] = [];
    for (const item of manifest.items) {
      const stored = path.join(dir, item.storedName);
      try {
        await fs.access(stored);
      } catch {
        continue; // already restored or missing
      }
      try {
        let existsAtOriginal = true;
        try {
          await fs.access(item.original);
        } catch {
          existsAtOriginal = false;
        }
        if (existsAtOriginal) {
          failed++;
          errors.push(`A file already exists at ${item.original}`);
          remaining.push(item);
          continue;
        }
        await fs.mkdir(path.dirname(item.original), { recursive: true });
        await moveFile(stored, item.original);
        restored++;
      } catch (err) {
        failed++;
        remaining.push(item);
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    try {
      if (remaining.length === 0) {
        await fs.rm(dir, { recursive: true, force: true });
      } else {
        manifest.items = remaining;
        await fs.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
      }
    } catch {}
    return { restored, failed, errors: errors.slice(0, 5) };
  }

  async function purgeBatches(batchId?: string): Promise<{ removed: number }> {
    let removed = 0;
    const ids = batchId ? [batchId] : (await listBatches()).map((b) => b.id);
    for (const id of ids) {
      if (!/^[\w-]+$/.test(id)) continue;
      try {
        await fs.rm(path.join(quarantineDir, id), { recursive: true, force: true });
        removed++;
      } catch {}
    }
    return { removed };
  }

  async function precheckPaths(raw: unknown): Promise<{ valid: Array<{ path: string; size: number }>; errors: string[] }> {
    const valid: Array<{ path: string; size: number }> = [];
    const errors: string[] = [];
    if (!Array.isArray(raw)) return { valid, errors: ["No files selected."] };
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== "string" || item.trim() === "") continue;
      const resolved = path.resolve(item);
      const key = isWin ? resolved.toLowerCase() : resolved;
      if (seen.has(key)) continue;
      seen.add(key);
      if (isInsideQuarantine(resolved)) {
        errors.push(`Refused: ${resolved} is in quarantine.`);
        continue;
      }
      try {
        const st = await fs.stat(resolved);
        if (!st.isFile()) {
          errors.push(`Skipped (not a file): ${resolved}`);
          continue;
        }
        valid.push({ path: resolved, size: st.size });
      } catch {
        errors.push(`Skipped (missing): ${resolved}`);
      }
    }
    return { valid, errors };
  }

  // The server listens on loopback only. These guards stop other web pages in the
  // same browser from driving the API (cross-site POSTs, DNS rebinding).
  let boundPort = 0;
  const loopbackHosts = () => [`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`];
  const isAllowedHost = (host: string): boolean => loopbackHosts().includes(host);
  const isAllowedOrigin = (origin: string | null): boolean => {
    if (!origin) return true; // curl, tests and other non-browser clients omit Origin
    try {
      const u = new URL(origin);
      return u.protocol === "http:" && loopbackHosts().includes(u.host.toLowerCase());
    } catch {
      return false;
    }
  };

  const handler = async (req: Request): Promise<Response> => {
    try {
      const host = (req.headers.get("host") || "").toLowerCase();
      if (!isAllowedHost(host)) return json({ error: "Forbidden: invalid Host header." }, 403);
      if (!isAllowedOrigin(req.headers.get("origin"))) return json({ error: "Forbidden: cross-origin request blocked." }, 403);
      if (req.method === "POST") {
        const contentType = (req.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
        if (contentType !== "application/json") return json({ error: "Send requests as application/json." }, 415);
      }
      const url = new URL(req.url);
      const p = url.pathname;

      if (req.method === "GET") {
        if (p === "/" || p === "/index.html") {
          return new Response(indexHtml, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
        }
        if (p === "/styles.css") {
          return new Response(stylesCss, { headers: { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" } });
        }
        if (p === "/app.js") {
          return new Response(appJs, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" } });
        }
        if (p === "/api/health") return json({ ok: true, version: VERSION, platform: process.platform });
        if (p === "/api/home") {
          const home = os.homedir();
          const shortcuts = ["Downloads", "Desktop", "Pictures", "Documents", "Videos"]
            .map((label) => ({ label, path: path.join(home, label) }))
            .filter((s) => existsSync(s.path));
          return json({ home, platform: process.platform, version: VERSION, shortcuts, quarantineDir });
        }
        if (p === "/api/quarantine") {
          const batches = await listBatches();
          return json({
            batches,
            count: batches.reduce((s, b) => s + b.count, 0),
            bytes: batches.reduce((s, b) => s + b.bytes, 0),
            dir: quarantineDir,
          });
        }
        const jobMatch = p.match(/^\/api\/job\/([\w-]+)$/);
        if (jobMatch) {
          const job = jobs.get(jobMatch[1]);
          if (!job) return json({ error: "Scan job not found. Start a new scan." }, 404);
          return json({
            id: job.id,
            state: job.state,
            progress: job.progress,
            error: job.error,
            result: job.state === "done" ? job.result : undefined,
            elapsedMs: (job.finishedAt ?? Date.now()) - job.createdAt,
          });
        }
        return json({ error: "Not found" }, 404);
      }

      if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
      const body = (await req.json().catch(() => null)) as (ActionRequest & Record<string, any>) | null;
      if (!body || typeof body !== "object") return json({ error: "Invalid JSON body." }, 400);

      if (p === "/api/validate-dir") {
        const raw = typeof body.path === "string" ? body.path.trim().replace(/^"|"$/g, "") : "";
        if (!raw) return json({ ok: false, error: "Enter a folder path." });
        const resolved = path.resolve(raw);
        try {
          const st = await fs.stat(resolved);
          if (st.isDirectory()) return json({ ok: true, path: resolved });
          return json({ ok: false, error: "That path is a file. Choose a folder." });
        } catch {
          return json({ ok: false, error: "Folder not found." });
        }
      }

      if (p === "/api/pick-folder") {
        if (!isWin) return json({ path: null, unsupported: true });
        try {
          const picked = await pickFolderNative();
          return json({ path: picked });
        } catch (err) {
          return json({ path: null, error: err instanceof Error ? err.message : String(err) });
        }
      }

      if (p === "/api/scan") {
        const roots = Array.isArray(body.roots)
          ? body.roots.filter((r: unknown): r is string => typeof r === "string" && r.trim() !== "").map((r: string) => path.resolve(r.trim()))
          : [];
        if (roots.length === 0) return json({ error: "Add at least one folder to scan." }, 400);
        const validRoots: string[] = [];
        for (const root of roots) {
          try {
            const st = await fs.stat(root);
            if (st.isDirectory() || st.isFile()) validRoots.push(root);
          } catch {}
        }
        if (validRoots.length === 0) return json({ error: "None of the selected folders exist." }, 400);

        const minSize = Number.isFinite(Number(body.minSize)) ? Math.max(0, Math.floor(Number(body.minSize))) : 1024;
        const excludeDirs = Array.isArray(body.excludeDirs) ? body.excludeDirs.filter((x: unknown): x is string => typeof x === "string") : undefined;
        const excludeExts = Array.isArray(body.excludeExts) ? body.excludeExts.filter((x: unknown): x is string => typeof x === "string") : undefined;
        const includeHidden = !!body.includeHidden;

        // Keep at most 8 jobs in memory. Only finished jobs are evicted; a running scan is never dropped.
        if (jobs.size >= 8) {
          const finished = [...jobs.values()].filter((j) => j.state !== "running").sort((a, b) => a.createdAt - b.createdAt);
          while (jobs.size >= 8 && finished.length > 0) {
            const oldest = finished.shift();
            if (oldest) jobs.delete(oldest.id);
          }
        }

        const job: Job = {
          id: crypto.randomUUID().slice(0, 8),
          state: "running",
          createdAt: Date.now(),
          controller: new AbortController(),
          progress: { phase: "walking", scannedFiles: 0, candidateFiles: 0, hashedFiles: 0, totalToHash: 0, hashedBytes: 0 },
        };
        jobs.set(job.id, job);

        const scanOpts: ScanOptions = { roots: validRoots, minSize, excludeDirs, excludeExts, includeHidden };
        (async () => {
          try {
            const result = await findDuplicates(scanOpts, {
              signal: job.controller.signal,
              onProgress: (prog) => {
                job.progress = prog;
              },
            });
            job.result = result;
            job.state = "done";
          } catch (err) {
            if (err instanceof ScanCancelled) {
              job.state = "cancelled";
            } else {
              job.state = "error";
              job.error = err instanceof Error ? err.message : String(err);
            }
          } finally {
            job.finishedAt = Date.now();
          }
        })();

        return json({ jobId: job.id });
      }

      const cancelMatch = p.match(/^\/api\/job\/([\w-]+)\/cancel$/);
      if (cancelMatch) {
        const job = jobs.get(cancelMatch[1]);
        if (job && job.state === "running") job.controller.abort();
        return json({ ok: true });
      }

      if (p === "/api/action") {
        const mode = body.mode === "trash" ? "trash" : body.mode === "quarantine" ? "quarantine" : null;
        if (!mode) return json({ error: "Unknown action mode." }, 400);
        const { valid, errors } = await precheckPaths(body.paths);
        if (valid.length === 0) return json({ ok: false, moved: 0, failed: 0, freedBytes: 0, errors }, 400);

        if (mode === "quarantine") {
          const batchId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
          const dir = path.join(quarantineDir, batchId);
          await fs.mkdir(dir, { recursive: true });
          const items: QuarantineItem[] = [];
          const movedPaths: string[] = [];
          let freedBytes = 0;
          let failed = 0;
          const createdAt = Date.now();
          const manifestPath = path.join(dir, "manifest.json");
          let manifestOk = true;
          for (let i = 0; i < valid.length; i++) {
            const entry = valid[i];
            const safeName = entry.path.split(/[\\/]/).pop() || "file";
            const storedName = `${String(i).padStart(4, "0")}-${safeName}`;
            try {
              await moveFile(entry.path, path.join(dir, storedName));
              items.push({ original: entry.path, storedName, size: entry.size });
              movedPaths.push(entry.path);
              freedBytes += entry.size;
              // Persist the manifest after every move so a moved file can never sit in quarantine untracked.
              const manifest: QuarantineManifest = { id: batchId, createdAt, items };
              await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
            } catch (err) {
              manifestOk = false;
              failed++;
              errors.push(`${safeName}: ${err instanceof Error ? err.message : String(err)}`);
              break;
            }
          }
          if (items.length === 0) {
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
            return json({ ok: false, mode, moved: 0, movedPaths: [], failed, freedBytes: 0, errors: errors.slice(0, 5) }, 500);
          }
          if (!manifestOk) {
            // Roll back every move so nothing stays in quarantine without a valid manifest.
            for (const item of [...items].reverse()) {
              try {
                await moveFile(path.join(dir, item.storedName), item.original);
              } catch {}
            }
            await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
            return json(
              { ok: false, mode, moved: 0, movedPaths: [], failed: valid.length, freedBytes: 0, errors: ["Could not write the quarantine manifest. No files were moved.", ...errors].slice(0, 5) },
              500,
            );
          }
          return json({ ok: true, mode, moved: items.length, movedPaths, failed, freedBytes, batchId, errors: errors.slice(0, 5) });
        }

        // trash (Recycle Bin on Windows, permanent delete elsewhere)
        let moved = 0;
        let failed = 0;
        let freedBytes = 0;
        const movedPaths: string[] = [];
        if (isWin) {
          const res = await recycleWindows(valid.map((v) => v.path));
          moved = res.moved;
          failed = res.failed + errors.length;
          errors.push(...res.errors);
          // Files that no longer exist are the ones that were recycled.
          for (const v of valid) {
            try {
              await fs.access(v.path);
            } catch {
              freedBytes += v.size;
              movedPaths.push(v.path);
            }
          }
        } else {
          for (const v of valid) {
            try {
              await fs.unlink(v.path);
              moved++;
              freedBytes += v.size;
              movedPaths.push(v.path);
            } catch (err) {
              failed++;
              errors.push(`${path.basename(v.path)}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
        return json({ ok: moved > 0, mode, moved, movedPaths, failed, freedBytes, errors: errors.slice(0, 5) }, moved > 0 ? 200 : 500);
      }

      if (p === "/api/restore") {
        const batchId = typeof body.batchId === "string" && /^[\w-]+$/.test(body.batchId) ? body.batchId : null;
        const ids = batchId ? [batchId] : (await listBatches()).map((b) => b.id);
        let restored = 0;
        let failed = 0;
        const errors: string[] = [];
        for (const id of ids) {
          const r = await restoreBatch(id);
          restored += r.restored;
          failed += r.failed;
          errors.push(...r.errors);
        }
        return json({ ok: failed === 0, restored, failed, errors: errors.slice(0, 5) });
      }

      if (p === "/api/quarantine/purge") {
        const batchId = typeof body.batchId === "string" && /^[\w-]+$/.test(body.batchId) ? body.batchId : undefined;
        const res = await purgeBatches(batchId);
        return json({ ok: true, removed: res.removed });
      }

      return json({ error: "Not found" }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  };

  const desiredPort = options.port ?? DEFAULT_PORT;
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({ hostname, port: desiredPort, fetch: handler });
  } catch (err) {
    if (desiredPort !== 0) {
      server = Bun.serve({ hostname, port: 0, fetch: handler });
    } else {
      throw err;
    }
  }
  boundPort = server.port;
  const url = `http://${hostname}:${server.port}`;
  return { server, url, port: server.port, quarantineDir };
}

async function main() {
  const args = process.argv.slice(2);
  const portArg = args.find((a) => a.startsWith("--port="));
  const scanArg = args.find((a) => a.startsWith("--scan="));
  const quarantineArg = args.find((a) => a.startsWith("--quarantine-dir="));
  const noOpen = args.includes("--no-open");
  const port = portArg ? Number(portArg.split("=")[1]) : DEFAULT_PORT;
  const { url, quarantineDir } = createServer({
    port: Number.isFinite(port) ? port : DEFAULT_PORT,
    quarantineDir: quarantineArg ? quarantineArg.slice("--quarantine-dir=".length) : undefined,
  });

  const query = new URLSearchParams();
  if (scanArg) {
    query.set("scan", scanArg.slice("--scan=".length));
    query.set("autorun", "1");
  }
  const target = query.toString() ? `${url}/?${query.toString()}` : url;
  console.log(`\n  TwinSweep ${VERSION}`);
  console.log(`  Local:   ${target}`);
  console.log(`  Quarantine: ${quarantineDir}`);
  console.log(`  Press Ctrl+C to stop.\n`);

  if (!noOpen) {
    try {
      if (isWin) {
        Bun.spawn(["cmd.exe", "/c", "start", "", target], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      } else if (process.platform === "darwin") {
        Bun.spawn(["open", target], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      } else {
        Bun.spawn(["xdg-open", target], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      }
    } catch {}
  }
}

if (import.meta.main) {
  await main();
}
