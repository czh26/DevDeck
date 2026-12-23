import assert from "assert";
import path from "path";
import { fileURLToPath } from "url";
import * as esbuild from "esbuild";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

async function loadReorderModule() {
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, "src", "utils", "sidebarReorder.ts")],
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

function makeProject(id, name = id) {
  return {
    id,
    name,
    cwd: `C:\\work\\${id}`,
    command: "pnpm",
    args: ["run", "dev"],
    stopCommand: null,
    stopTimeoutMs: 5000,
    extraPaths: [],
    env: {},
    expectedPort: null,
    autoOpenBrowser: false,
    nodeVersion: null,
  };
}

function makeBaseConfig() {
  return {
    version: 1,
    settings: {
      theme: "mist-blue",
      defaultEditor: "code",
      minimizeToTray: true,
      releaseWebviewOnTray: true,
      maxLogLines: 3000,
      maxLogBytesPerProject: 1048576,
      injectFullstackEnv: true,
      autoStartOnBoot: false,
    },
    groups: [
      { id: "g1", name: "前端组", projectIds: ["p1", "p2", "p3"] },
      { id: "g2", name: "后端组", projectIds: ["p4", "p5"] },
      { id: "g3", name: "空分组", projectIds: [] },
    ],
    projects: [
      makeProject("p1"),
      makeProject("u1"),
      makeProject("p2"),
      makeProject("p4"),
      makeProject("u2"),
      makeProject("p3"),
      makeProject("p5"),
      makeProject("u3"),
    ],
  };
}

async function main() {
  const { applyProjectMove, applyGroupReorder, getUngroupedProjectIds } =
    await loadReorderModule();

  const tests = [];
  const test = (name, fn) => tests.push({ name, fn });

  test("1. Same-group reorder moves item down with exact index shift", () => {
    const cfg = makeBaseConfig();
    const res = applyProjectMove(
      cfg,
      "p1",
      { kind: "group", groupId: "g1" },
      { container: { kind: "group", groupId: "g1" }, index: 2 }
    );
    assert.strictEqual(res.changed, true);
    assert.deepStrictEqual(res.config.groups[0].projectIds, ["p2", "p1", "p3"]);
    // Immutability check
    assert.deepStrictEqual(cfg.groups[0].projectIds, ["p1", "p2", "p3"]);
  });

  test("2. Same-group reorder moves item to end and up to top", () => {
    const cfg = makeBaseConfig();
    const toEnd = applyProjectMove(
      cfg,
      "p1",
      { kind: "group", groupId: "g1" },
      { container: { kind: "group", groupId: "g1" }, index: 3 }
    );
    assert.strictEqual(toEnd.changed, true);
    assert.deepStrictEqual(toEnd.config.groups[0].projectIds, ["p2", "p3", "p1"]);

    const toTop = applyProjectMove(
      toEnd.config,
      "p1",
      { kind: "group", groupId: "g1" },
      { container: { kind: "group", groupId: "g1" }, index: 0 }
    );
    assert.strictEqual(toTop.changed, true);
    assert.deepStrictEqual(toTop.config.groups[0].projectIds, ["p1", "p2", "p3"]);
  });

  test("3. Same-group drop on current or immediately-after slot is a no-op", () => {
    const cfg = makeBaseConfig();
    const same = applyProjectMove(
      cfg,
      "p2",
      { kind: "group", groupId: "g1" },
      { container: { kind: "group", groupId: "g1" }, index: 1 }
    );
    assert.strictEqual(same.changed, false);

    const next = applyProjectMove(
      cfg,
      "p2",
      { kind: "group", groupId: "g1" },
      { container: { kind: "group", groupId: "g1" }, index: 2 }
    );
    assert.strictEqual(next.changed, false);
  });

  test("4. Cross-group move removes from source group and inserts at target index", () => {
    const cfg = makeBaseConfig();
    const res = applyProjectMove(
      cfg,
      "p2",
      { kind: "group", groupId: "g1" },
      { container: { kind: "group", groupId: "g2" }, index: 1 }
    );
    assert.strictEqual(res.changed, true);
    assert.strictEqual(res.notice, undefined);
    assert.deepStrictEqual(res.config.groups[0].projectIds, ["p1", "p3"]);
    assert.deepStrictEqual(res.config.groups[1].projectIds, ["p4", "p2", "p5"]);
  });

  test("5. Cross-group move into an empty group inserts at index 0", () => {
    const cfg = makeBaseConfig();
    const res = applyProjectMove(
      cfg,
      "p4",
      { kind: "group", groupId: "g2" },
      { container: { kind: "group", groupId: "g3" }, index: 0 }
    );
    assert.strictEqual(res.changed, true);
    assert.deepStrictEqual(res.config.groups[1].projectIds, ["p5"]);
    assert.deepStrictEqual(res.config.groups[2].projectIds, ["p4"]);
  });

  test("6. Cross-group move of shared project already in target group deduplicates and repositions", () => {
    const cfg = makeBaseConfig();
    cfg.groups[1].projectIds = ["p4", "p2", "p5"]; // p2 is shared in g1 and g2
    const res = applyProjectMove(
      cfg,
      "p2",
      { kind: "group", groupId: "g1" },
      { container: { kind: "group", groupId: "g2" }, index: 0 }
    );
    assert.strictEqual(res.changed, true);
    assert.deepStrictEqual(res.config.groups[0].projectIds, ["p1", "p3"]);
    assert.deepStrictEqual(res.config.groups[1].projectIds, ["p2", "p4", "p5"]);
    assert.ok(res.notice && res.notice.kind === "info");
  });

  test("7. Ungrouped project dragged into a group leaves ungrouped list", () => {
    const cfg = makeBaseConfig();
    const res = applyProjectMove(
      cfg,
      "u2",
      { kind: "ungrouped" },
      { container: { kind: "group", groupId: "g2" }, index: 1 }
    );
    assert.strictEqual(res.changed, true);
    assert.deepStrictEqual(res.config.groups[1].projectIds, ["p4", "u2", "p5"]);
    assert.deepStrictEqual(getUngroupedProjectIds(res.config), ["u1", "u3"]);
  });

  test("8. Grouped project dragged into ungrouped lands at exact slot while preserving grouped positions", () => {
    const cfg = makeBaseConfig();
    const res = applyProjectMove(
      cfg,
      "p2",
      { kind: "group", groupId: "g1" },
      { container: { kind: "ungrouped" }, index: 2 }
    );
    assert.strictEqual(res.changed, true);
    assert.strictEqual(res.notice, undefined);
    assert.deepStrictEqual(res.config.groups[0].projectIds, ["p1", "p3"]);
    assert.deepStrictEqual(getUngroupedProjectIds(res.config), ["u1", "u2", "p2", "u3"]);
    // Grouped projects keep their exact array indices in config.projects!
    const ids = res.config.projects.map((p) => p.id);
    assert.strictEqual(ids[0], "p1");
    assert.strictEqual(ids[3], "p4");
    assert.strictEqual(ids[5], "p3");
    assert.strictEqual(ids[6], "p5");
  });

  test("9. Shared project dragged to ungrouped removes only from source group and emits notice", () => {
    const cfg = makeBaseConfig();
    cfg.groups[1].projectIds.push("p2"); // shared between g1 and g2
    const res = applyProjectMove(
      cfg,
      "p2",
      { kind: "group", groupId: "g1" },
      { container: { kind: "ungrouped" }, index: 0 }
    );
    assert.strictEqual(res.changed, true);
    assert.deepStrictEqual(res.config.groups[0].projectIds, ["p1", "p3"]);
    assert.deepStrictEqual(res.config.groups[1].projectIds, ["p4", "p5", "p2"]);
    assert.deepStrictEqual(getUngroupedProjectIds(res.config), ["u1", "u2", "u3"]);
    assert.ok(res.notice && res.notice.message.includes("后端组"));
  });

  test("10. Ungrouped reorder permutes only ungrouped slots in config.projects", () => {
    const cfg = makeBaseConfig();
    const res = applyProjectMove(
      cfg,
      "u3",
      { kind: "ungrouped" },
      { container: { kind: "ungrouped" }, index: 0 }
    );
    assert.strictEqual(res.changed, true);
    assert.deepStrictEqual(getUngroupedProjectIds(res.config), ["u3", "u1", "u2"]);
    assert.deepStrictEqual(
      res.config.projects.map((p) => p.id),
      ["p1", "u3", "p2", "p4", "u1", "p3", "p5", "u2"]
    );

    const noop = applyProjectMove(
      res.config,
      "u1",
      { kind: "ungrouped" },
      { container: { kind: "ungrouped" }, index: 2 }
    );
    assert.strictEqual(noop.changed, false);
  });

  test("11. Dangling stale projectIds in group are sanitized cleanly without index drift", () => {
    const cfg = makeBaseConfig();
    cfg.groups[0].projectIds = ["ghost_old", "p1", "p2", "p1", "p3"];
    const res = applyProjectMove(
      cfg,
      "p3",
      { kind: "group", groupId: "g1" },
      { container: { kind: "group", groupId: "g1" }, index: 0 }
    );
    assert.strictEqual(res.changed, true);
    assert.deepStrictEqual(res.config.groups[0].projectIds, ["p3", "p1", "p2"]);
  });

  test("12. Group reorder handles move down, move up, and no-op", () => {
    const cfg = makeBaseConfig();
    const down = applyGroupReorder(cfg, "g1", 3);
    assert.strictEqual(down.changed, true);
    assert.deepStrictEqual(
      down.config.groups.map((g) => g.id),
      ["g2", "g3", "g1"]
    );
    assert.deepStrictEqual(
      cfg.groups.map((g) => g.id),
      ["g1", "g2", "g3"]
    );

    const up = applyGroupReorder(down.config, "g1", 1);
    assert.strictEqual(up.changed, true);
    assert.deepStrictEqual(
      up.config.groups.map((g) => g.id),
      ["g2", "g1", "g3"]
    );

    const noop = applyGroupReorder(up.config, "g1", 2);
    assert.strictEqual(noop.changed, false);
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

  console.log(`\nSidebar Reorder Test Summary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
