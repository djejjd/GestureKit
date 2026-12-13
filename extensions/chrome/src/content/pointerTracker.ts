import { beginContentLifecycle } from "./contentLifecycle";
import { resolveLinkAtPoint } from "./linkResolver";
import { createInteractionGuard, type GuardCommand } from "./interactionGuard";

export type PointerSnapshot = {
  x: number;
  y: number;
  timestamp: number;
};

const MAX_POINTER_AGE_MS = 1500;
const CONSUME_CLICK_WINDOW_MS = 2000;
// 页面链接 lease 覆盖合法长点按、双击仲裁和上下文刷新；原生输入屏蔽仍上限 800ms。
const LINK_CLICK_PROTECTION_WINDOW_MS = 1200;
const LEGACY_CLICK_PROTECTION_WINDOW_MS = 750;
const CLOSE_CLICK_ISOLATION_WINDOW_MS = 1200;
// 完整按下序列只在切回原标签的短窗口内仲裁，不能套用孤立 click 的长租期。
const RETURN_CLICK_WINDOW_MS = 120;
// 相对关闭前的固定位置计算，避免连续微移被累计放行。
const RETURN_CLICK_RADIUS_PX = 2;

type PointerTrackerState = {
  lastPointer: PointerSnapshot | null;
  pendingConsumedClick: { url: string; expiresAt: number } | null;
  lastLinkClick: { url: string; timestamp: number } | null;
  protectedLinkClick: { url: string; gestureSessionId: string | null; timestamp: number; timeout: ReturnType<typeof setTimeout> } | null;
  consumedProtectedClick: { url: string; gestureSessionId: string } | null;
  expiredProtectedClick: { url: string; timestamp: number } | null;
  closeClickIsolation: {
    startedAt: number;
    down: boolean;
    up: boolean;
    click: boolean;
    origin: PointerSnapshot | null;
    returnDeadline: number;
    originLink: HTMLAnchorElement | null;
    originHref: string | undefined;
    pressedLink: HTMLAnchorElement | null;
    gestureSessionId: string;
    timeout: ReturnType<typeof setTimeout>;
  } | null;
  linkClickProtectionEnabled: boolean;
  timedOutAndNavigated: boolean;
};

const state = sharedState();
const interactionGuard = createInteractionGuard();
const documentToken = crypto.randomUUID();
declare const __GESTUREKIT_BUILD_ID__: string | undefined;
const BUILD_ID = typeof __GESTUREKIT_BUILD_ID__ !== "undefined" ? __GESTUREKIT_BUILD_ID__ : "unbuilt";
function selectionEndpoints() {
  const field = document.activeElement;
  if ((field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement) &&
      field.selectionStart !== null && field.selectionEnd !== null) {
    const backwards = field.selectionDirection === "backward";
    return [field, backwards ? field.selectionEnd : field.selectionStart,
      field, backwards ? field.selectionStart : field.selectionEnd] as const;
  }
  const selection = window.getSelection();
  return [selection?.anchorNode, selection?.anchorOffset, selection?.focusNode, selection?.focusOffset] as const;
}

// 从第一次实际选区变化计时，避免把 IPC 等待时间算作持续拖选。
const SUSTAINED_SELECTION_MS = 120;
type Endpoints = ReturnType<typeof selectionEndpoints>;
let dragObservation: {
  id: string; initial: Endpoints; last: Endpoints; firstChange?: number;
  classified?: boolean; dragging: boolean; awaitingCommit: boolean; timeout: ReturnType<typeof setTimeout>;
} | null = null;

function clearDragObservation() {
  if (dragObservation) clearTimeout(dragObservation.timeout);
  dragObservation = null;
}

function sameSelection(left: Endpoints, right: Endpoints) {
  return left.every((value, index) => value === right[index]);
}

function recordSelectionChange() {
  const observation = dragObservation;
  if (!observation || observation.classified || observation.awaitingCommit) return;
  const next = selectionEndpoints();
  if (sameSelection(next, observation.last)) return;
  observation.last = next;
  if (next[0] === next[2] && next[1] === next[3] && observation.firstChange === undefined) return;
  const now = performance.now();
  observation.firstChange ??= now;
  observation.dragging ||= now - observation.firstChange >= SUSTAINED_SELECTION_MS;
}

// 在分类抵达时固定结论，后续查询延迟不会把快速划过变成拖选。
function classifySelection(id: string) {
  const observation = dragObservation;
  if (!observation || observation.id !== id || observation.classified) return;
  recordSelectionChange();
  observation.classified = true;
  if (observation.firstChange !== undefined && (observation.last[0] !== observation.last[2] || observation.last[1] !== observation.last[3]) &&
      !sameSelection(observation.initial, observation.last)) {
    observation.dragging ||= performance.now() - observation.firstChange >= SUSTAINED_SELECTION_MS;
  }
}

// 页面保护到期时只留下本会话的判断，供有界的动作查询使用。
let expiredSelectionID: string | null = null;
function expireDragObservation() {
  if (dragObservation) {
    classifySelection(dragObservation.id);
    if (dragObservation.dragging) expiredSelectionID = dragObservation.id;
  }
  clearDragObservation();
}

function restoreSwipeSelection(id: string) {
  const observation = dragObservation;
  if (!observation?.awaitingCommit || observation.id !== id) return;
  clearDragObservation();
  if (!sameSelection(selectionEndpoints(), observation.last) || sameSelection(observation.initial, observation.last)) return;
  const [anchor, start, focus, end] = observation.initial;
  const selection = window.getSelection();
  if (anchor === focus && (anchor instanceof HTMLInputElement || anchor instanceof HTMLTextAreaElement)) {
    if (document.activeElement === anchor && start !== undefined && end !== undefined && anchor.selectionStart !== null) {
      anchor.setSelectionRange(Math.min(start, end), Math.max(start, end), start > end ? "backward" : "forward");
    }
    return;
  }
  if (!anchor || !focus) selection?.removeAllRanges();
  else if (anchor.isConnected && focus.isConnected) {
    try { selection?.setBaseAndExtent(anchor, start!, focus, end!); }
    catch { /* 页面已更新文本，保留页面当前选区。 */ }
  }
}

const lifecycle = beginContentLifecycle(() => {
  clearDragObservation();
  expiredSelectionID = null;
  resetTransientClickState();
  state.lastPointer = null;
  state.timedOutAndNavigated = false;
});
lifecycle.on("selectionchange", recordSelectionChange, { capture: true });

for (const eventType of ["dragstart", "selectstart"] as const) {
  lifecycle.on(eventType, (event) => {
    const guard = interactionGuard.active(performance.now());
    if (!guard || !event.cancelable) return;
    // 三指拖选期间保留文本选择，只取消图片或链接的浏览器默认拖动。
    const objectDrag = eventType === "dragstart" && guard.features?.includes("observe_drag") &&
      event.composedPath().some(node => node instanceof Element && node.matches("img, a[href]"));
    if (!objectDrag && !guard.features?.includes("drag_selection")) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    traceGuard(guard.gestureSessionId, "dom_blocked", eventType);
  }, { capture: true });
}

type ResolveOptions = {
  consumeNextClick?: boolean;
};

function atOrigin(event: MouseEvent, origin: PointerSnapshot | null): boolean {
  return !!origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) <= RETURN_CLICK_RADIUS_PX;
}

lifecycle.on(
  "pointerdown",
  (event: PointerEvent) => {
    const isolation = state.closeClickIsolation;
    if (!isolation) return;
    isolation.down = true;
    const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
    if (!isolation.pressedLink && link && link === isolation.originLink && link.href === isolation.originHref &&
        atOrigin(event, isolation.origin) &&
        performance.now() < isolation.returnDeadline && isPlainPrimaryClick(event)) {
      isolation.pressedLink = link;
    } else {
      clearCloseClickIsolation("close_click_dismissed", "new_pointerdown");
    }
  },
  { capture: true, passive: true }
);

lifecycle.on(
  "pointermove",
  (event) => {
    const origin = state.closeClickIsolation?.origin;
    if (origin && !atOrigin(event, origin)) clearCloseClickIsolation("close_click_dismissed", "pointer_moved");
    state.lastPointer = {
      x: event.clientX,
      y: event.clientY,
      timestamp: Date.now()
    };
  },
  { passive: true }
);

lifecycle.on("pointercancel", () => {
  clearCloseClickIsolation("close_click_dismissed", "pointer_cancelled");
}, { capture: true, passive: true });
lifecycle.on("pointerup", (event: PointerEvent) => {
  const isolation = state.closeClickIsolation;
  if (!isolation) return;
  isolation.up = true;
  if (isolation.pressedLink && !atOrigin(event, isolation.origin)) {
    clearCloseClickIsolation("close_click_dismissed", "released_outside");
  }
}, { capture: true, passive: true });
lifecycle.on(
  "click",
  (event) => {
    if (state.closeClickIsolation) state.closeClickIsolation.click = true;
    const discarded = interactionGuard.discarded(performance.now());
    if (discarded && event.cancelable && event.button === 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
      traceGuard(discarded.gestureSessionId, "click_blocked", "classified_swipe_discard");
      return;
    }
    const isolation = state.closeClickIsolation;
    if (isolation) {
      const activeClick = isolation.pressedLink && (performance.now() >= isolation.returnDeadline ||
        isolation.pressedLink.href !== isolation.originHref || !atOrigin(event, isolation.origin) || !event.composedPath().includes(isolation.pressedLink));
      if (activeClick || event.detail <= 0 || !isPlainPrimaryClick(event)) {
        clearCloseClickIsolation("close_click_dismissed", "ineligible_click");
      } else {
        event.preventDefault();
        event.stopImmediatePropagation();
        clearCloseClickIsolation("close_click_blocked", isolation.pressedLink ? "stationary_return_click" : "delayed_system_click");
        return;
      }
    }
    const anchor = linkAnchorForEvent(event);
    const activeGuard = interactionGuard.active(performance.now());
    traceGuard(activeGuard?.gestureSessionId, "click_observed", anchor ? "anchor_resolved" : "anchor_missing");

    if (!state.pendingConsumedClick || Date.now() > state.pendingConsumedClick.expiresAt) {
      state.pendingConsumedClick = null;
    } else if (anchor?.href === state.pendingConsumedClick.url) {
      state.pendingConsumedClick = null;
      event.preventDefault();
      event.stopImmediatePropagation();
      traceGuard(activeGuard?.gestureSessionId, "click_blocked", "pending_consumed_click");
      return;
    }

    if (!anchor?.href) {
      return;
    }

    if (shouldProtectLinkClick(event, anchor) && (state.linkClickProtectionEnabled || activeGuard?.features?.some(feature => feature === "link_click" || feature === "drag_selection"))) {
      const remainingLeaseMs = activeGuard
        ? Math.max(0, activeGuard.armedAtMonotonicMs + activeGuard.leaseMs - performance.now())
        : LEGACY_CLICK_PROTECTION_WINDOW_MS;
      protectLinkClick(event, anchor.href, activeGuard?.gestureSessionId ?? null, remainingLeaseMs);
      traceGuard(activeGuard?.gestureSessionId, "click_blocked", "active_guard");
      return;
    }

    state.lastLinkClick = {
      url: anchor.href,
      timestamp: Date.now()
    };
  },
  { capture: true }
);

export function resolveLinkAtLastPointer(now: number = Date.now(), options: ResolveOptions = {}) {
  if (options.consumeNextClick) {
    const protectedResult = consumeProtectedLinkClick(now);
    if (protectedResult) {
      return protectedResult;
    }
    const expiredProtectedResult = consumeExpiredProtectedLinkClick(now);
    if (expiredProtectedResult) {
      return expiredProtectedResult;
    }
    // 保护窗口已超时并已导航，不返回链接避免重复打开新标签页
    if (state.timedOutAndNavigated) {
      return { status: "no_target" as const };
    }
  }

  if (!state.lastPointer) {
    return { status: "no_recent_pointer", detail: "暂无指针位置（页面加载后鼠标未移动）" };
  }
  if (now - state.lastPointer.timestamp > MAX_POINTER_AGE_MS) {
    const age = now - state.lastPointer.timestamp;
    return {
      status: "no_recent_pointer",
      detail: `指针已过期 ${age}ms（阈值 ${MAX_POINTER_AGE_MS}ms），最后位置 (${state.lastPointer.x.toFixed(0)},${state.lastPointer.y.toFixed(0)})`
    };
  }

  const result = resolveLinkAtPoint(state.lastPointer.x, state.lastPointer.y);
  if (options.consumeNextClick && result.status === "success") {
    const lastClickAge = state.lastLinkClick ? now - state.lastLinkClick.timestamp : -1;
    const urlMatch = state.lastLinkClick?.url === result.url;
    const clickAlreadyFired = urlMatch && lastClickAge >= 0 && lastClickAge <= CONSUME_CLICK_WINDOW_MS;
    state.pendingConsumedClick = {
      url: result.url,
      expiresAt: now + CONSUME_CLICK_WINDOW_MS
    };
    if (clickAlreadyFired) {
      const detail = [
        `点击已先触发：protection=${state.linkClickProtectionEnabled ? "ON" : "OFF"}`,
        `clickAge=${lastClickAge}ms`,
        `url=${result.url.slice(0, 60)}`
      ].join(" ");
      return { ...result, clickAlreadyFired: true, detail };
    }
  }
  return result;
}

function consumeProtectedLinkClick(now: number) {
  if (!state.protectedLinkClick || now - state.protectedLinkClick.timestamp > LINK_CLICK_PROTECTION_WINDOW_MS) {
    return null;
  }
  const url = state.protectedLinkClick.url;
  clearTimeout(state.protectedLinkClick.timeout);
  state.protectedLinkClick = null;
  return { status: "success" as const, url, clickProtected: true };
}

function consumeExpiredProtectedLinkClick(now: number) {
  if (!state.expiredProtectedClick || now - state.expiredProtectedClick.timestamp > CONSUME_CLICK_WINDOW_MS) {
    return null;
  }
  const url = state.expiredProtectedClick.url;
  state.expiredProtectedClick = null;
  return {
    status: "success" as const,
    url,
    clickAlreadyFired: true,
    reason: "protected_click_expired" as const,
    detail: "点击保护窗口已过期，未在窗口内消费"
  };
}

export function setLinkClickProtectionEnabled(enabled: boolean) {
  resetTransientClickState();
  state.linkClickProtectionEnabled = enabled;
}

function isPlainPrimaryClick(event: MouseEvent): boolean {
  return event.cancelable &&
    !event.defaultPrevented &&
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey;
}

function shouldProtectLinkClick(event: MouseEvent, anchor: HTMLAnchorElement): boolean {
  return isPlainPrimaryClick(event) && isHttpLink(anchor.href) &&
    !anchor.download &&
    (!anchor.target || anchor.target === "_self");
}

/**
 * 触控板产生的合成 click 有时以 document 或链接内的非 Element 节点为 target。
 * 守卫绑定的是用户最后指向的链接，因此在事件路径不含 anchor 时回退到该位置。
 */
function linkAnchorForEvent(event: MouseEvent): HTMLAnchorElement | null {
  for (const target of event.composedPath()) {
    if (target instanceof Element) {
      const anchor = target.closest("a[href]") as HTMLAnchorElement | null;
      if (anchor?.href) return anchor;
    }
  }
  if (!state.lastPointer || Date.now() - state.lastPointer.timestamp > MAX_POINTER_AGE_MS) return null;
  const pointed = document.elementFromPoint(state.lastPointer.x, state.lastPointer.y);
  return pointed?.closest("a[href]") as HTMLAnchorElement | null;
}

function isHttpLink(urlValue: string): boolean {
  try {
    const url = new URL(urlValue);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

// 练习页可以暂存点击用于识别，恢复导航始终停留在该页。
function restoreNavigation(url: string) {
  if (location.protocol === "chrome-extension:" && location.pathname === "/dist/practice.html") return;
  window.location.href = url;
}

export function endPracticeGesture() {
  clearDragObservation();
  expiredSelectionID = null;
  resetTransientClickState();
  interactionGuard.reset();
}

function protectLinkClick(event: MouseEvent, url: string, gestureSessionId: string | null, remainingLeaseMs: number) {
  if (state.protectedLinkClick) {
    clearTimeout(state.protectedLinkClick.timeout);
  }

  event.preventDefault();
  event.stopImmediatePropagation();
  state.protectedLinkClick = {
    url,
    gestureSessionId,
    timestamp: Date.now(),
    timeout: setTimeout(() => {
      if (!lifecycle.valid()) return;
      // 保护到期：若 GestureKit 已消费（consumeProtectedLinkClick 会
      // clearTimeout 此定时器），回调不会执行。未消费时直接导航，
      // 标记 timedOutAndNavigated，让晚到的手势跳过重复打开。
      state.protectedLinkClick = null;
      state.timedOutAndNavigated = true;
      traceGuard(gestureSessionId, "lease_expired", "original_navigation_restored");
      restoreNavigation(url);
    }, Math.min(LINK_CLICK_PROTECTION_WINDOW_MS, remainingLeaseMs))
  };
}

function resetTransientClickState() {
  if (state.protectedLinkClick) {
    clearTimeout(state.protectedLinkClick.timeout);
  }
  clearCloseClickIsolation("close_click_dismissed", "state_reset");
  state.pendingConsumedClick = null;
  state.lastLinkClick = null;
  state.protectedLinkClick = null;
  state.consumedProtectedClick = null;
  state.expiredProtectedClick = null;
}

function armCloseClickIsolation(gestureSessionId: string, leaseMs: number, returningToOpener: boolean): boolean {
  if (!gestureSessionId || !Number.isFinite(leaseMs) || leaseMs <= 0) {
    return false;
  }
  if (state.closeClickIsolation) {
    clearCloseClickIsolation("close_click_dismissed", "rearmed");
  }
  // 返回原标签时由关闭保护接管，避免打开时登记的旧点击再吞掉下一次主动操作。
  if (returningToOpener) state.pendingConsumedClick = null;
  // 切页前只取一次原链接，页面重排或链接变化后放行新的主动点击。
  const origin = returningToOpener ? state.lastPointer : null;
  const originLink = origin ? document.elementFromPoint?.(origin.x, origin.y)?.closest<HTMLAnchorElement>("a[href]") ?? null : null;
  const startedAt = performance.now();
  state.closeClickIsolation = {
    startedAt, down: false, up: false, click: false,
    origin, originLink, originHref: originLink?.href,
    returnDeadline: startedAt + Math.min(leaseMs, RETURN_CLICK_WINDOW_MS),
    pressedLink: null,
    gestureSessionId,
    timeout: setTimeout(() => {
      if (!lifecycle.valid()) return;
      if (state.closeClickIsolation?.gestureSessionId === gestureSessionId) {
        clearCloseClickIsolation("close_click_expired", "lease_expired");
      }
    }, Math.min(CLOSE_CLICK_ISOLATION_WINDOW_MS, leaseMs))
  };
  traceGuard(gestureSessionId, "close_click_armed", returningToOpener ? "opener" : "replacement_document");
  return true;
}

function clearCloseClickIsolation(stage: string, detail: string): boolean {
  const isolation = state.closeClickIsolation;
  if (!isolation) {
    return false;
  }
  clearTimeout(isolation.timeout);
  state.closeClickIsolation = null;
  // 只附加固定标志和耗时，复用已有终态消息，不逐次上报 DOM 事件。
  const elapsed = Math.round(performance.now() - isolation.startedAt);
  const flags = `down=${+isolation.down} up=${+isolation.up} click=${+isolation.click}`;
  traceGuard(isolation.gestureSessionId, stage, `${detail} ${flags} elapsed_ms=${elapsed}`);
  return true;
}

function disarmCloseClickIsolation(gestureSessionId: string): boolean {
  if (state.closeClickIsolation?.gestureSessionId !== gestureSessionId) {
    return false;
  }
  return clearCloseClickIsolation("close_click_disarmed", "explicit_disarm");
}

export function cancelProtectedClick() {
  if (state.protectedLinkClick) {
    clearTimeout(state.protectedLinkClick.timeout);
    state.protectedLinkClick = null;
  }
}

function releaseProtectedClick(gestureSessionId: string, restoreConsumed = true): { status: "guard_released" | "guard_unavailable" } {
  const protectedClick = state.protectedLinkClick;
  if (protectedClick?.gestureSessionId === gestureSessionId) {
    clearTimeout(protectedClick.timeout);
    state.protectedLinkClick = null;
    traceGuard(gestureSessionId, "released", "protected_click_restored");
    // 被暂存的原生导航在候选被拒绝或 Provider 放弃时必须恢复。
    restoreNavigation(protectedClick.url);
    return { status: "guard_released" };
  }
  const consumed = state.consumedProtectedClick;
  if (!restoreConsumed || consumed?.gestureSessionId !== gestureSessionId) return { status: "guard_unavailable" };
  state.consumedProtectedClick = null;
  traceGuard(gestureSessionId, "released", "consumed_click_restored");
  restoreNavigation(consumed.url);
  return { status: "guard_released" };
}

function discardProtectedClick(gestureSessionId: string): { status: "guard_discarded" | "guard_unavailable" } {
  const protectedClick = state.protectedLinkClick;
  if (protectedClick?.gestureSessionId === gestureSessionId) {
    clearTimeout(protectedClick.timeout);
    state.protectedLinkClick = null;
    traceGuard(gestureSessionId, "discarded", "superseded_by_double_tap");
    return { status: "guard_discarded" };
  }
  const consumed = state.consumedProtectedClick;
  if (consumed?.gestureSessionId !== gestureSessionId) return { status: "guard_unavailable" };
  state.consumedProtectedClick = null;
  traceGuard(gestureSessionId, "discarded", "superseded_by_double_tap");
  return { status: "guard_discarded" };
}

export function setPointerSnapshotForTesting(snapshot: PointerSnapshot | null) {
  state.lastPointer = snapshot;
}

function sharedState(): PointerTrackerState {
  const key = "__gestureKitPointerTrackerState";
  const target = window as unknown as Record<string, PointerTrackerState | undefined>;
  target[key] ??= {
    lastPointer: null,
    pendingConsumedClick: null,
    lastLinkClick: null,
    protectedLinkClick: null,
    consumedProtectedClick: null,
    expiredProtectedClick: null,
    closeClickIsolation: null,
    linkClickProtectionEnabled: false,
    timedOutAndNavigated: false
  };
  return target[key]!;
}

export function handlePageMessage(message: any, sendResponse: (response: any) => void) {
    if (message.type === "gesturekit.contentVersion") {
      sendResponse({ buildId: BUILD_ID, documentToken });
      return false;
    }
    if (message.documentToken && message.documentToken !== documentToken) {
      sendResponse({ status: "guard_unavailable" });
      return false;
    }
    if (message.type === "gesturekit.linkGuardArm") {
      const command: GuardCommand = {
        gestureSessionId: message.gestureSessionId,
        issuedAtMonotonicMs: performance.now(),
        leaseMs: Math.min((message.features ?? ["link_click"]).includes("link_click") ? 1200 : 800, Math.max(0, message.leaseMs)),
        features: message.features ?? ["link_click"]
      };
      if (state.closeClickIsolation && command.gestureSessionId !== state.closeClickIsolation.gestureSessionId) {
        clearCloseClickIsolation("close_click_dismissed", "new_gesture");
      }
      interactionGuard.arm(command, performance.now());
      expiredSelectionID = null;
      clearDragObservation();
      if (command.features?.includes("observe_drag")) {
        const initial = selectionEndpoints();
        dragObservation = { id: command.gestureSessionId, initial, last: initial, dragging: false, awaitingCommit: false,
          timeout: setTimeout(expireDragObservation, command.leaseMs) };
      }
      traceGuard(command.gestureSessionId, "armed", "content_script_ack");
      sendResponse({ status: "guard_armed", gestureSessionId: command.gestureSessionId, documentToken });
      return false;
    }
    if (message.type === "gesturekit.linkGuardRelease") {
      if (dragObservation?.id === message.gestureSessionId) clearDragObservation();
      const released = releaseProtectedClick(message.gestureSessionId, false);
      const guard = interactionGuard.release({ gestureSessionId: message.gestureSessionId, nowMonotonicMs: performance.now() });
      sendResponse(released.status === "guard_released" ? released : guard);
      return false;
    }
    if (message.type === "gesturekit.swipeCommitted") {
      restoreSwipeSelection(message.gestureSessionId);
      sendResponse({ status: "handled" });
      return false;
    }
    if (message.type === "gesturekit.dragEvidence") {
      if (expiredSelectionID !== null && expiredSelectionID === message.gestureSessionId) {
        sendResponse({ dragging: true });
        return false;
      }
      const matches = dragObservation?.id === message.gestureSessionId;
      if (matches) recordSelectionChange();
      sendResponse({ dragging: matches && dragObservation?.dragging === true,
        ...(matches && !dragObservation?.dragging && !sameSelection(dragObservation!.initial, dragObservation!.last) ? { awaitingCommit: true } : {}) });
      if (matches && dragObservation) {
        traceGuard(message.gestureSessionId, "drag_evidence", dragObservation.dragging ? "sustained_selection" : "swipe");
        if (dragObservation.dragging) expireDragObservation();
        else dragObservation.awaitingCommit = true;
      }
      return false;
    }
    if (message.type === "gesturekit.linkGuardDiscard") {
      classifySelection(message.gestureSessionId);
      const discarded = discardProtectedClick(message.gestureSessionId);
      const guard = interactionGuard.discard({ gestureSessionId: message.gestureSessionId, nowMonotonicMs: performance.now() });
      // 即使原始 click 尚未来得及写入本地暂存，匹配的 guard 也已被安全丢弃；
      // 对调用方保持一致的终态，且绝不能在这里恢复导航。
      sendResponse(
        discarded.status === "guard_discarded" || guard.status === "guard_released"
          ? { status: "guard_discarded" }
          : guard
      );
      return false;
    }
    if (message.type === "gesturekit.closeClickArm") {
      const requestedLeaseMs = typeof message.leaseMs === "number"
        ? Math.min(CLOSE_CLICK_ISOLATION_WINDOW_MS, Math.max(0, message.leaseMs))
        : CLOSE_CLICK_ISOLATION_WINDOW_MS;
      const armed = armCloseClickIsolation(
        typeof message.gestureSessionId === "string" ? message.gestureSessionId : "",
        requestedLeaseMs,
        message.returningToOpener === true
      );
      sendResponse({
        status: armed ? "close_click_armed" : "close_click_unavailable",
        ...(armed ? { gestureSessionId: message.gestureSessionId, documentToken } : {})
      });
      return false;
    }
    if (message.type === "gesturekit.closeClickDisarm") {
      const disarmed = disarmCloseClickIsolation(
        typeof message.gestureSessionId === "string" ? message.gestureSessionId : ""
      );
      sendResponse({ status: disarmed ? "close_click_disarmed" : "close_click_unavailable" });
      return false;
    }
    if (message.type === "gesturekit.guardArm") {
      const command = message as GuardCommand & { type: "gesturekit.guardArm" };
      interactionGuard.arm(command, performance.now());
      sendResponse({ status: "guard_armed", gestureSessionId: command.gestureSessionId, documentToken });
      return false;
    }
    if (message.type === "gesturekit.guardRelease") {
      const released = releaseProtectedClick(message.gestureSessionId);
      const guard = interactionGuard.release({ gestureSessionId: message.gestureSessionId, nowMonotonicMs: performance.now() });
      sendResponse(released.status === "guard_released" ? released : guard);
      return false;
    }
    if (message.type === "gesturekit.guardConsume") {
      const result = interactionGuard.consume({ gestureSessionId: message.gestureSessionId, nowMonotonicMs: performance.now() });
      if (result.status !== "guard_consumed") {
        traceGuard(message.gestureSessionId, "consume_rejected", result.status);
        sendResponse(result);
        return false;
      }
      const protectedClick = state.protectedLinkClick;
      if (protectedClick && protectedClick.gestureSessionId === message.gestureSessionId) {
        clearTimeout(protectedClick.timeout);
        state.protectedLinkClick = null;
        state.consumedProtectedClick = {
          url: protectedClick.url,
          gestureSessionId: message.gestureSessionId
        };
        traceGuard(message.gestureSessionId, "consumed", "protected_click");
      } else if (typeof message.url === "string") {
        // 动作可能先于浏览器默认 click 到达。预登记目标 URL，确保这个稍晚
        // 到达的原始 click 仍会被一次性吞掉。
        state.pendingConsumedClick = { url: message.url, expiresAt: Date.now() + CONSUME_CLICK_WINDOW_MS };
        traceGuard(message.gestureSessionId, "consumed", "pending_click");
      }
      traceGuard(message.gestureSessionId, "consume_acknowledged", result.status);
      sendResponse(result);
      return false;
    }
    if (message.type === "gesturekit.cancelTap") {
      cancelProtectedClick();
      return false;
    }
    if (message.type === "gesturekit.copyText") {
      const text = typeof message.text === "string" ? message.text : "";
      void (async () => {
        const ok = await writeTextToClipboard(text);
        sendResponse({ status: ok ? "success" : "copy_failed" });
      })();
      return true;
    }
    if (message.type === "gesturekit.scroll") {
      const top = message.position === "bottom" ? document.documentElement.scrollHeight : 0;
      window.scrollTo({ top, behavior: "smooth" });
      sendResponse({ status: "success" });
      return false;
    }
    if (message.type !== "gesturekit.resolveLastPointer") {
      return false;
    }

    const protectedClick = state.protectedLinkClick;
    if (!message.consumeNextClick && protectedClick?.gestureSessionId &&
        protectedClick.gestureSessionId === message.gestureSessionId &&
        interactionGuard.active(performance.now())?.gestureSessionId === message.gestureSessionId) {
      sendResponse({ status: "success", url: protectedClick.url });
      return false;
    }
    sendResponse(resolveLinkAtLastPointer(Date.now(), { consumeNextClick: Boolean(message.consumeNextClick) }));
    return false;
}

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  lifecycle.onMessage((message, _sender, respond) => handlePageMessage(message, respond));
}

/**
 * 将文本写入剪贴板。优先使用 Async Clipboard API；在页面无用户激活
 * （content script 未被聚焦）时回退到 execCommand 隐藏 textarea 方案。
 * 需要扩展 manifest 的 "clipboardWrite" 权限。
 */
async function writeTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to execCommand fallback
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand("copy");
    textarea.remove();
    return ok;
  } catch {
    return false;
  }
}

function traceGuard(gestureSessionId: string | undefined | null, stage: string, detail: string) {
  if (!gestureSessionId || typeof chrome === "undefined" || !chrome.runtime?.sendMessage) return;
  void chrome.runtime.sendMessage({
    type: "gesturekit.guardTrace",
    gestureSessionId,
    stage,
    detail,
    timestamp: Date.now()
  }).catch(() => {});
}
