import path from "path";
import { spawn } from "child_process";
import { guardThresholds, loadConfig, slimDevArtifacts } from "./lib/artifact-engine.mjs";
import { printGuardSummary, printSlimSummary } from "./artifacts.mjs";

function splitArgs(argv) {
  let noClean = false;
  let cleanTest = false;
  let dryRunClean = false;
  const passThrough = [];
  for (const arg of argv) {
    if (arg === "--no-clean") noClean = true;
    else if (arg === "--clean-test") cleanTest = true;
    else if (arg === "--dry-run-clean") dryRunClean = true;
    else passThrough.push(arg);
  }
  return { noClean, cleanTest, dryRunClean, passThrough };
}

async function main() {
  const { noClean, cleanTest, dryRunClean, passThrough } = splitArgs(process.argv.slice(2));
  const config = loadConfig();
  const manifestPath = path.join(config.resolved.tauriDir, "Cargo.toml");

  const cargoArgs = ["test", "--manifest-path", manifestPath, ...passThrough];
  console.log(`[DevDeck Test] 运行 cargo ${cargoArgs.join(" ")}`);

  const exitCode = await new Promise((resolve, reject) => {
    const child = spawn("cargo", cargoArgs, {
      cwd: config.rootDir,
      stdio: "inherit",
      windowsHide: false,
    });
    child.on("error", reject);
    child.on("close", (code) => resolve(code === null ? 1 : code));
  });

  if (exitCode !== 0) {
    console.error(`\n[DevDeck Test] 测试未通过 (exit=${exitCode})，保留编译现场便于定位。`);
    process.exit(exitCode);
  }

  if (noClean) return;

  console.log("\n[DevDeck Test] 测试全部通过，执行产物瘦身与阈值巡检...");
  if (cleanTest) {
    const slimRes = slimDevArtifacts(config, {
      dryRun: dryRunClean,
      purgeTests: true,
    });
    printSlimSummary(slimRes);
  } else {
    const slimRes = slimDevArtifacts(config, { dryRun: dryRunClean });
    printSlimSummary(slimRes);
  }

  const guardRes = guardThresholds(config, { dryRun: dryRunClean });
  printGuardSummary(guardRes);
}

main().catch((err) => {
  console.error(`[DevDeck Test] 异常: ${err.message || err}`);
  process.exit(1);
});
