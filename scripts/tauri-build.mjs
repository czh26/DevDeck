import { spawn } from "child_process";
import {
  archiveAndPurgeRelease,
  formatBytes,
  guardThresholds,
  loadConfig,
} from "./lib/artifact-engine.mjs";
import { printGuardSummary, printReleaseSummary } from "./artifacts.mjs";

function splitArgs(argv) {
  const wrapper = {
    noClean: false,
    keepReleaseCache: false,
    keepPdb: false,
    skipGuard: false,
    dryRunClean: false,
    isDebugBuild: false,
    noBundle: false,
  };
  const passThrough = [];

  for (const arg of argv) {
    if (arg === "--no-clean") {
      wrapper.noClean = true;
    } else if (arg === "--keep-release-cache") {
      wrapper.keepReleaseCache = true;
    } else if (arg === "--keep-pdb") {
      wrapper.keepPdb = true;
    } else if (arg === "--skip-guard") {
      wrapper.skipGuard = true;
    } else if (arg === "--dry-run-clean") {
      wrapper.dryRunClean = true;
    } else {
      if (arg === "--debug" || arg === "-d") wrapper.isDebugBuild = true;
      if (arg === "--no-bundle") wrapper.noBundle = true;
      passThrough.push(arg);
    }
  }
  return { wrapper, passThrough };
}

function runCargoTauriBuild(passThrough, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn("cargo", ["tauri", "build", ...passThrough], {
      cwd,
      stdio: "inherit",
      windowsHide: false,
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (signal) resolve(1);
      else resolve(code === null ? 1 : code);
    });
  });
}

async function main() {
  const { wrapper, passThrough } = splitArgs(process.argv.slice(2));
  const config = loadConfig();
  const startMs = Date.now();

  console.log(
    `[DevDeck Build] 启动 cargo tauri build ${passThrough.join(" ")}`.trim()
  );

  const exitCode = await runCargoTauriBuild(passThrough, config.rootDir);
  const buildElapsedSec = ((Date.now() - startMs) / 1000).toFixed(1);

  if (exitCode !== 0) {
    console.error(
      `\n[DevDeck Build] 构建失败 (exit=${exitCode}, 耗时 ${buildElapsedSec}s)，已跳过清理并保留完整编译现场。`
    );
    process.exit(exitCode);
  }

  console.log(`\n[DevDeck Build] 构建成功 (耗时 ${buildElapsedSec}s)，开始执行构建后自动瘦身钩子...`);

  if (wrapper.noClean) {
    console.log("[DevDeck Build] 已指定 --no-clean，跳过归档与清理步骤。");
    return;
  }

  let totalReclaimed = 0;

  if (!wrapper.isDebugBuild) {
    const relRes = archiveAndPurgeRelease(config, {
      dryRun: wrapper.dryRunClean,
      archive: config.release.archiveOnBuild,
      purgeRelease: wrapper.keepReleaseCache
        ? false
        : config.release.purgeReleaseTargetAfterArchive,
      keepPdb: wrapper.keepPdb || config.release.archivePdb,
      noBundle: wrapper.noBundle,
    });
    printReleaseSummary(relRes);
    totalReclaimed += relRes.reclaimedBytes || 0;
  } else {
    console.log("[DevDeck Build] 检测到 --debug 构建模式，跳过 release 归档清理，转入开发态阈值巡检。");
  }

  if (!wrapper.skipGuard) {
    const guardRes = guardThresholds(config, {
      dryRun: wrapper.dryRunClean,
    });
    printGuardSummary(guardRes);
    totalReclaimed += guardRes.reclaimedBytes || 0;
  }

  console.log(
    `\n[DevDeck Build] 全流程完成！本次构建后共释放磁盘空间: ${formatBytes(totalReclaimed)}`
  );
}

main().catch((err) => {
  console.error(`\n[DevDeck Build] 构建后钩子异常: ${err.message || err}`);
  process.exit(1);
});
