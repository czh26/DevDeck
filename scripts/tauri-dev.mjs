import { spawn } from "child_process";
import { guardThresholds, loadConfig, slimDevArtifacts } from "./lib/artifact-engine.mjs";
import { printGuardSummary, printSlimSummary } from "./artifacts.mjs";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function splitArgs(argv) {
  let noClean = false;
  let dryRunClean = false;
  const passThrough = [];
  for (const arg of argv) {
    if (arg === "--no-clean") noClean = true;
    else if (arg === "--dry-run-clean") dryRunClean = true;
    else passThrough.push(arg);
  }
  return { noClean, dryRunClean, passThrough };
}

async function main() {
  const { noClean, dryRunClean, passThrough } = splitArgs(process.argv.slice(2));
  const config = loadConfig();

  console.log(`[DevDeck Dev] 启动 cargo tauri dev ${passThrough.join(" ")}`.trim());

  const child = spawn("cargo", ["tauri", "dev", ...passThrough], {
    cwd: config.rootDir,
    stdio: "inherit",
    windowsHide: false,
  });

  let interrupted = false;
  const onSignal = (sig) => {
    interrupted = true;
    try {
      child.kill(sig);
    } catch (_) {}
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));

  const exitCode = await new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code === null ? 0 : code));
  });

  if (noClean) {
    process.exit(interrupted ? 0 : exitCode);
  }

  // Wait briefly for Windows file locks held by cargo/esbuild to settle before post-exit slimming
  await sleep(350);

  console.log("\n[DevDeck Dev] 开发会话结束，执行开发态热缓存瘦身与容量阈值巡检...");
  try {
    const slimRes = slimDevArtifacts(config, { dryRun: dryRunClean });
    printSlimSummary(slimRes);

    const guardRes = guardThresholds(config, { dryRun: dryRunClean });
    printGuardSummary(guardRes);
  } catch (err) {
    console.error(`[DevDeck Dev] 退出后瘦身提示: ${err.message || err}`);
  }

  process.exit(interrupted ? 0 : exitCode);
}

main().catch((err) => {
  console.error(`[DevDeck Dev] 异常: ${err.message || err}`);
  process.exit(1);
});
