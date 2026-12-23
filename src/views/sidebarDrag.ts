import { store } from "../store";
import { createEl, showToast } from "../utils/dom";
import {
  applyGroupReorder,
  applyProjectMove,
  type ProjectContainer,
  type ProjectDropTarget,
} from "../utils/sidebarReorder";

const DRAG_THRESHOLD_PX = 5;
const AUTO_SCROLL_EDGE_PX = 42;
const AUTO_SCROLL_MIN_STEP = 2;
const AUTO_SCROLL_MAX_STEP = 11;
const HOVER_EXPAND_DELAY_MS = 450;
const SIDEBAR_HIT_PAD_LEFT = 36;
const SIDEBAR_HIT_PAD_RIGHT = 48;
const SIDEBAR_HIT_PAD_TOP = 28;
const SIDEBAR_HIT_PAD_BOTTOM = 40;

type PendingDrag =
  | {
      kind: "project";
      pointerId: number;
      projectId: string;
      source: ProjectContainer;
      sourceIndex: number;
      cardEl: HTMLElement;
      startX: number;
      startY: number;
      offsetX: number;
      offsetY: number;
      width: number;
    }
  | {
      kind: "group";
      pointerId: number;
      groupId: string;
      sourceIndex: number;
      blockEl: HTMLElement;
      startX: number;
      startY: number;
      offsetX: number;
      offsetY: number;
      width: number;
    };

type ResolvedDropTarget =
  | { kind: "project"; target: ProjectDropTarget }
  | { kind: "group"; index: number };

export class SidebarDragController {
  private listEl: HTMLElement;
  private pending: PendingDrag | null = null;
  private active: PendingDrag | null = null;
  private currentTarget: ResolvedDropTarget | null = null;

  private ghostEl: HTMLElement | null = null;
  private indicatorEl: HTMLElement | null = null;
  private ungroupDropzoneEl: HTMLElement | null = null;
  private highlightedEls = new Set<HTMLElement>();

  private lastClientX = 0;
  private lastClientY = 0;
  private autoScrollRafId: number | null = null;
  private hoverExpandTimerId: number | null = null;
  private hoverExpandGroupId: string | null = null;
  private clickSuppressTimerId: number | null = null;
  private clickSuppressHandler: ((ev: MouseEvent) => void) | null = null;
  private suppressedCancelPointerId: number | null = null;

  constructor(listEl: HTMLElement) {
    this.listEl = listEl;
    this.listEl.addEventListener("pointerdown", this.onPointerDown);
  }

  isActive(): boolean {
    return this.active !== null;
  }

  cancel(): void {
    if (this.active) {
      this.teardown(false);
    } else if (this.pending) {
      this.clearPending();
    }
  }

  private onPointerDown = (ev: PointerEvent): void => {
    if (ev.button !== 0 || !ev.isPrimary) return;
    if (this.active || this.pending) return;
    if (store.sidebarQuery.length > 0) return;

    const target = ev.target as HTMLElement | null;
    if (!target) return;

    // Never hijack clicks on quick-toggle or group batch action buttons
    if (
      target.closest(
        'button[data-action="quick-toggle-project"], .group-actions, .group-actions button'
      )
    ) {
      return;
    }

    // 1. Check project card drag
    const cardEl = target.closest<HTMLElement>('.project-card[data-draggable="true"]');
    if (cardEl && this.listEl.contains(cardEl)) {
      const projectId = cardEl.dataset.projectId;
      const sourceKind = cardEl.dataset.sourceKind;
      const sourceGroupId = cardEl.dataset.sourceGroupId;
      if (!projectId) return;

      const source: ProjectContainer =
        sourceKind === "group" && sourceGroupId
          ? { kind: "group", groupId: sourceGroupId }
          : { kind: "ungrouped" };

      const itemsEl = cardEl.closest<HTMLElement>(".group-items");
      const siblingCards = itemsEl
        ? Array.from(itemsEl.querySelectorAll<HTMLElement>(":scope > .project-card"))
        : [];
      const sourceIndex = siblingCards.indexOf(cardEl);
      if (sourceIndex < 0) return;

      const rect = cardEl.getBoundingClientRect();
      this.pending = {
        kind: "project",
        pointerId: ev.pointerId,
        projectId,
        source,
        sourceIndex,
        cardEl,
        startX: ev.clientX,
        startY: ev.clientY,
        offsetX: ev.clientX - rect.left,
        offsetY: ev.clientY - rect.top,
        width: rect.width,
      };
      this.lastClientX = ev.clientX;
      this.lastClientY = ev.clientY;
      this.bindPointerTracking();
      return;
    }

    // 2. Check project group header drag (only when 2+ groups exist)
    const headerEl = target.closest<HTMLElement>('.group-header[data-draggable-group="true"]');
    if (headerEl && this.listEl.contains(headerEl) && store.config.groups.length > 1) {
      const groupId = headerEl.dataset.groupId;
      const blockEl = headerEl.closest<HTMLElement>('.group-block[data-container-kind="group"]');
      if (!groupId || !blockEl) return;

      const groupBlocks = Array.from(
        this.listEl.querySelectorAll<HTMLElement>(':scope > .group-block[data-container-kind="group"]')
      );
      const sourceIndex = groupBlocks.indexOf(blockEl);
      if (sourceIndex < 0) return;

      const rect = headerEl.getBoundingClientRect();
      this.pending = {
        kind: "group",
        pointerId: ev.pointerId,
        groupId,
        sourceIndex,
        blockEl,
        startX: ev.clientX,
        startY: ev.clientY,
        offsetX: ev.clientX - rect.left,
        offsetY: Math.min(Math.max(0, ev.clientY - rect.top), 20),
        width: rect.width,
      };
      this.lastClientX = ev.clientX;
      this.lastClientY = ev.clientY;
      this.bindPointerTracking();
    }
  };

  private bindPointerTracking(): void {
    window.addEventListener("pointermove", this.onPointerMove);
    window.addEventListener("pointerup", this.onPointerUp);
    window.addEventListener("pointercancel", this.onPointerCancel);
    window.addEventListener("blur", this.onWindowBlur);
  }

  private unbindPointerTracking(): void {
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerup", this.onPointerUp);
    window.removeEventListener("pointercancel", this.onPointerCancel);
    window.removeEventListener("blur", this.onWindowBlur);
    window.removeEventListener("keydown", this.onKeyDown, { capture: true });
    window.removeEventListener("contextmenu", this.onContextMenu, { capture: true });
  }

  private clearPending(): void {
    this.pending = null;
    this.unbindPointerTracking();
  }

  private onPointerMove = (ev: PointerEvent): void => {
    const tracked = this.active ?? this.pending;
    if (!tracked || ev.pointerId !== tracked.pointerId) return;

    this.lastClientX = ev.clientX;
    this.lastClientY = ev.clientY;

    if (!this.active && this.pending) {
      const dist = Math.hypot(ev.clientX - this.pending.startX, ev.clientY - this.pending.startY);
      if (dist < DRAG_THRESHOLD_PX) return;
      this.activateDrag(this.pending);
    }

    if (!this.active) return;

    ev.preventDefault();
    this.positionGhost(ev.clientX, ev.clientY);
    this.updateDropTarget(ev.clientX, ev.clientY);
    this.syncAutoScroll();
  };

  private onPointerUp = (ev: PointerEvent): void => {
    const tracked = this.active ?? this.pending;
    if (!tracked || ev.pointerId !== tracked.pointerId) return;

    if (!this.active) {
      this.clearPending();
      return;
    }

    const finished = this.active;
    const dropTarget = this.currentTarget;
    this.teardown(true);

    if (dropTarget) {
      this.commitDrop(finished, dropTarget);
    }
  };

  private onPointerCancel = (ev: PointerEvent): void => {
    const tracked = this.active ?? this.pending;
    if (!tracked || ev.pointerId !== tracked.pointerId) return;
    if (this.active) {
      this.teardown(true);
    } else {
      this.clearPending();
    }
  };

  private onWindowBlur = (): void => {
    if (this.active) {
      this.teardown(false);
    } else if (this.pending) {
      this.clearPending();
    }
  };

  private onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape" && this.active) {
      ev.preventDefault();
      ev.stopPropagation();
      const pid = this.active.pointerId;
      this.teardown(false);
      this.suppressedCancelPointerId = pid;
      const onReleaseAfterCancel = (upEv: PointerEvent) => {
        if (upEv.pointerId !== pid) return;
        window.removeEventListener("pointerup", onReleaseAfterCancel, { capture: true });
        window.removeEventListener("pointercancel", onReleaseAfterCancel, { capture: true });
        if (this.suppressedCancelPointerId === pid) {
          this.suppressedCancelPointerId = null;
          this.armClickSuppression();
        }
      };
      window.addEventListener("pointerup", onReleaseAfterCancel, { capture: true });
      window.addEventListener("pointercancel", onReleaseAfterCancel, { capture: true });
    }
  };

  private onContextMenu = (ev: MouseEvent): void => {
    if (this.active) {
      ev.preventDefault();
      ev.stopPropagation();
      this.teardown(true);
    }
  };

  private activateDrag(drag: PendingDrag): void {
    this.pending = null;
    this.active = drag;
    this.currentTarget = null;

    window.getSelection()?.removeAllRanges();
    window.addEventListener("keydown", this.onKeyDown, { capture: true });
    window.addEventListener("contextmenu", this.onContextMenu, { capture: true });

    try {
      this.listEl.setPointerCapture(drag.pointerId);
    } catch {
      // Ignore if capture is unsupported or pointer already released
    }

    document.body.classList.add("is-sidebar-dragging");
    this.listEl.classList.add(
      "is-dragging",
      drag.kind === "project" ? "is-dragging-project" : "is-dragging-group"
    );

    if (drag.kind === "project") {
      drag.cardEl.classList.add("is-drag-source");
      this.ghostEl = this.buildProjectGhost(drag.cardEl, drag.width);
      this.maybeMountUngroupDropzone(drag.source);
    } else {
      drag.blockEl.classList.add("is-drag-source");
      this.ghostEl = this.buildGroupGhost(drag.groupId, drag.width);
    }

    document.body.appendChild(this.ghostEl);
    this.positionGhost(this.lastClientX, this.lastClientY);

    this.indicatorEl = createEl("div", {
      className: "sidebar-drop-indicator is-hidden",
      attrs: { "aria-hidden": "true" },
    });
    this.listEl.appendChild(this.indicatorEl);

    this.updateDropTarget(this.lastClientX, this.lastClientY);
    this.syncAutoScroll();
  }

  private buildProjectGhost(cardEl: HTMLElement, width: number): HTMLElement {
    const clone = cardEl.cloneNode(true) as HTMLElement;
    clone.classList.remove("is-drag-source");
    clone.classList.add("sidebar-drag-ghost", "is-project");
    clone.removeAttribute("data-draggable");
    clone.removeAttribute("data-project-id");
    clone.removeAttribute("data-source-kind");
    clone.removeAttribute("data-source-group-id");
    clone.querySelectorAll(".card-quick-btn").forEach((el) => el.remove());
    clone.style.width = `${Math.round(width)}px`;
    return clone;
  }

  private buildGroupGhost(groupId: string, width: number): HTMLElement {
    const grp = store.getGroup(groupId);
    const ghost = createEl("div", {
      className: "sidebar-drag-ghost is-group",
    });
    ghost.style.width = `${Math.round(width)}px`;

    const badge = createEl("span", {
      className: "sidebar-drag-ghost-grip",
      text: "⋮⋮",
      attrs: { "aria-hidden": "true" },
    });
    const name = createEl("span", {
      className: "group-name",
      text: grp?.name ?? "项目分组",
    });
    const count = createEl("span", {
      className: "group-count",
      text: `(${grp?.projectIds.length ?? 0})`,
    });
    ghost.append(badge, name, count);
    return ghost;
  }

  private maybeMountUngroupDropzone(source: ProjectContainer): void {
    if (source.kind !== "group") return;
    const hasUngroupedBlock = Boolean(
      this.listEl.querySelector(':scope > .group-block[data-container-kind="ungrouped"]')
    );
    if (hasUngroupedBlock) return;

    const dz = createEl("div", {
      className: "sidebar-ungroup-dropzone",
      attrs: { "data-container-kind": "ungrouped" },
    });
    dz.appendChild(createEl("span", { text: "拖放到此处移出分组" }));
    this.listEl.appendChild(dz);
    this.ungroupDropzoneEl = dz;
  }

  private positionGhost(clientX: number, clientY: number): void {
    if (!this.ghostEl || !this.active) return;
    const x = Math.round(clientX - this.active.offsetX);
    const y = Math.round(clientY - this.active.offsetY);
    this.ghostEl.style.transform = `translate3d(${x}px, ${y}px, 0)`;
  }

  private clearDropVisuals(): void {
    this.indicatorEl?.classList.add("is-hidden");
    for (const el of this.highlightedEls) {
      el.classList.remove("is-drop-target", "is-drop-active");
    }
    this.highlightedEls.clear();
  }

  private markHighlighted(el: HTMLElement | null, cls: "is-drop-target" | "is-drop-active"): void {
    if (!el) return;
    el.classList.add(cls);
    this.highlightedEls.add(el);
  }

  private positionIndicator(lineClientY: number, leftOffset: number, width: number): void {
    if (!this.indicatorEl) return;
    const listRect = this.listEl.getBoundingClientRect();
    const topPx = lineClientY - listRect.top - this.listEl.clientTop + this.listEl.scrollTop;
    this.indicatorEl.style.top = `${Math.round(topPx)}px`;
    this.indicatorEl.style.left = `${Math.round(leftOffset)}px`;
    this.indicatorEl.style.width = `${Math.max(32, Math.round(width))}px`;
    this.indicatorEl.classList.remove("is-hidden");
  }

  private clearHoverExpandTimer(): void {
    if (this.hoverExpandTimerId !== null) {
      window.clearTimeout(this.hoverExpandTimerId);
      this.hoverExpandTimerId = null;
    }
    this.hoverExpandGroupId = null;
  }

  private scheduleHoverExpand(groupId: string, blockEl: HTMLElement): void {
    if (this.hoverExpandGroupId === groupId) return;
    this.clearHoverExpandTimer();
    this.hoverExpandGroupId = groupId;
    this.hoverExpandTimerId = window.setTimeout(() => {
      this.hoverExpandTimerId = null;
      this.hoverExpandGroupId = null;
      if (!this.active || this.active.kind !== "project") return;
      if (!blockEl.isConnected || !blockEl.classList.contains("is-collapsed")) return;

      store.setGroupCollapsed(groupId, false);
      blockEl.classList.remove("is-collapsed");
      const toggleBtn = blockEl.querySelector<HTMLButtonElement>('button[data-action="toggle-group"]');
      if (toggleBtn) {
        toggleBtn.setAttribute("aria-expanded", "true");
        const grp = store.getGroup(groupId);
        if (grp) toggleBtn.title = `收起分组「${grp.name}」`;
      }
      this.updateDropTarget(this.lastClientX, this.lastClientY);
    }, HOVER_EXPAND_DELAY_MS);
  }

  private updateDropTarget(clientX: number, clientY: number): void {
    const drag = this.active;
    if (!drag) return;

    this.clearDropVisuals();

    const listRect = this.listEl.getBoundingClientRect();
    const inBounds =
      clientX >= listRect.left - SIDEBAR_HIT_PAD_LEFT &&
      clientX <= listRect.right + SIDEBAR_HIT_PAD_RIGHT &&
      clientY >= listRect.top - SIDEBAR_HIT_PAD_TOP &&
      clientY <= listRect.bottom + SIDEBAR_HIT_PAD_BOTTOM;

    if (!inBounds) {
      this.clearHoverExpandTimer();
      this.currentTarget = null;
      return;
    }

    if (drag.kind === "project") {
      this.updateProjectDropTarget(drag, listRect, clientY);
    } else {
      this.updateGroupDropTarget(drag, listRect, clientY);
    }
  }

  private updateProjectDropTarget(
    drag: Extract<PendingDrag, { kind: "project" }>,
    listRect: DOMRect,
    clientY: number
  ): void {
    const containers = Array.from(
      this.listEl.querySelectorAll<HTMLElement>(
        ':scope > .group-block[data-container-kind], :scope > .sidebar-ungroup-dropzone[data-container-kind="ungrouped"]'
      )
    );
    if (containers.length === 0) {
      this.clearHoverExpandTimer();
      this.currentTarget = null;
      return;
    }

    // Match containing block or nearest block across vertical inter-group gaps (zero dead zone)
    let matched: HTMLElement | null = null;
    let bestDist = Infinity;
    for (const el of containers) {
      const r = el.getBoundingClientRect();
      if (clientY >= r.top && clientY <= r.bottom) {
        matched = el;
        break;
      }
      const dist = clientY < r.top ? r.top - clientY : clientY - r.bottom;
      if (dist < bestDist) {
        bestDist = dist;
        matched = el;
      }
    }

    if (!matched) {
      this.clearHoverExpandTimer();
      this.currentTarget = null;
      return;
    }

    // Case A: Transient ungroup dropzone
    if (matched.classList.contains("sidebar-ungroup-dropzone")) {
      this.clearHoverExpandTimer();
      this.markHighlighted(matched, "is-drop-active");
      this.currentTarget = {
        kind: "project",
        target: { container: { kind: "ungrouped" }, index: 0 },
      };
      return;
    }

    const kind = matched.dataset.containerKind;
    const groupId = matched.dataset.groupId;
    const container: ProjectContainer =
      kind === "group" && groupId
        ? { kind: "group", groupId }
        : { kind: "ungrouped" };

    const isCrossContainer =
      drag.source.kind !== container.kind ||
      (drag.source.kind === "group" &&
        container.kind === "group" &&
        drag.source.groupId !== container.groupId);

    // Case B: Collapsed group (direct drop appends to end; hover 450ms expands in-place)
    if (container.kind === "group" && matched.classList.contains("is-collapsed")) {
      if (!isCrossContainer) {
        this.clearHoverExpandTimer();
        this.currentTarget = null;
        return;
      }
      this.scheduleHoverExpand(container.groupId, matched);
      this.markHighlighted(matched, "is-drop-target");
      this.markHighlighted(matched.querySelector<HTMLElement>(":scope > .group-header"), "is-drop-target");
      const memberCount = store.getGroup(container.groupId)?.projectIds.length ?? 0;
      this.currentTarget = {
        kind: "project",
        target: { container, index: memberCount },
      };
      return;
    }

    this.clearHoverExpandTimer();

    if (isCrossContainer) {
      this.markHighlighted(matched, "is-drop-target");
    }

    const itemsEl = matched.querySelector<HTMLElement>(":scope > .group-items");
    const itemsRect = (itemsEl ?? matched).getBoundingClientRect();
    const cards = itemsEl
      ? Array.from(itemsEl.querySelectorAll<HTMLElement>(":scope > .project-card"))
      : [];

    // Case C: Empty group
    if (cards.length === 0) {
      const left = itemsRect.left - listRect.left + 8;
      const width = itemsRect.width - 16;
      this.positionIndicator(itemsRect.top + 2, left, width);
      this.currentTarget = {
        kind: "project",
        target: { container, index: 0 },
      };
      return;
    }

    // Case D: Non-empty group or ungrouped list
    let insertIndex = cards.length;
    let lineClientY = cards[cards.length - 1].getBoundingClientRect().bottom + 1;

    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect();
      const midY = r.top + r.height / 2;
      if (clientY < midY) {
        insertIndex = i;
        if (i === 0) {
          lineClientY = r.top - 1;
        } else {
          const prevRect = cards[i - 1].getBoundingClientRect();
          lineClientY = (prevRect.bottom + r.top) / 2;
        }
        break;
      }
    }

    const isSameContainerNoOp =
      !isCrossContainer &&
      (insertIndex === drag.sourceIndex || insertIndex === drag.sourceIndex + 1);

    if (isSameContainerNoOp) {
      this.currentTarget = null;
      return;
    }

    const left = itemsRect.left - listRect.left + 8;
    const width = itemsRect.width - 16;
    this.positionIndicator(lineClientY, left, width);
    this.currentTarget = {
      kind: "project",
      target: { container, index: insertIndex },
    };
  }

  private updateGroupDropTarget(
    drag: Extract<PendingDrag, { kind: "group" }>,
    listRect: DOMRect,
    clientY: number
  ): void {
    this.clearHoverExpandTimer();
    const blocks = Array.from(
      this.listEl.querySelectorAll<HTMLElement>(':scope > .group-block[data-container-kind="group"]')
    );
    if (blocks.length <= 1) {
      this.currentTarget = null;
      return;
    }

    let insertIndex = blocks.length;
    let lineClientY = blocks[blocks.length - 1].getBoundingClientRect().bottom + 6;

    for (let i = 0; i < blocks.length; i++) {
      const r = blocks[i].getBoundingClientRect();
      const midY = r.top + r.height / 2;
      if (clientY < midY) {
        insertIndex = i;
        if (i === 0) {
          lineClientY = r.top - 4;
        } else {
          const prevRect = blocks[i - 1].getBoundingClientRect();
          lineClientY = (prevRect.bottom + r.top) / 2;
        }
        break;
      }
    }

    if (insertIndex === drag.sourceIndex || insertIndex === drag.sourceIndex + 1) {
      this.currentTarget = null;
      return;
    }

    const refRect = blocks[0].getBoundingClientRect();
    const left = refRect.left - listRect.left + 4;
    const width = refRect.width - 8;
    this.positionIndicator(lineClientY, left, width);
    this.currentTarget = {
      kind: "group",
      index: insertIndex,
    };
  }

  private computeAutoScrollVelocity(): number {
    if (!this.active) return 0;
    const rect = this.listEl.getBoundingClientRect();
    if (
      this.lastClientX < rect.left - SIDEBAR_HIT_PAD_LEFT ||
      this.lastClientX > rect.right + SIDEBAR_HIT_PAD_RIGHT
    ) {
      return 0;
    }

    const maxScroll = this.listEl.scrollHeight - this.listEl.clientHeight;
    if (maxScroll <= 0) return 0;

    const topDist = this.lastClientY - rect.top;
    if (topDist < AUTO_SCROLL_EDGE_PX && topDist > -SIDEBAR_HIT_PAD_TOP && this.listEl.scrollTop > 0) {
      const ratio = Math.min(1, Math.max(0, (AUTO_SCROLL_EDGE_PX - topDist) / AUTO_SCROLL_EDGE_PX));
      return -(AUTO_SCROLL_MIN_STEP + ratio * (AUTO_SCROLL_MAX_STEP - AUTO_SCROLL_MIN_STEP));
    }

    const bottomDist = rect.bottom - this.lastClientY;
    if (
      bottomDist < AUTO_SCROLL_EDGE_PX &&
      bottomDist > -SIDEBAR_HIT_PAD_BOTTOM &&
      this.listEl.scrollTop < maxScroll
    ) {
      const ratio = Math.min(
        1,
        Math.max(0, (AUTO_SCROLL_EDGE_PX - bottomDist) / AUTO_SCROLL_EDGE_PX)
      );
      return AUTO_SCROLL_MIN_STEP + ratio * (AUTO_SCROLL_MAX_STEP - AUTO_SCROLL_MIN_STEP);
    }

    return 0;
  }

  private syncAutoScroll(): void {
    const velocity = this.computeAutoScrollVelocity();
    if (velocity === 0) {
      this.stopAutoScroll();
      return;
    }
    if (this.autoScrollRafId !== null) return;

    const tick = () => {
      this.autoScrollRafId = null;
      if (!this.active) return;
      const v = this.computeAutoScrollVelocity();
      if (v === 0) return;

      const prev = this.listEl.scrollTop;
      this.listEl.scrollTop = prev + v;
      if (this.listEl.scrollTop !== prev) {
        this.updateDropTarget(this.lastClientX, this.lastClientY);
      }
      this.autoScrollRafId = window.requestAnimationFrame(tick);
    };
    this.autoScrollRafId = window.requestAnimationFrame(tick);
  }

  private stopAutoScroll(): void {
    if (this.autoScrollRafId !== null) {
      window.cancelAnimationFrame(this.autoScrollRafId);
      this.autoScrollRafId = null;
    }
  }

  private armClickSuppression(): void {
    this.clearClickSuppression();
    const handler = (ev: MouseEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      this.clearClickSuppression();
    };
    this.clickSuppressHandler = handler;
    window.addEventListener("click", handler, { capture: true });
    this.clickSuppressTimerId = window.setTimeout(() => {
      this.clearClickSuppression();
    }, 100);
  }

  private clearClickSuppression(): void {
    if (this.clickSuppressHandler) {
      window.removeEventListener("click", this.clickSuppressHandler, { capture: true });
      this.clickSuppressHandler = null;
    }
    if (this.clickSuppressTimerId !== null) {
      window.clearTimeout(this.clickSuppressTimerId);
      this.clickSuppressTimerId = null;
    }
  }

  private teardown(suppressTrailingClick: boolean): void {
    const drag = this.active;
    this.active = null;
    this.pending = null;
    this.currentTarget = null;

    this.unbindPointerTracking();
    this.stopAutoScroll();
    this.clearHoverExpandTimer();
    this.clearDropVisuals();

    if (drag) {
      try {
        if (this.listEl.hasPointerCapture(drag.pointerId)) {
          this.listEl.releasePointerCapture(drag.pointerId);
        }
      } catch {
        // Ignore if pointer capture already released
      }
      if (drag.kind === "project") {
        drag.cardEl.classList.remove("is-drag-source");
      } else {
        drag.blockEl.classList.remove("is-drag-source");
      }
    }

    this.ghostEl?.remove();
    this.ghostEl = null;

    this.indicatorEl?.remove();
    this.indicatorEl = null;

    this.ungroupDropzoneEl?.remove();
    this.ungroupDropzoneEl = null;

    document.body.classList.remove("is-sidebar-dragging");
    this.listEl.classList.remove("is-dragging", "is-dragging-project", "is-dragging-group");

    if (suppressTrailingClick) {
      this.armClickSuppression();
    }
  }

  private commitDrop(drag: PendingDrag, drop: ResolvedDropTarget): void {
    const outcome =
      drag.kind === "project" && drop.kind === "project"
        ? applyProjectMove(store.config, drag.projectId, drag.source, drop.target)
        : drag.kind === "group" && drop.kind === "group"
        ? applyGroupReorder(store.config, drag.groupId, drop.index)
        : null;

    if (!outcome || !outcome.changed) return;

    if (outcome.notice) {
      showToast(outcome.notice, 2600);
    }

    void store.saveConfig(outcome.config, { optimistic: true }).catch((err) => {
      showToast({
        kind: "error",
        title: "保存排序失败",
        message: String(err),
      });
    });
  }
}
