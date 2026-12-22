# TwinSweep

**Find duplicate files. Reclaim disk space. Keep your files private.**

TwinSweep is a free, open-source, local-first alternative to paid duplicate-file cleaners such as **Duplicate Cleaner Pro**. It scans the folders you choose, proves which files are byte-for-byte identical with SHA-256, and helps you remove extra copies safely — with an undoable quarantine and the Windows Recycle Bin.

No account. No subscription. No telemetry. No network calls.

![TwinSweep scan results](docs/screenshots/results.png)

## Features

- **Fast, exact duplicate detection** — three-stage engine: group by byte size, fingerprint with head + tail hashing, then confirm with SHA-256. Only files that share a size are ever hashed in full. Same-size files with different content are never flagged.
- **Live scan progress** — watch files being listed and compared, see how much data was read, and cancel at any time.
- **Smart selection** — one click marks every extra copy and keeps the oldest copy in each group. Per group you can keep the **oldest**, **newest**, or **shortest-path** copy instead. Selection is shown inline with `Keep` / `Remove` badges.
- **Safety guard** — TwinSweep refuses to mark the last remaining copy in a group, so you cannot select a whole group for deletion by accident.
- **Undoable cleanup (quarantine)** — move duplicates into a TwinSweep quarantine folder on your disk. Every move is logged, and you can restore files to their original paths with one click, even after restarting the app. A banner shows anything left in quarantine so you can restore or purge it later.
- **Recycle Bin cleanup** — on Windows you can also send selected duplicates straight to the Recycle Bin.
- **Practical scan controls** — multiple folders, minimum file size, skipped folders and extensions, optional hidden-file scanning, native Windows folder picker, quick shortcuts for Downloads / Desktop / Pictures / Documents / Videos, and a search filter for large results.
- **Premium, lightweight UI** — a dark, responsive interface served by a single small Bun process bound to `127.0.0.1`. The whole app ships as one portable `.exe`.

![TwinSweep selection and action bar](docs/screenshots/selection.png)

## Install and run

### Option A — Download the Windows app (recommended)

1. Download `TwinSweep-v1.0.1-win-x64.zip` from the [Releases page](../../releases/latest).
2. Unzip it anywhere and double-click **TwinSweep.exe**.
3. Your browser opens `http://127.0.0.1:41730` with the TwinSweep interface.

> The executable is not code-signed yet, so Windows SmartScreen may show a warning the first time. Choose **More info → Run anyway**, or build it yourself from source with the steps below.

### Option B — Run from source

Requires [Bun](https://bun.sh) 1.3 or newer. No other dependencies.

```bash
git clone https://github.com/xmr1232/twinsweep.git
cd twinsweep
bun install        # nothing to download; there are zero runtime dependencies
bun run start      # opens http://127.0.0.1:41730
```

Build your own portable executable:

```bash
bun run build      # produces dist/TwinSweep.exe
```

### Command line flags

| Flag | What it does |
| --- | --- |
| `--port=41730` | Port to listen on. Falls back to a free port if it is busy. |
| `--no-open` | Do not open the browser automatically. |
| `--scan=C:\Users\you\Downloads` | Pre-load a folder and start the scan immediately when the app opens. |
| `--quarantine-dir=D:\TS-Quarantine` | Store quarantined files in a different folder (default: `~/.twinsweep/quarantine`). |

Example: `TwinSweep.exe --scan="D:\Media"` starts a scan of `D:\Media` right away.

## How to use it

1. Add one or more folders. Click a shortcut chip, paste a path, or use **Browse…** (Windows) to pick a folder.
2. Adjust **Scan options** if you want: minimum file size (default 1 KB), skipped folders (default `node_modules`, `.git`, `$RECYCLE.BIN`, `System Volume Information`, `.twinsweep`), skipped extensions, or hidden files.
3. Click **Scan for duplicates**. TwinSweep lists progress while it works.
4. Review groups. Each group shows the number of copies, the size of each copy, and the space you can reclaim. Use **Smart select** or the per-group buttons to mark extra copies. Rows marked red are removed; rows marked `Keep` stay.
5. Click **Move to quarantine** (undoable) or **Recycle Bin**. Confirm the dialog. After a quarantine action, click **Undo** in the message to restore the files.

![TwinSweep onboarding screen](docs/screenshots/onboarding.png)

## Safety and privacy

- **Runs only on your computer.** The server binds to `127.0.0.1` and makes no outbound network requests. The UI has no analytics, fonts, or scripts from third parties.
- **Other web pages cannot control it.** The local API rejects requests with a foreign `Host` or `Origin` header and rejects POST requests that are not `application/json`. A website you visit in another tab cannot start scans, purge quarantine, or delete files while TwinSweep is running.
- **Verified matches only.** A group is built only when files have the same byte size and the same SHA-256 hash. Matching names or dates are not enough.
- **Undo first.** Quarantine moves files to `~/.twinsweep/quarantine/<batch>/` and writes a manifest. **Restore all** puts each file back at its original path. Restore never overwrites a file that appeared at the original path in the meantime.
- **Recycle Bin option.** On Windows, Recycle Bin mode uses the standard Shell API. On macOS and Linux this mode deletes permanently (quarantine mode is still undoable).
- **The app never deletes automatically.** Nothing is touched until you select files and confirm a dialog.

## TwinSweep compared with Duplicate Cleaner

Duplicate Cleaner (DigitalVolcano) is a well-known Windows duplicate finder. Its Free edition is limited to personal/home use, and Pro is a paid one-time licence (third-party price checks in late 2026 reported roughly US$55–61 depending on region and tax; check the vendor site for current pricing). The comparison below is based on the vendor's feature page and published reviews (see sources).

| | **TwinSweep** | Duplicate Cleaner Free | Duplicate Cleaner Pro 5 |
| --- | --- | --- | --- |
| Price | **Free** | Free for personal/home use only | Paid one-time licence |
| Licence | **MIT (open source)** | Proprietary | Proprietary |
| Commercial use | **Yes** | No | Yes |
| Exact duplicate matching | Yes (size → fingerprint → SHA-256) | Yes | Yes |
| Similar images / audio / video matching | No | No | Yes |
| Duplicate folders, zip scanning, similar-name modes | No | No | Yes |
| Keep oldest / newest / shortest-path selection | **Yes** | No (manual selection) | Yes (Selection Assistant) |
| In-app undo with restore to original path | **Yes (quarantine)** | No (Recycle Bin only) | No (Recycle Bin only) |
| Recycle Bin deletion | Yes (Windows) | Yes | Yes |
| Runs on Windows | Yes (single portable `.exe`) | Yes | Yes |
| Runs on macOS / Linux | Source only — release tested on Windows 10/11 | No | No |
| Account, ads, telemetry | **None** | None | None |
| Source code public | **Yes** | No | No |

**Where Duplicate Cleaner Pro is still stronger:** similar-photo detection, audio/video tag matching, duplicate-folder detection, scanning inside ZIP archives, and its mature selection assistant. TwinSweep focuses on exact duplicates and does them well.

Sources: [duplicatecleaner.com](https://www.duplicatecleaner.com/), [DigitalVolcano feature comparison](https://digitalvolcano.co.uk/dcfeatures.html), [SafeDataRecovery review of Duplicate Cleaner Pro 5 (September 2026)](https://safedatarecovery.com/reviews/duplicate-cleaner-pro).

## How it works

1. **Walk** — every root folder is traversed once. Symbolic links and junctions are skipped, excluded folders/extensions are ignored, unreadable entries are counted and skipped.
2. **Size buckets** — files smaller than the minimum size are ignored for matching. A file can only be a duplicate if another file has exactly the same byte size.
3. **Fingerprint** — files up to 128 KB are hashed fully with SHA-256. Larger files get a quick hash of the first 64 KB + last 64 KB + size.
4. **Confirm** — only files that still collide get a full streaming SHA-256 (1 MB chunks). Groups are sorted by reclaimable space.
5. **Clean** — the UI holds only a set of marked paths. The server re-checks each path is a regular file, outside quarantine, before it moves anything.

## Development

```bash
bun test          # 21 engine + HTTP API tests (quarantine/restore, trash, filters, cancellation, request guard)
bun run build     # compile the single-file executable into dist/
```

Project layout:

```
src/core.ts          scanning, hashing, grouping, selection helpers (no I/O side effects beyond reads)
src/server.ts        local HTTP server, API, quarantine, Recycle Bin bridge, CLI entry
src/ui/index.html    interface markup
src/ui/styles.css    interface styles
src/ui/app.js         interface logic (vanilla JS, no build step)
test/                bun:test suites
```

## Known limitations

- The interface runs in your default browser and is served by a small local process started by `TwinSweep.exe`. There is no separate native window; keep the console window open while you use the app and close it (or press Ctrl+C) to stop TwinSweep.
- Tested on Windows 10/11 only. macOS and Linux run from source with Bun but were not tested for this release; on those systems Recycle Bin mode deletes permanently (quarantine mode is still undoable).
- Exact duplicates only. There is no similar-image, audio, video, or folder-structure matching.
- The native **Browse…** folder picker is Windows-only; on macOS and Linux paste or type the path instead.
- Quarantine restore is one level deep (original path per file). Files are never merged or overwritten on restore.
- Hidden-file detection uses dot-prefixed names; the Windows hidden attribute is not read.
- The prebuilt `.exe` is not code-signed.
- Scan results are kept in memory and are not saved between runs.

## License

[MIT](LICENSE). Use it, modify it, ship it, sell it — no strings attached.
