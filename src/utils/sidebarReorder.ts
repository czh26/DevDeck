import type { ProjectConfig, ProjectGroup, WorkspaceConfig } from "../api/tauri";

export type ProjectContainer =
  | { kind: "group"; groupId: string }
  | { kind: "ungrouped" };

export interface ProjectDropTarget {
  container: ProjectContainer;
  /**
   * Insertion slot index (0 .. visibleLength) within the target container
   * BEFORE removing the source item (matching rendered DOM slot positions).
   */
  index: number;
}

export interface ReorderNotice {
  kind: "info" | "warn";
  title: string;
  message: string;
}

export interface ReorderOutcome {
  changed: boolean;
  config: WorkspaceConfig;
  notice?: ReorderNotice;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function cloneGroups(groups: readonly ProjectGroup[]): ProjectGroup[] {
  return groups.map((g) => ({
    ...g,
    projectIds: [...g.projectIds],
  }));
}

/**
 * Filter out dangling/non-existent project IDs and deduplicate while preserving order.
 * Matches how SidebarView renders valid members of each group.
 */
export function getValidGroupProjectIds(
  projectIds: readonly string[],
  validProjectIds: ReadonlySet<string>
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of projectIds) {
    if (validProjectIds.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/**
 * Compute currently ungrouped project IDs in exact `config.projects` order.
 */
export function getUngroupedProjectIds(config: WorkspaceConfig): string[] {
  const validIds = new Set(config.projects.map((p) => p.id));
  const groupedIds = new Set<string>();
  for (const grp of config.groups) {
    for (const pid of grp.projectIds) {
      if (validIds.has(pid)) {
        groupedIds.add(pid);
      }
    }
  }
  return config.projects.filter((p) => !groupedIds.has(p.id)).map((p) => p.id);
}

/**
 * Reorder only the subset of projects listed in `desiredUngroupedOrder` by filling
 * back into the exact array slots they collectively occupy in `projects`, leaving
 * all grouped projects' positions untouched.
 */
function reorderSubsetInProjects(
  projects: readonly ProjectConfig[],
  desiredSubsetOrder: readonly string[]
): ProjectConfig[] {
  const subsetSet = new Set(desiredSubsetOrder);
  const byId = new Map<string, ProjectConfig>();
  for (const p of projects) {
    byId.set(p.id, p);
  }

  const orderedSubset: ProjectConfig[] = [];
  for (const id of desiredSubsetOrder) {
    const p = byId.get(id);
    if (p) orderedSubset.push(p);
  }

  let cursor = 0;
  return projects.map((p) => {
    if (subsetSet.has(p.id) && cursor < orderedSubset.length) {
      return orderedSubset[cursor++];
    }
    return p;
  });
}

/**
 * Pure immutable calculation for dragging a project card:
 * - Reorder within the same group
 * - Move across groups (pure move semantics; deduplicates if already shared in target group)
 * - Move from ungrouped into a group
 * - Move from a group to ungrouped (preserving remaining group memberships if shared)
 * - Reorder within ungrouped projects
 */
export function applyProjectMove(
  config: WorkspaceConfig,
  projectId: string,
  source: ProjectContainer,
  target: ProjectDropTarget
): ReorderOutcome {
  const validProjectIds = new Set(config.projects.map((p) => p.id));
  if (!validProjectIds.has(projectId)) {
    return { changed: false, config };
  }

  // Case 1: Same-group reorder
  if (
    source.kind === "group" &&
    target.container.kind === "group" &&
    source.groupId === target.container.groupId
  ) {
    const groupIdx = config.groups.findIndex((g) => g.id === source.groupId);
    if (groupIdx < 0) return { changed: false, config };

    const currentIds = getValidGroupProjectIds(config.groups[groupIdx].projectIds, validProjectIds);
    const fromIdx = currentIds.indexOf(projectId);
    if (fromIdx < 0) return { changed: false, config };

    const rawTargetIdx = clamp(Math.trunc(target.index), 0, currentIds.length);
    if (rawTargetIdx === fromIdx || rawTargetIdx === fromIdx + 1) {
      return { changed: false, config };
    }

    const nextIds = [...currentIds];
    nextIds.splice(fromIdx, 1);
    const insertIdx = fromIdx < rawTargetIdx ? rawTargetIdx - 1 : rawTargetIdx;
    nextIds.splice(insertIdx, 0, projectId);

    if (arraysEqual(currentIds, nextIds)) {
      return { changed: false, config };
    }

    const nextGroups = cloneGroups(config.groups);
    nextGroups[groupIdx].projectIds = nextIds;
    return {
      changed: true,
      config: {
        ...config,
        groups: nextGroups,
        projects: [...config.projects],
      },
    };
  }

  // Case 2: Cross-group move (group A -> group B)
  if (
    source.kind === "group" &&
    target.container.kind === "group" &&
    source.groupId !== target.container.groupId
  ) {
    const srcGroupId = source.groupId;
    const dstGroupId = target.container.groupId;
    const srcIdx = config.groups.findIndex((g) => g.id === srcGroupId);
    const dstIdx = config.groups.findIndex((g) => g.id === dstGroupId);
    if (srcIdx < 0 || dstIdx < 0) return { changed: false, config };

    const srcIds = getValidGroupProjectIds(config.groups[srcIdx].projectIds, validProjectIds);
    if (!srcIds.includes(projectId)) return { changed: false, config };

    const nextSrcIds = srcIds.filter((id) => id !== projectId);
    const dstIds = getValidGroupProjectIds(config.groups[dstIdx].projectIds, validProjectIds);
    const rawTargetIdx = clamp(Math.trunc(target.index), 0, dstIds.length);
    const existingDstIdx = dstIds.indexOf(projectId);

    let nextDstIds: string[];
    let notice: ReorderNotice | undefined;

    if (existingDstIdx >= 0) {
      nextDstIds = [...dstIds];
      nextDstIds.splice(existingDstIdx, 1);
      const insertIdx = existingDstIdx < rawTargetIdx ? rawTargetIdx - 1 : rawTargetIdx;
      nextDstIds.splice(clamp(insertIdx, 0, nextDstIds.length), 0, projectId);
      notice = {
        kind: "info",
        title: `已从「${config.groups[srcIdx].name}」移出`,
        message: `项目原本已在「${config.groups[dstIdx].name}」中，已同步调整位置`,
      };
    } else {
      nextDstIds = [...dstIds];
      nextDstIds.splice(rawTargetIdx, 0, projectId);
    }

    const nextGroups = cloneGroups(config.groups);
    nextGroups[srcIdx].projectIds = nextSrcIds;
    nextGroups[dstIdx].projectIds = nextDstIds;

    return {
      changed: true,
      config: {
        ...config,
        groups: nextGroups,
        projects: [...config.projects],
      },
      notice,
    };
  }

  // Case 3: Ungrouped -> Group
  if (source.kind === "ungrouped" && target.container.kind === "group") {
    const ungroupedIds = getUngroupedProjectIds(config);
    if (!ungroupedIds.includes(projectId)) {
      return { changed: false, config };
    }

    const dstGroupId = target.container.groupId;
    const dstIdx = config.groups.findIndex((g) => g.id === dstGroupId);
    if (dstIdx < 0) return { changed: false, config };

    const dstIds = getValidGroupProjectIds(config.groups[dstIdx].projectIds, validProjectIds).filter(
      (id) => id !== projectId
    );
    const insertIdx = clamp(Math.trunc(target.index), 0, dstIds.length);
    dstIds.splice(insertIdx, 0, projectId);

    const nextGroups = cloneGroups(config.groups);
    nextGroups[dstIdx].projectIds = dstIds;

    return {
      changed: true,
      config: {
        ...config,
        groups: nextGroups,
        projects: [...config.projects],
      },
    };
  }

  // Case 4: Group -> Ungrouped
  if (source.kind === "group" && target.container.kind === "ungrouped") {
    const srcIdx = config.groups.findIndex((g) => g.id === source.groupId);
    if (srcIdx < 0) return { changed: false, config };

    const srcIds = getValidGroupProjectIds(config.groups[srcIdx].projectIds, validProjectIds);
    if (!srcIds.includes(projectId)) return { changed: false, config };

    const nextGroups = cloneGroups(config.groups);
    nextGroups[srcIdx].projectIds = srcIds.filter((id) => id !== projectId);

    const remainingGroups = nextGroups.filter(
      (g, i) =>
        i !== srcIdx &&
        getValidGroupProjectIds(g.projectIds, validProjectIds).includes(projectId)
    );

    if (remainingGroups.length > 0) {
      return {
        changed: true,
        config: {
          ...config,
          groups: nextGroups,
          projects: [...config.projects],
        },
        notice: {
          kind: "info",
          title: `已从「${config.groups[srcIdx].name}」移出`,
          message: `该项目仍归属于 ${remainingGroups.map((g) => `「${g.name}」`).join("、")}`,
        },
      };
    }

    const existingUngrouped = getUngroupedProjectIds(config).filter((id) => id !== projectId);
    const insertIdx = clamp(Math.trunc(target.index), 0, existingUngrouped.length);
    const desiredUngrouped = [...existingUngrouped];
    desiredUngrouped.splice(insertIdx, 0, projectId);

    const nextProjects = reorderSubsetInProjects(config.projects, desiredUngrouped);
    return {
      changed: true,
      config: {
        ...config,
        groups: nextGroups,
        projects: nextProjects,
      },
    };
  }

  // Case 5: Ungrouped -> Ungrouped reorder
  const ungroupedIds = getUngroupedProjectIds(config);
  const fromIdx = ungroupedIds.indexOf(projectId);
  if (fromIdx < 0) return { changed: false, config };

  const rawTargetIdx = clamp(Math.trunc(target.index), 0, ungroupedIds.length);
  if (rawTargetIdx === fromIdx || rawTargetIdx === fromIdx + 1) {
    return { changed: false, config };
  }

  const desiredUngrouped = [...ungroupedIds];
  desiredUngrouped.splice(fromIdx, 1);
  const insertIdx = fromIdx < rawTargetIdx ? rawTargetIdx - 1 : rawTargetIdx;
  desiredUngrouped.splice(insertIdx, 0, projectId);

  if (arraysEqual(ungroupedIds, desiredUngrouped)) {
    return { changed: false, config };
  }

  const nextProjects = reorderSubsetInProjects(config.projects, desiredUngrouped);
  return {
    changed: true,
    config: {
      ...config,
      groups: cloneGroups(config.groups),
      projects: nextProjects,
    },
  };
}

/**
 * Pure immutable calculation for dragging a project group header to reorder `config.groups`.
 */
export function applyGroupReorder(
  config: WorkspaceConfig,
  groupId: string,
  targetIndex: number
): ReorderOutcome {
  const fromIdx = config.groups.findIndex((g) => g.id === groupId);
  if (fromIdx < 0) return { changed: false, config };

  const rawTargetIdx = clamp(Math.trunc(targetIndex), 0, config.groups.length);
  if (rawTargetIdx === fromIdx || rawTargetIdx === fromIdx + 1) {
    return { changed: false, config };
  }

  const nextGroups = cloneGroups(config.groups);
  const [moved] = nextGroups.splice(fromIdx, 1);
  const insertIdx = fromIdx < rawTargetIdx ? rawTargetIdx - 1 : rawTargetIdx;
  nextGroups.splice(insertIdx, 0, moved);

  return {
    changed: true,
    config: {
      ...config,
      groups: nextGroups,
      projects: [...config.projects],
    },
  };
}
