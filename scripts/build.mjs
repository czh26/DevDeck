import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT, "public");
const DIST_DIR = path.join(ROOT, "dist");

const isServe = process.argv.includes("--serve");
const isWatch = process.argv.includes("--watch");

function ensureDir(dir) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function copyPublicAssets() {
  ensureDir(DIST_DIR);
  if (!fs.existsSync(PUBLIC_DIR)) return;
  const entries = fs.readdirSync(PUBLIC_DIR, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(PUBLIC_DIR, entry.name);
    const dstPath = path.join(DIST_DIR, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function copyDirRecursive(src, dst) {
  ensureDir(dst);
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function cleanDistDir() {
  if (fs.existsSync(DIST_DIR)) {
    fs.rmSync(DIST_DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
  ensureDir(DIST_DIR);
}

function listDistFiles(dir, prefix = "") {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listDistFiles(full, rel));
    } else if (entry.isFile()) {
      out.push({ rel, bytes: fs.statSync(full).size });
    }
  }
  return out;
}

const buildOptions = {
  entryPoints: [
    { in: path.join(ROOT, "src", "main.ts"), out: "assets/app" },
    { in: path.join(ROOT, "src", "styles", "main.css"), out: "assets/style" },
  ],
  outdir: DIST_DIR,
  bundle: true,
  splitting: true,
  chunkNames: "assets/chunks/[name]-[hash]",
  format: "esm",
  target: ["chrome109", "edge109"],
  sourcemap: isServe || isWatch ? "inline" : false,
  minify: !(isServe || isWatch),
  treeShaking: true,
  legalComments: isServe || isWatch ? "eof" : "none",
  logLevel: "info",
};

async function run() {
  if (!(isServe || isWatch)) {
    cleanDistDir();
  }
  copyPublicAssets();

  if (isServe || isWatch) {
    const ctx = await esbuild.context(buildOptions);
    await ctx.watch();

    // Watch public directory for HTML changes (Node v16 compatible)
    try {
      fs.watch(PUBLIC_DIR, () => {
        try {
          copyPublicAssets();
        } catch (err) {
          console.error("[build] failed to sync public/:", err);
        }
      });
    } catch (_) {
      // Ignore if watch is unavailable
    }

    if (isServe) {
      const server = await ctx.serve({
        servedir: DIST_DIR,
        host: "127.0.0.1",
        port: 14270,
      });
      console.log(
        `[DevDeck] esbuild dev server listening on http://${server.host}:${server.port}`
      );
    }
  } else {
    const start = Date.now();
    await esbuild.build(buildOptions);
    const elapsed = Date.now() - start;
    const files = listDistFiles(DIST_DIR).sort((a, b) => b.bytes - a.bytes);
    const totalKB = (files.reduce((acc, f) => acc + f.bytes, 0) / 1024).toFixed(1);
    const detail = files.map((f) => `${f.rel} (${(f.bytes / 1024).toFixed(1)} KB)`).join(", ");
    console.log(
      `[DevDeck] production build completed in ${elapsed}ms -> dist/ (${totalKB} KB total: ${detail})`
    );
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
