import assert from "assert";
import path from "path";
import { fileURLToPath } from "url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

async function loadHeaderLayoutModule() {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "utils", "headerLayout.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: "node16",
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  return import(dataUrl);
}

async function main() {
  const {
    HEADER_HYSTERESIS_PX,
    HEADER_MAX_TIER,
    flagsForHeaderTier,
    normalizeTierThresholds,
    resolveHeaderTier,
  } = await loadHeaderLayoutModule();

  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  test("1. flagsForHeaderTier maps tiers 0..5 monotonically", () => {
    assert.deepStrictEqual(flagsForHeaderTier(0), {
      shiftCompact: false,
      nodeCompact: false,
      actionsOverflow: false,
      gitChipsCompact: false,
      shiftMinimal: false,
    });
    assert.deepStrictEqual(flagsForHeaderTier(1), {
      shiftCompact: true,
      nodeCompact: false,
      actionsOverflow: false,
      gitChipsCompact: false,
      shiftMinimal: false,
    });
    assert.deepStrictEqual(flagsForHeaderTier(2), {
      shiftCompact: true,
      nodeCompact: true,
      actionsOverflow: false,
      gitChipsCompact: false,
      shiftMinimal: false,
    });
    assert.deepStrictEqual(flagsForHeaderTier(3), {
      shiftCompact: true,
      nodeCompact: true,
      actionsOverflow: true,
      gitChipsCompact: false,
      shiftMinimal: false,
    });
    assert.deepStrictEqual(flagsForHeaderTier(4), {
      shiftCompact: true,
      nodeCompact: true,
      actionsOverflow: true,
      gitChipsCompact: true,
      shiftMinimal: false,
    });
    assert.deepStrictEqual(flagsForHeaderTier(5), {
      shiftCompact: true,
      nodeCompact: true,
      actionsOverflow: true,
      gitChipsCompact: true,
      shiftMinimal: true,
    });
    assert.deepStrictEqual(flagsForHeaderTier(-3), flagsForHeaderTier(0));
    assert.deepStrictEqual(flagsForHeaderTier(99), flagsForHeaderTier(HEADER_MAX_TIER));
  });

  test("2. normalizeTierThresholds enforces monotonic non-increasing bounds", () => {
    assert.deepStrictEqual(
      normalizeTierThresholds([976.2, 921.1, 922.4, 788, 721, 685]),
      [977, 922, 922, 788, 721, 685]
    );
  });

  test("3. Busy panedb header compacts cleanly at 1187px (915px header) without hiding git chips or toolbar", () => {
    // Running + main + 未暂存 30 + Node 24.22.0 + 端口偏移 5173 → 1420
    const thresholds = [977, 921, 886, 788, 721, 685];
    assert.strictEqual(resolveHeaderTier(990, 0, thresholds), 0);
    assert.strictEqual(resolveHeaderTier(968, 0, thresholds), 1); // 1240px default window
    assert.strictEqual(resolveHeaderTier(915, 0, thresholds), 2); // 1187px screenshot width
    assert.strictEqual(resolveHeaderTier(828, 0, thresholds), 3); // 1100px window
    assert.strictEqual(resolveHeaderTier(728, 0, thresholds), 4); // 1000px min window
    assert.strictEqual(resolveHeaderTier(700, 0, thresholds), 5); // ultra tight
  });

  test("4. 16px hysteresis deadband prevents oscillation when resizing across thresholds", () => {
    const thresholds = [977, 921, 886, 788, 721, 685];
    let tier = 0;

    // Shrink below 921 -> jumps to tier 2
    tier = resolveHeaderTier(915, tier, thresholds);
    assert.strictEqual(tier, 2);

    // Widen into deadband [921, 937) -> stays calmly at tier 2
    assert.strictEqual(resolveHeaderTier(921, tier, thresholds), 2);
    assert.strictEqual(resolveHeaderTier(921 + HEADER_HYSTERESIS_PX - 1, tier, thresholds), 2);

    // Widen past 921 + 16 = 937 -> expands to tier 1
    tier = resolveHeaderTier(921 + HEADER_HYSTERESIS_PX, tier, thresholds);
    assert.strictEqual(tier, 1);

    // Shrink back into deadband [921, 937) -> stays calmly at tier 1
    assert.strictEqual(resolveHeaderTier(921, tier, thresholds), 1);
    assert.strictEqual(resolveHeaderTier(930, tier, thresholds), 1);

    // Shrink below 921 -> compacts back to tier 2
    assert.strictEqual(resolveHeaderTier(920, tier, thresholds), 2);
  });

  test("5. Zero-delta tiers (when shift badge or git chips are hidden) skip cleanly without sticking", () => {
    // No shift badge (T0 == T1 == 850), Node saves 40px (T2 == 810), Actions save 98px (T3 == 712),
    // no git chips (T4 == 712), no shift minimal (T5 == 712)
    const thresholds = [850, 850, 810, 712, 712, 712];

    // Shrink to 830 -> skips tier 1, lands on tier 2
    let tier = resolveHeaderTier(830, 0, thresholds);
    assert.strictEqual(tier, 2);

    // Shrink to 760 -> lands on tier 3 (does NOT unnecessarily jump to tier 4/5)
    tier = resolveHeaderTier(760, tier, thresholds);
    assert.strictEqual(tier, 3);

    // Widen to 866 (850 + 16) -> expands cleanly all the way back to tier 0
    tier = resolveHeaderTier(866, tier, thresholds);
    assert.strictEqual(tier, 0);
  });

  test("6. Minimal project stays at tier 0 even at minimum 1000px window (728px header)", () => {
    const thresholds = [520, 520, 520, 422, 422, 422];
    assert.strictEqual(resolveHeaderTier(728, 0, thresholds), 0);
  });

  test("7. Zero or non-finite width preserves current tier safely", () => {
    const thresholds = [977, 921, 886, 788, 721, 685];
    assert.strictEqual(resolveHeaderTier(0, 2, thresholds), 2);
    assert.strictEqual(resolveHeaderTier(Number.NaN, 3, thresholds), 3);
  });

  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      t.fn();
      console.log(`PASS  ${t.name}`);
      passed += 1;
    } catch (err) {
      console.error(`FAIL  ${t.name}`);
      console.error(`      ${err && err.stack ? err.stack : err}`);
      failed += 1;
    }
  }

  console.log(`\nHeader Layout Test Summary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
