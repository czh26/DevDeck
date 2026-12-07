import path from "path";
import { fileURLToPath } from "url";
import {
  analyzeArtifacts,
  archiveAndPurgeRelease,
  cleanAllArtifacts,
  formatBytes,
  guardThresholds,
  loadConfig,
  slimDevArtifacts,
} from "./lib/artifact-engine.mjs";

function parseCliArgs(argv) {
  const command = argv[0] && !argv[0].startsWith("-") ? argv[0] : "report";
  const rest = argv[0] && !argv[0].startsWith("-") ? argv.slice(1) : argv;
  const flags = {
    dryRun: false,
    json: false,
    force: false,
    yes: false,
    purgeTests: false,
    keepPdb: false,
    noArchive: false,
    noBundle: false,
    softMb: null,
    hardMb: null,
    totalHardMb: null,
    help: false,
  };

  for (const arg of rest) {
    if (arg === "--dry-run" || arg === "-n") flags.dryRun = true;
    else if (arg === "--json") flags.json = true;
    else if (arg === "--force" || arg === "-f") flags.force = true;
    else if (arg === "--yes" || arg === "-y") flags.yes = true;
    else if (arg === "--purge-tests") flags.purgeTests = true;
    else if (arg === "--keep-pdb") flags.keepPdb = true;
    else if (arg === "--no-archive") flags.noArchive = true;
    else if (arg === "--no-bundle") flags.noBundle = true;
    else if (arg === "--help" || arg === "-h") flags.help = true;
    else if (arg.startsWith("--soft-mb=")) flags.softMb = Number(arg.split("=")[1]);
    else if (arg.startsWith("--hard-mb=")) flags.hardMb = Number(arg.split("=")[1]);
    else if (arg.startsWith("--total-hard-mb=")) flags.totalHardMb = Number(arg.split("=")[1]);
  }
  return { command, flags };
}

function printHelp() {
  console.log(`DevDeck 编译产物分析与智能瘦身工具

用法:
  node scripts/artifacts.mjs <command> [options]

命令:
  report            只读产物分析报告（支持 NTFS 硬链接去重统计与阈值状态）
  slim              开发态热缓存保留智能瘦身（Tier 1）
  guard             容量阈值自适应阶梯护栏（Tier 2，未超限自动跳过）
  archive-release   仅归档并 SHA-256 校验 target/release 成品至 releases/
  clean-release     归档校验成品后深度清空 target/release（Tier 3）
  clean-all         全量清空 src-tauri/target 与 dist/（保留 releases/ 成品归档）

选项:
  --dry-run, -n       仅预览将清理的项目与可释放空间，不修改磁盘
  --json              以 JSON 格式输出结构化结果
  --purge-tests       (slim) 主动清理所有测试编译单元与测试增量缓存
  --keep-pdb          (archive-release/clean-release) 一并归档 devdeck.pdb 符号文件
  --no-archive        (clean-release) 跳过归档直接清空 target/release
  --no-bundle         (archive-release/clean-release) 不强制要求 bundle/nsis 安装包存在
  --soft-mb=<N>       (guard) 临时覆写 debug 软阈值（MB）
  --hard-mb=<N>       (guard) 临时覆写 debug 硬阈值（MB）
  --total-hard-mb=<N> (guard) 临时覆写 target 总硬阈值（MB）
  --force, -f         跳过活动 cargo/rustc 进程锁检查
  --yes, -y           (clean-all) 确认执行全量清理`);
}

function padRight(str, width) {
  const s = String(str);
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

function padLeft(str, width) {
  const s = String(str);
  return s.length >= width ? s : " ".repeat(width - s.length) + s;
}

export function printReport(report) {
  console.log("========================================================================");
  console.log("  DevDeck 编译产物空间分析报告 (Cargo 1.100 感知 · NTFS 硬链接去重)");
  console.log("========================================================================");
  console.log(`工作目录: ${report.rootDir}`);
  console.log(
    `target 总计: ${formatBytes(report.target.uniqueBytes)} (逻辑 ${formatBytes(
      report.target.logicalBytes
    )}, 硬链接复用 ${formatBytes(report.target.hardlinkDupBytes)}, ${report.target.fileCount} 文件)`
  );
  console.log(
    `dist   总计: ${formatBytes(report.dist.uniqueBytes)} (${report.dist.fileCount} 文件)`
  );
  const flatRelease = report.releases.versions.find((v) => v.flat);
  const releaseDesc = flatRelease
    ? `最新版本 ${flatRelease.name}, ${report.releases.fileCount} 文件`
    : report.releases.versions.length > 0
    ? `${report.releases.versions.length} 个旧目录`
    : "暂无成品";
  console.log(
    `releases 成品: ${formatBytes(report.releases.uniqueBytes)} (${releaseDesc})`
  );

  const th = report.thresholds;
  const statusLabel =
    th.status === "healthy"
      ? "正常 (Healthy)"
      : th.status === "over-soft-limit"
      ? "超出软阈值 (建议执行 slim / guard)"
      : "超出硬阈值 (建议立即执行 guard / clean-release)";
  console.log(
    `阈值健康度: ${statusLabel} | debug: ${formatBytes(th.debugBytes)} / 软限 ${formatBytes(
      th.debugSoftLimitBytes
    )} / 硬限 ${formatBytes(th.debugHardLimitBytes)} | target 总限 ${formatBytes(
      th.totalTargetHardLimitBytes
    )}`
  );

  const profileNames = Object.keys(report.target.profiles);
  if (profileNames.length === 0) {
    console.log("\n(src-tauri/target 当前为空或不存在)");
    return;
  }

  for (const name of profileNames) {
    const p = report.target.profiles[name];
    console.log(`\n--- Profile: ${name} [${p.layout}] ---`);
    console.log(
      `  物理占用: ${formatBytes(p.uniqueBytes)} | 逻辑: ${formatBytes(
        p.logicalBytes
      )} | 文件数: ${p.fileCount}`
    );
    console.log(
      `  编译单元: ${p.unitCount} 个 (多哈希 crate: ${p.multiHashCrateCount}, 空目录: ${p.emptyHashDirCount})`
    );
    console.log(
      `  测试产物: ${p.testUnitCount} 单元 (${formatBytes(
        p.testUnitBytes
      )}) | check-only(.rmeta): ${p.checkOnlyUnitCount} 单元 (${formatBytes(
        p.checkOnlyBytes
      )}) | incremental: ${p.incrementalSessionCount} 会话 (${formatBytes(p.incrementalBytes)})`
    );

    if (p.topExtensions.length > 0) {
      console.log("  Top 扩展名:");
      for (const e of p.topExtensions.slice(0, 6)) {
        console.log(
          `    ${padRight(e.ext, 10)} ${padLeft(formatBytes(e.uniqueBytes), 12)}  (${e.count} 文件)`
        );
      }
    }

    if (p.topCrates.length > 0) {
      console.log("  Top Crates:");
      for (const c of p.topCrates.slice(0, 8)) {
        console.log(
          `    ${padRight(c.crateName, 24)} ${padLeft(formatBytes(c.uniqueBytes), 12)}  (${c.hashCount} 哈希)`
        );
      }
    }
  }
}

export function printSlimSummary(res) {
  const tag = res.dryRun ? "[DRY-RUN 预演]" : "[已执行]";
  if (res.skippedDueToLock) {
    console.log(`[DevDeck Artifacts] 跳过开发态瘦身：${res.lockReason}`);
    return;
  }
  console.log(
    `[DevDeck Artifacts] ${tag} 开发态热缓存智能瘦身完成: ${formatBytes(
      res.beforeBytes
    )} -> ${formatBytes(res.afterBytes)} (释放 ${formatBytes(res.reclaimedBytes)}, 清理 ${
      res.actions.length
    } 项, 保留热单元 ${res.preservedSummary.activeUnitsKept} 个 / 增量会话 ${
      res.preservedSummary.incrementalSessionsKept
    } 个)`
  );
  if (res.actions.length > 0) {
    const byCat = Object.create(null);
    for (const a of res.actions) {
      if (!byCat[a.category]) byCat[a.category] = { count: 0, bytes: 0 };
      byCat[a.category].count += 1;
      byCat[a.category].bytes += a.bytes;
    }
    for (const [cat, info] of Object.entries(byCat)) {
      console.log(`  - ${padRight(cat, 22)} ${info.count} 项, 释放 ${formatBytes(info.bytes)}`);
    }
  }
  if (res.skippedLocked.length > 0) {
    console.log(`  ! 跳过被占用的目录 ${res.skippedLocked.length} 个（将在下次空闲时回收）`);
  }
}

export function printGuardSummary(res) {
  const tag = res.dryRun ? "[DRY-RUN 预演]" : "[已执行]";
  if (res.skippedDueToLock) {
    console.log(`[DevDeck Guard] 跳过阈值巡检：${res.lockReason}`);
    return;
  }
  if (!res.triggered) {
    console.log(
      `[DevDeck Guard] 体积健康，无需降压 (debug: ${formatBytes(
        res.beforeDebugBytes
      )}, target 总计: ${formatBytes(res.beforeTotalBytes)})`
    );
    return;
  }
  console.log(
    `[DevDeck Guard] ${tag} 触发容量阈值阶梯降压: debug ${formatBytes(
      res.beforeDebugBytes
    )} -> ${formatBytes(res.afterDebugBytes)} | target 总计 ${formatBytes(
      res.beforeTotalBytes
    )} -> ${formatBytes(res.afterTotalBytes)} (累计释放 ${formatBytes(res.reclaimedBytes)})`
  );
  for (const s of res.stagesExecuted) {
    console.log(
      `  - ${padRight(s.stage, 30)} 清理 ${s.actionCount} 项, 释放 ${formatBytes(
        s.reclaimedBytes
      )}`
    );
  }
  for (const w of res.warnings) {
    console.log(`  ! 提示: ${w}`);
  }
}

export function printReleaseSummary(res) {
  const tag = res.dryRun ? "[DRY-RUN 预演]" : "[已完成]";
  if (res.skipped) {
    console.log(`[DevDeck Release] ${res.reason}`);
    return;
  }
  console.log(`[DevDeck Release] ${tag} 发布态成品输出与深度清理战报:`);
  if (res.archivedDir) {
    console.log(`  输出目录: ${res.archivedDir} (仅保留最新版本)`);
  }
  for (const d of res.deliverables) {
    console.log(
      `  - ${padRight(d.filename, 36)} ${padLeft(formatBytes(d.sizeBytes), 10)}  SHA256=${d.sha256.slice(
        0,
        16
      )}...`
    );
  }
  if (res.purged) {
    console.log(
      `  target/release 清理: ${formatBytes(res.beforeReleaseBytes)} -> ${formatBytes(
        res.afterReleaseBytes
      )} (释放 ${formatBytes(res.reclaimedBytes)})`
    );
  } else {
    console.log(`  target/release 缓存已保留 (${formatBytes(res.beforeReleaseBytes)})`);
  }
  if (res.rotatedReleases.length > 0) {
    console.log(
      `  已清理旧版本/旧目录: ${res.rotatedReleases.length} 项 (${res.rotatedReleases
        .map((r) => r.name)
        .join(", ")})`
    );
  }
}

function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.help || command === "help") {
    printHelp();
    return;
  }

  const overrides = { thresholds: {} };
  if (Number.isFinite(flags.softMb) && flags.softMb !== null) {
    overrides.thresholds.debugSoftLimitMB = flags.softMb;
  }
  if (Number.isFinite(flags.hardMb) && flags.hardMb !== null) {
    overrides.thresholds.debugHardLimitMB = flags.hardMb;
  }
  if (Number.isFinite(flags.totalHardMb) && flags.totalHardMb !== null) {
    overrides.thresholds.totalTargetHardLimitMB = flags.totalHardMb;
  }

  const config = loadConfig({ overrides });

  if (command === "report") {
    const rep = analyzeArtifacts(config);
    if (flags.json) console.log(JSON.stringify(rep, null, 2));
    else printReport(rep);
    return;
  }

  if (command === "slim") {
    const res = slimDevArtifacts(config, {
      dryRun: flags.dryRun,
      force: flags.force,
      purgeTests: flags.purgeTests,
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else printSlimSummary(res);
    return;
  }

  if (command === "guard") {
    const res = guardThresholds(config, {
      dryRun: flags.dryRun,
      force: flags.force,
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else printGuardSummary(res);
    return;
  }

  if (command === "archive-release") {
    const res = archiveAndPurgeRelease(config, {
      dryRun: flags.dryRun,
      archive: true,
      purgeRelease: false,
      keepPdb: flags.keepPdb || config.release.archivePdb,
      noBundle: flags.noBundle,
      force: flags.force,
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else printReleaseSummary(res);
    return;
  }

  if (command === "clean-release") {
    const res = archiveAndPurgeRelease(config, {
      dryRun: flags.dryRun,
      archive: !flags.noArchive,
      purgeRelease: true,
      keepPdb: flags.keepPdb || config.release.archivePdb,
      noBundle: flags.noBundle,
      force: flags.force,
    });
    if (flags.json) console.log(JSON.stringify(res, null, 2));
    else printReleaseSummary(res);
    return;
  }

  if (command === "clean-all") {
    if (!flags.dryRun && !flags.yes) {
      console.error(
        `[DevDeck Artifacts] clean-all 将彻底清空 ${path.relative(
          config.rootDir,
          config.resolved.targetDir
        )} 与 dist/（保留 releases/）。请追加 --yes 确认，或先用 --dry-run 预览。`
      );
      process.exit(2);
    }
    const res = cleanAllArtifacts(config, {
      dryRun: flags.dryRun,
      force: flags.force,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      const tag = res.dryRun ? "[DRY-RUN 预演]" : "[已完成]";
      console.log(
        `[DevDeck Artifacts] ${tag} 全量清理完成: target (${formatBytes(
          res.beforeTargetBytes
        )}) + dist (${formatBytes(res.beforeDistBytes)}) -> 释放 ${formatBytes(
          res.reclaimedBytes
        )} (releases/ 归档已完整保留)`
      );
    }
    return;
  }

  console.error(`未知命令: ${command}`);
  printHelp();
  process.exit(1);
}

const isEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntry) {
  try {
    main();
  } catch (err) {
    console.error(`[DevDeck Artifacts] 错误: ${err.message || err}`);
    process.exit(1);
  }
}
