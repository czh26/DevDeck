import type {
  DetectedNodeSpec,
  ProjectConfig,
  ScannedProject,
  ScriptOption,
  StopCommand,
  WorkspaceConfig,
} from "../api/tauri";
import { formatArgsString, genId, parseArgsString } from "./dom";

export type BatchTypeCategory =
  | "node"
  | "java"
  | "python"
  | "go"
  | "rust"
  | "docker"
  | "unknown";

export const BATCH_TYPE_LABELS: Record<BatchTypeCategory, string> = {
  node: "Node",
  java: "Java",
  python: "Python",
  go: "Go",
  rust: "Rust",
  docker: "Docker",
  unknown: "未识别",
};

export interface BatchDraftRow {
  rowId: string;
  cwd: string;
  pathKey: string;
  name: string;
  autoRenamedFrom: string | null;
  projectType: string;
  detectedManager: string | null;
  availableScripts: ScriptOption[];
  /** Index into `availableScripts`, or -1 for custom command/args editing. */
  selectedScriptIdx: number;
  initialCommand: string;
  command: string;
  argsText: string;
  stopCommand: StopCommand | null;
  expectedPortText: string;
  detectedNodeVersion: DetectedNodeSpec | null;
  checked: boolean;
  alreadyImported: boolean;
  existingProjectName: string | null;
}

export type BatchGroupAssignment =
  | { mode: "none" }
  | { mode: "existing"; groupId: string }
  | { mode: "new"; groupName: string };

export type BatchImportPlanResult =
  | {
      ok: true;
      nextConfig: WorkspaceConfig;
      createdProjects: ProjectConfig[];
      targetGroupName: string | null;
      createdGroup: boolean;
    }
  | {
      ok: false;
      title: string;
      message: string;
      invalidRowId?: string;
      invalidField?: "name" | "command" | "port" | "group";
    };

/**
 * Normalize a Windows/POSIX directory path into a canonical case-insensitive dedup key.
 */
export function normalizePathKey(rawPath: string): string {
  let s = rawPath.trim();
  if (!s) return "";

  if (s.startsWith("\\\\?\\UNC\\")) {
    s = `\\\\${s.slice("\\\\?\\UNC\\".length)}`;
  } else if (s.startsWith("\\\\?\\")) {
    s = s.slice("\\\\?\\".length);
  }

  s = s.replace(/\//g, "\\");

  const isUnc = s.startsWith("\\\\");
  if (isUnc) {
    s = `\\\\${s.slice(2).replace(/\\+/g, "\\")}`;
  } else {
    s = s.replace(/\\+/g, "\\");
  }

  // Strip trailing backslashes except drive roots (e.g. `C:\`) or bare `\`
  while (s.length > 1 && s.endsWith("\\")) {
    if (s.length === 3 && /^[a-zA-Z]:\\$/.test(s)) break;
    s = s.slice(0, -1);
  }

  return s.toLowerCase();
}

interface ParsedPath {
  prefix: string;
  segments: string[];
}

function parsePath(rawPath: string): ParsedPath {
  let s = rawPath.trim();
  if (s.startsWith("\\\\?\\UNC\\")) {
    s = `\\\\${s.slice("\\\\?\\UNC\\".length)}`;
  } else if (s.startsWith("\\\\?\\")) {
    s = s.slice("\\\\?\\".length);
  }
  s = s.replace(/\//g, "\\");

  // Windows drive letter path: `D:\foo\bar`
  const driveMatch = s.match(/^([a-zA-Z]:)(?:\\(.*))?$/);
  if (driveMatch) {
    const prefix = driveMatch[1];
    const rest = driveMatch[2] ?? "";
    const segments = rest.split("\\").filter(Boolean);
    return { prefix, segments };
  }

  // UNC path: `\\server\share\foo\bar`
  if (s.startsWith("\\\\")) {
    const parts = s.slice(2).split("\\").filter(Boolean);
    if (parts.length >= 2) {
      return {
        prefix: `\\\\${parts[0]}\\${parts[1]}`,
        segments: parts.slice(2),
      };
    }
    return { prefix: s, segments: [] };
  }

  // POSIX-style fallback
  const leadingSlash = s.startsWith("\\");
  const segments = s.split("\\").filter(Boolean);
  return { prefix: leadingSlash ? "\\" : "", segments };
}

function formatParsedPath(parsed: ParsedPath): string {
  if (parsed.prefix === "\\") {
    return `\\${parsed.segments.join("\\")}`;
  }
  if (/^[a-zA-Z]:$/.test(parsed.prefix)) {
    return parsed.segments.length > 0
      ? `${parsed.prefix}\\${parsed.segments.join("\\")}`
      : `${parsed.prefix}\\`;
  }
  if (parsed.prefix.startsWith("\\\\")) {
    return parsed.segments.length > 0
      ? `${parsed.prefix}\\${parsed.segments.join("\\")}`
      : parsed.prefix;
  }
  return parsed.segments.join("\\");
}

export function getParentDirPath(cwd: string): string | null {
  const parsed = parsePath(cwd);
  if (parsed.segments.length === 0) return null;
  const parent: ParsedPath = {
    prefix: parsed.prefix,
    segments: parsed.segments.slice(0, -1),
  };
  const out = formatParsedPath(parent);
  return out || null;
}

export function getParentDirName(cwd: string): string {
  const parsed = parsePath(cwd);
  if (parsed.segments.length < 2) return "";
  return parsed.segments[parsed.segments.length - 2] ?? "";
}

/**
 * Derive a sensible default workspace group name from selected project directories.
 * Prefers the deepest shared ancestor directory name (skipping bare drive/UNC roots),
 * falling back to the immediate parent folder name of the first project.
 */
export function suggestGroupName(cwds: string[]): string {
  const parentParsedList = cwds
    .map((cwd) => parsePath(cwd))
    .filter((p) => p.segments.length >= 1)
    .map((p) => ({
      prefix: p.prefix,
      segments: p.segments.slice(0, -1),
    }));

  if (parentParsedList.length === 0) return "";

  const first = parentParsedList[0];
  const samePrefix = parentParsedList.every(
    (p) => p.prefix.toLowerCase() === first.prefix.toLowerCase()
  );

  if (samePrefix && first.segments.length > 0) {
    let commonLen = first.segments.length;
    for (let i = 1; i < parentParsedList.length; i++) {
      const segs = parentParsedList[i].segments;
      let j = 0;
      const limit = Math.min(commonLen, segs.length);
      while (j < limit && first.segments[j].toLowerCase() === segs[j].toLowerCase()) {
        j += 1;
      }
      commonLen = j;
      if (commonLen === 0) break;
    }
    if (commonLen > 0) {
      return first.segments[commonLen - 1] ?? "";
    }
  }

  return first.segments[first.segments.length - 1] ?? "";
}

export function getBatchTypeCategory(projectType: string): BatchTypeCategory {
  switch (projectType.toLowerCase()) {
    case "node":
      return "node";
    case "maven":
    case "gradle":
    case "java":
      return "java";
    case "python":
      return "python";
    case "go":
      return "go";
    case "rust":
      return "rust";
    case "docker":
      return "docker";
    default:
      return "unknown";
  }
}

/**
 * Startup orchestration layer order for full-stack groups:
 * Docker infrastructure -> Backend services -> Custom/Unknown -> Frontend (Node).
 */
export function getStartupLayerPriority(projectType: string): number {
  switch (projectType.toLowerCase()) {
    case "docker":
      return 0;
    case "maven":
    case "gradle":
    case "java":
    case "go":
    case "rust":
    case "python":
      return 1;
    case "node":
      return 3;
    default:
      return 2;
  }
}

export function disambiguateProjectName(
  baseName: string,
  cwd: string,
  usedNamesLower: Set<string>
): { name: string; renamed: boolean } {
  const cleanBase = baseName.trim() || "project";
  if (!usedNamesLower.has(cleanBase.toLowerCase())) {
    usedNamesLower.add(cleanBase.toLowerCase());
    return { name: cleanBase, renamed: false };
  }

  const parent = getParentDirName(cwd).trim();
  if (parent && parent.toLowerCase() !== cleanBase.toLowerCase()) {
    const prefixed = `${parent}-${cleanBase}`;
    if (!usedNamesLower.has(prefixed.toLowerCase())) {
      usedNamesLower.add(prefixed.toLowerCase());
      return { name: prefixed, renamed: true };
    }
  }

  for (let n = 2; n < 1000; n++) {
    const candidate = `${cleanBase}-${n}`;
    if (!usedNamesLower.has(candidate.toLowerCase())) {
      usedNamesLower.add(candidate.toLowerCase());
      return { name: candidate, renamed: true };
    }
  }

  const fallback = `${cleanBase}-${Date.now().toString(36)}`;
  usedNamesLower.add(fallback.toLowerCase());
  return { name: fallback, renamed: true };
}

export function createDraftRowFromScan(
  scanned: ScannedProject,
  existingByPathKey: Map<string, ProjectConfig>,
  usedNamesLower: Set<string>
): BatchDraftRow {
  const pathKey = normalizePathKey(scanned.cwd);
  const existing = existingByPathKey.get(pathKey) ?? null;
  const alreadyImported = existing !== null;

  const formattedArgs = formatArgsString(scanned.args);
  const matchedScriptIdx = scanned.availableScripts.findIndex(
    (opt) => opt.command === scanned.command && formatArgsString(opt.args) === formattedArgs
  );

  let finalName = scanned.name.trim() || "project";
  let autoRenamedFrom: string | null = null;
  if (!alreadyImported) {
    const res = disambiguateProjectName(finalName, scanned.cwd, usedNamesLower);
    if (res.renamed) {
      autoRenamedFrom = finalName;
    }
    finalName = res.name;
  }

  const hasCommand = scanned.command.trim().length > 0;

  return {
    rowId: genId("brow"),
    cwd: scanned.cwd,
    pathKey,
    name: existing ? existing.name : finalName,
    autoRenamedFrom,
    projectType: scanned.projectType,
    detectedManager: scanned.detectedManager,
    availableScripts: scanned.availableScripts,
    selectedScriptIdx: matchedScriptIdx >= 0 ? matchedScriptIdx : -1,
    initialCommand: scanned.command,
    command: scanned.command,
    argsText: formattedArgs,
    stopCommand: scanned.stopCommand,
    expectedPortText: scanned.expectedPort ? String(scanned.expectedPort) : "",
    detectedNodeVersion: scanned.detectedNodeVersion,
    checked: !alreadyImported && hasCommand,
    alreadyImported,
    existingProjectName: existing?.name ?? null,
  };
}

export function parseExpectedPort(raw: string): { valid: boolean; port: number | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true, port: null };
  if (!/^\d+$/.test(trimmed)) return { valid: false, port: null };
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    return { valid: false, port: null };
  }
  return { valid: true, port: num };
}

/**
 * Compute non-blocking port conflict warnings for checked batch rows against both
 * sibling checked rows and existing configured workspace projects.
 */
export function computeBatchPortConflicts(
  rows: BatchDraftRow[],
  existingProjects: ProjectConfig[]
): Map<string, string> {
  const conflicts = new Map<string, string>();

  const existingByPort = new Map<number, string[]>();
  for (const proj of existingProjects) {
    if (proj.expectedPort && proj.expectedPort >= 1 && proj.expectedPort <= 65535) {
      const list = existingByPort.get(proj.expectedPort) ?? [];
      list.push(proj.name);
      existingByPort.set(proj.expectedPort, list);
    }
  }

  const batchByPort = new Map<number, BatchDraftRow[]>();
  for (const row of rows) {
    if (!row.checked || row.alreadyImported) continue;
    const parsed = parseExpectedPort(row.expectedPortText);
    if (parsed.valid && parsed.port !== null) {
      const list = batchByPort.get(parsed.port) ?? [];
      list.push(row);
      batchByPort.set(parsed.port, list);
    }
  }

  for (const [port, batchRows] of batchByPort.entries()) {
    const existingNames = existingByPort.get(port) ?? [];
    for (const row of batchRows) {
      const siblingNames = batchRows
        .filter((other) => other.rowId !== row.rowId)
        .map((other) => other.name.trim() || other.cwd);

      if (siblingNames.length === 0 && existingNames.length === 0) continue;

      const parts: string[] = [];
      if (siblingNames.length > 0) {
        parts.push(`本次导入的「${siblingNames.slice(0, 2).join("、")}${siblingNames.length > 2 ? "…" : ""}」`);
      }
      if (existingNames.length > 0) {
        parts.push(`已有项目「${existingNames.slice(0, 2).join("、")}${existingNames.length > 2 ? "…" : ""}」`);
      }
      conflicts.set(row.rowId, `端口 ${port} 与${parts.join("及")}冲突`);
    }
  }

  return conflicts;
}

function generateUniqueId(prefix: string, usedIds: Set<string>): string {
  let id = genId(prefix);
  while (usedIds.has(id)) {
    id = genId(prefix);
  }
  usedIds.add(id);
  return id;
}

/**
 * Validate selected rows and construct a single atomic WorkspaceConfig update,
 * sorting newly added group members by Docker -> Backend -> Custom -> Frontend.
 */
export function buildBatchImportPlan(opts: {
  rows: BatchDraftRow[];
  currentConfig: WorkspaceConfig;
  nvmAvailable: boolean;
  group: BatchGroupAssignment;
}): BatchImportPlanResult {
  const selectedRows = opts.rows.filter((r) => r.checked && !r.alreadyImported);
  if (selectedRows.length === 0) {
    return {
      ok: false,
      title: "没有可导入的项目",
      message: "请至少勾选一个尚未导入的项目目录",
    };
  }

  for (const row of selectedRows) {
    if (!row.name.trim()) {
      return {
        ok: false,
        title: "项目名称不能为空",
        message: `请为目录 ${row.cwd} 填写项目名称`,
        invalidRowId: row.rowId,
        invalidField: "name",
      };
    }
    if (!row.command.trim()) {
      return {
        ok: false,
        title: "启动命令不能为空",
        message: `项目「${row.name.trim()}」未识别到默认启动命令，请填写启动命令或取消勾选`,
        invalidRowId: row.rowId,
        invalidField: "command",
      };
    }
    const portParsed = parseExpectedPort(row.expectedPortText);
    if (!portParsed.valid) {
      return {
        ok: false,
        title: "期望端口格式无效",
        message: `项目「${row.name.trim()}」的端口必须是 1–65535 的整数，或留空`,
        invalidRowId: row.rowId,
        invalidField: "port",
      };
    }
  }

  if (opts.group.mode === "new" && !opts.group.groupName.trim()) {
    return {
      ok: false,
      title: "请填写新分组名称",
      message: "已选择新建工作分组，请输入分组名称或改选其他分组方式",
      invalidField: "group",
    };
  }

  const nextConfig = JSON.parse(JSON.stringify(opts.currentConfig)) as WorkspaceConfig;
  const usedProjectIds = new Set(nextConfig.projects.map((p) => p.id));
  const usedGroupIds = new Set(nextConfig.groups.map((g) => g.id));

  const createdWithMeta: Array<{
    project: ProjectConfig;
    projectType: string;
    originalIdx: number;
  }> = [];

  for (let i = 0; i < selectedRows.length; i++) {
    const row = selectedRows[i];
    const portParsed = parseExpectedPort(row.expectedPortText);
    const trimmedCmd = row.command.trim();
    const keepStopCommand =
      row.stopCommand &&
      row.initialCommand.trim().toLowerCase() === trimmedCmd.toLowerCase()
        ? { ...row.stopCommand, args: [...row.stopCommand.args] }
        : null;

    const project: ProjectConfig = {
      id: generateUniqueId("prj", usedProjectIds),
      name: row.name.trim(),
      cwd: row.cwd,
      command: trimmedCmd,
      args: parseArgsString(row.argsText),
      stopCommand: keepStopCommand,
      stopTimeoutMs: 5000,
      extraPaths: [],
      env: {},
      expectedPort: portParsed.port,
      autoOpenBrowser: false,
      nodeVersion: row.detectedNodeVersion && opts.nvmAvailable ? "auto" : null,
    };

    nextConfig.projects.push(project);
    createdWithMeta.push({
      project,
      projectType: row.projectType,
      originalIdx: i,
    });
  }

  const sortedForGroup = [...createdWithMeta]
    .sort((a, b) => {
      const pa = getStartupLayerPriority(a.projectType);
      const pb = getStartupLayerPriority(b.projectType);
      if (pa !== pb) return pa - pb;
      return a.originalIdx - b.originalIdx;
    })
    .map((entry) => entry.project.id);

  let targetGroupName: string | null = null;
  let createdGroup = false;

  if (opts.group.mode === "new") {
    const groupName = opts.group.groupName.trim();
    nextConfig.groups.push({
      id: generateUniqueId("grp", usedGroupIds),
      name: groupName,
      projectIds: sortedForGroup,
    });
    targetGroupName = groupName;
    createdGroup = true;
  } else if (opts.group.mode === "existing") {
    const targetGroupId = opts.group.groupId;
    const targetGroup = nextConfig.groups.find((g) => g.id === targetGroupId);
    if (!targetGroup) {
      return {
        ok: false,
        title: "目标分组不存在",
        message: "请选择有效的工作分组或改为不分组",
        invalidField: "group",
      };
    }
    for (const pid of sortedForGroup) {
      if (!targetGroup.projectIds.includes(pid)) {
        targetGroup.projectIds.push(pid);
      }
    }
    targetGroupName = targetGroup.name;
  }

  return {
    ok: true,
    nextConfig,
    createdProjects: createdWithMeta.map((e) => e.project),
    targetGroupName,
    createdGroup,
  };
}
