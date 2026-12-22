import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

const PORT = Number(process.env.PORT || 8080);
const WORKER_SECRET = (process.env.WORKER_SECRET || "").trim();
const MAX_ZIP_BYTES = 120 * 1024 * 1024;       // 120 MB max input ZIP
const MAX_EXTRACTED_BYTES = 350 * 1024 * 1024; // 350 MB max extracted (safe for 1GB disk)
const MAX_FILES = 3000;

function runCmd(cmd, args, cwd, allowExitOne = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 || (allowExitOne && code === 1)) resolve();
      else reject(new Error(`${cmd} exited ${code}: ${err.slice(0, 300)}`));
    });
  });
}

async function scanAndClean(dir, stats = { total: 0, files: 0 }) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink() || e.name === "__MACOSX" || e.name === ".git" || e.name === "node_modules") {
      await fsp.rm(full, { recursive: true, force: true });
      continue;
    }
    if (e.isDirectory()) {
      await scanAndClean(full, stats);
    } else if (e.isFile()) {
      const st = await fsp.stat(full);
      stats.total += st.size;
      stats.files += 1;
      if (stats.files > MAX_FILES) throw new Error(`ZIP contains more than ${MAX_FILES} files.`);
      if (stats.total > MAX_EXTRACTED_BYTES) throw new Error("Extracted content exceeds 350 MB worker disk limit.");
    }
  }
  return stats;
}

const server = http.createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Archive-Name");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  if ((req.url === "/" || req.url === "/health") && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      ok: true,
      role: "vtai-zip-worker",
      memMb: Math.round(process.memoryUsage().rss / 1048576),
    }));
    return;
  }

  if (req.url === "/extract" && req.method === "POST") {
    if (WORKER_SECRET && req.headers.authorization !== `Bearer ${WORKER_SECRET}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Unauthorized worker token." }));
      return;
    }

    const workDir = path.join(os.tmpdir(), `vtai-job-${randomUUID()}`);
    const zipFile = path.join(workDir, "input.zip");
    const outDir = path.join(workDir, "extracted");
    const tarFile = path.join(workDir, "result.tar.gz");

    try {
      await fsp.mkdir(outDir, { recursive: true });

      // 1. Stream incoming ZIP directly to disk (low RAM usage)
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(zipFile);
        let received = 0;
        req.on("data", (chunk) => {
          received += chunk.length;
          if (received > MAX_ZIP_BYTES) {
            ws.destroy();
            reject(new Error("ZIP exceeds 120 MB worker limit."));
          }
        });
        req.pipe(ws);
        ws.on("finish", resolve);
        ws.on("error", reject);
        req.on("error", reject);
      });

      // 2. Extract and immediately delete input.zip to free disk space
      await runCmd("unzip", ["-qq", "-o", zipFile, "-d", outDir], workDir, true);
      await fsp.rm(zipFile, { force: true });

      // 3. Remove symlinks / junk and verify size limits
      const stats = await scanAndClean(outDir);

      // 4. Pack into .tar.gz and immediately delete extracted folder to free disk space
      await runCmd("tar", ["-czf", tarFile, "-C", outDir, "."], workDir);
      await fsp.rm(outDir, { recursive: true, force: true });

      // 5. Stream .tar.gz back to main server
      const tarStat = await fsp.stat(tarFile);
      res.writeHead(200, {
        "Content-Type": "application/gzip",
        "Content-Length": String(tarStat.size),
        "X-Extracted-Files": String(stats.files),
        "X-Extracted-Bytes": String(stats.total),
      });

      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(tarFile);
        rs.pipe(res);
        rs.on("end", resolve);
        rs.on("error", reject);
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : "Extraction failed." }));
      }
    } finally {
      await fsp.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
    return;
  }

  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[vtai-zip-worker] listening on :${PORT} (512MB RAM / 1GB Disk optimized)`);
});
