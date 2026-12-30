export const HEADER_HYSTERESIS_PX = 16;
export const HEADER_MAX_TIER = 5;
export const HEADER_PROTECTED_BRANCH_PX = 76;

export interface HeaderCompactFlags {
  shiftCompact: boolean;
  nodeCompact: boolean;
  actionsOverflow: boolean;
  gitChipsCompact: boolean;
  shiftMinimal: boolean;
}

/**
 * Ordered monotonic compaction tiers (0 = full, 5 = most compact):
 * 0: Full badges & full toolbar actions
 * 1: Shorten port-shift prefix ("⚠ 端口偏移 5173 → 1420" -> "⚠ 5173 → 1420")
 * 2: Compact Node pill ("24.22.0 · .nvmrc" -> "v24")
 * 3: Fold IDE / Dir / Config into full-size "··· 更多" button
 * 4: Hide verbose git status chips inside branch pill (keeps branch name readable;
 *    exact count remains visible on the "Git 状态" subtab badge right below)
 * 5: Minimal port-shift badge ("⚠ 5173 → 1420" -> "⚠ :1420")
 */
export function flagsForHeaderTier(tier: number): HeaderCompactFlags {
  const clamped = Math.max(0, Math.min(HEADER_MAX_TIER, Math.trunc(tier)));
  return {
    shiftCompact: clamped >= 1,
    nodeCompact: clamped >= 2,
    actionsOverflow: clamped >= 3,
    gitChipsCompact: clamped >= 4,
    shiftMinimal: clamped >= 5,
  };
}

/**
 * Normalize measured per-tier required widths so thresholds are guaranteed
 * monotonically non-increasing: T[0] >= T[1] >= ... >= T[HEADER_MAX_TIER].
 */
export function normalizeTierThresholds(raw: readonly number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i <= HEADER_MAX_TIER; i += 1) {
    const val = Number.isFinite(raw[i]) ? Math.max(0, Math.ceil(raw[i])) : 0;
    out.push(i === 0 ? val : Math.min(out[i - 1], val));
  }
  return out;
}

/**
 * Compute the next compaction tier for `availableWidth` given monotonic
 * `thresholds` (where `thresholds[k]` is the minimum header width needed for
 * tier `k` to fit cleanly) and a `hysteresisPx` deadband to prevent flicker
 * when dragging window borders.
 */
export function resolveHeaderTier(
  availableWidth: number,
  currentTier: number,
  thresholds: readonly number[],
  hysteresisPx = HEADER_HYSTERESIS_PX
): number {
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    return Math.max(0, Math.min(HEADER_MAX_TIER, Math.trunc(currentTier)));
  }
  const safeThresholds = normalizeTierThresholds(thresholds);
  let next = Math.max(0, Math.min(HEADER_MAX_TIER, Math.trunc(currentTier)));

  while (next < HEADER_MAX_TIER && availableWidth < safeThresholds[next]) {
    next += 1;
  }

  while (next > 0 && availableWidth >= safeThresholds[next - 1] + hysteresisPx) {
    next -= 1;
  }

  return next;
}
