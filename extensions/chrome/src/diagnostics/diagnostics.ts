import type {
  ActionStatus,
  DiagnosticEventKind,
  DiagnosticEventMessage,
  DiagnosticReason,
  DiagnosticSource,
  GestureRecognitionThresholds,
  GestureType,
  ActionType,
  SwipeSensitivity
} from "../protocol/messages";
import type { EffectiveSwipeRecognition } from "../settings/swipeRecognition";
import type { SettingsSyncStatus } from "../background/settingsSync";

export const DIAGNOSTICS_STORAGE_KEY = "gesturekitDiagnostics";
export const DEFAULT_DIAGNOSTIC_LIMIT = 50;
const RETURN_SUMMARY_LIMIT = 10;
const RETURN_SUMMARY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export type DiagnosticsStorage = {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
};

export type GestureDiagnosticEntry = {
  id: string;
  timestamp: number;
  source: DiagnosticSource;
  kind: DiagnosticEventKind;
  gesture?: GestureType;
  action?: ActionType;
  status?: ActionStatus;
  reason: DiagnosticReason;
  swipeSensitivity?: SwipeSensitivity;
  dx?: number;
  dy?: number;
  distance?: number;
  durationMs?: number;
  horizontalRatio?: number;
  thresholds?: GestureRecognitionThresholds;
  message?: string;
};

export type DiagnosticsSummary = {
  swipeSuccessText: string;
  mainFailureReason: string;
  suggestion: string;
  recommendedSensitivity: SwipeSensitivity;
  recommendedMinDistance: number | null;
  recommendationText: string;
};

export async function appendDiagnostic(
  storage: DiagnosticsStorage,
  entry: GestureDiagnosticEntry,
  limit = DEFAULT_DIAGNOSTIC_LIMIT
): Promise<GestureDiagnosticEntry[]> {
  const result = await storage.get(DIAGNOSTICS_STORAGE_KEY);
  const existing = normalizeDiagnostics(result[DIAGNOSTICS_STORAGE_KEY], limit);
  // 回页摘要与其他诊断共用总额度，只淘汰超额或过期的回页记录。
  const cutoff = Date.now() - RETURN_SUMMARY_TTL_MS;
  let remaining = RETURN_SUMMARY_LIMIT;
  const next = [...existing, entry].reverse().filter(item =>
    !item.id.startsWith("return-summary-") || (item.timestamp >= cutoff && remaining-- > 0)
  ).reverse().slice(-limit);
  await storage.set({ [DIAGNOSTICS_STORAGE_KEY]: next });
  return next;
}

export async function clearDiagnostics(storage: DiagnosticsStorage): Promise<void> {
  await storage.set({ [DIAGNOSTICS_STORAGE_KEY]: [] });
}

export function diagnosticEntryFromMessage(message: DiagnosticEventMessage): GestureDiagnosticEntry {
  return {
    id: message.id,
    timestamp: message.timestamp,
    ...message.payload
  };
}

export function normalizeDiagnostics(value: unknown, limit = DEFAULT_DIAGNOSTIC_LIMIT): GestureDiagnosticEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isDiagnosticEntry).slice(-limit);
}

export function summarizeDiagnostics(events: GestureDiagnosticEntry[]): DiagnosticsSummary {
  const swipes = events
    .filter((event) => event.gesture === "three_finger_swipe_left" || event.gesture === "three_finger_swipe_right")
    .slice(-10);
  const fallbackFailures = events.filter((event) => event.reason !== "success").slice(-10);
  if (swipes.length === 0) {
    const mainReason = mostCommonReason(fallbackFailures);
    return {
      swipeSuccessText: "暂无",
      mainFailureReason: mainReason ? reasonLabel(mainReason) : "暂无",
      suggestion: mainReason ? suggestionFor(mainReason) : "暂无诊断数据，使用几次手势后这里会显示识别情况",
      recommendedSensitivity: "standard",
      recommendedMinDistance: null,
      recommendationText: "暂无诊断数据，使用几次手势后这里会显示识别情况"
    };
  }

  const successes = swipes.filter((event) => event.status === "success" || event.reason === "success").length;
  const failures = swipes.filter((event) => event.reason !== "success");
  const mainReason = mostCommonReason(failures);
  const recommendedSensitivity = recommendedSensitivityFor(mainReason, successes / swipes.length);
  const recommendedMinDistance = recommendedMinSwipeDistance(swipes);
  return {
    swipeSuccessText: `${successes} / ${swipes.length}`,
    mainFailureReason: mainReason ? reasonLabel(mainReason) : "暂无",
    suggestion: suggestionFor(mainReason),
    recommendedSensitivity,
    recommendedMinDistance,
    recommendationText: recommendedMinDistance === null
      ? `推荐档位 ${sensitivityLabel(recommendedSensitivity)}，等待更多成功轻扫数据`
      : `推荐档位 ${sensitivityLabel(recommendedSensitivity)}，推荐最小距离 ${recommendedMinDistance.toFixed(3)}`
  };
}

export function formatDiagnosticsForClipboard(
  events: GestureDiagnosticEntry[],
  current?: EffectiveSwipeRecognition,
  recommended?: EffectiveSwipeRecognition | null,
  syncStatus?: SettingsSyncStatus | null
): string {
  const summary = summarizeDiagnostics(events);
  const header = [
    "GestureKit Diagnostics",
    `count=${events.length}`,
    `recommendation=${summary.recommendationText}`,
    current ? `currentRecognition=${formatRecognition(current)}` : null,
    recommended ? `recommendedRecognition=${formatRecognition(recommended)}` : null,
    syncStatus ? `applyPhase=${syncStatus.phase}` : null
  ].filter(Boolean);
  const detailLines = events.slice(-20).map((event) => {
    const parts = [
      `time=${event.timestamp}`,
      `source=${event.source}`,
      `kind=${event.kind}`,
      event.gesture ? `gesture=${event.gesture}` : null,
      event.action ? `action=${event.action}` : null,
      event.status ? `status=${event.status}` : null,
      `reason=${event.reason}`,
      event.swipeSensitivity ? `sensitivity=${event.swipeSensitivity}` : null,
      typeof event.dx === "number" ? `dx=${event.dx.toFixed(3)}` : null,
      typeof event.dy === "number" ? `dy=${event.dy.toFixed(3)}` : null,
      typeof event.durationMs === "number" ? `durationMs=${event.durationMs}` : null,
      event.thresholds ? `minDistance=${event.thresholds.swipeMinDistance}` : null
    ].filter(Boolean);
    return parts.join(" ");
  });
  return [...header, ...detailLines].join("\n");
}

function formatRecognition(recog: EffectiveSwipeRecognition): string {
  return `${recog.swipeSensitivity} minDist=${recog.swipeMinDistance.toFixed(3)} hRatio=${recog.swipeHorizontalRatio} src=${recog.source}`;
}

export function isDiagnosticEventMessage(message: unknown): message is DiagnosticEventMessage {
  return isRecord(message) &&
    message.version === 1 &&
    message.type === "diagnostic_event" &&
    typeof message.id === "string" &&
    typeof message.timestamp === "number" &&
    isRecord(message.payload) &&
    isDiagnosticSource(message.payload.source) &&
    isDiagnosticEventKind(message.payload.kind) &&
    isDiagnosticReason(message.payload.reason);
}

export function diagnosticFromActionResult(
  message: {
    id: string;
    timestamp: number;
    payload: {
      action: ActionType;
      status: ActionStatus;
      details?: Record<string, unknown>;
    };
  }
): GestureDiagnosticEntry {
  const detailMessage = typeof message.payload.details?.resolveDetail === "string"
    ? message.payload.details.resolveDetail
    : undefined;
  return {
    id: `action-${message.id}-${message.timestamp}`,
    timestamp: message.timestamp,
    source: "extension",
    kind: "action",
    action: message.payload.action,
    status: message.payload.status,
    reason: reasonFromActionResult(message.payload.status, message.payload.details),
    message: detailMessage
  };
}

function mostCommonReason(events: GestureDiagnosticEntry[]): DiagnosticReason | null {
  const counts = new Map<DiagnosticReason, number>();
  for (const event of events) {
    counts.set(event.reason, (counts.get(event.reason) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export function reasonLabel(reason: DiagnosticReason): string {
  const labels: Record<DiagnosticReason, string> = {
    success: "成功",
    distance_too_short: "横向距离不足",
    too_slow: "滑动偏慢",
    too_fast: "滑动过快",
    horizontal_ratio_too_low: "手势偏斜",
    cooldown: "动作冷却中",
    flick_switch_disabled: "快速轻扫开关关闭",
    edge_tap_disabled: "边缘点按开关关闭",
    double_tap_disabled: "中间双击关闭开关关闭",
    tap_duration_unstable: "点按时长不稳定",
    chrome_action_failed: "手势动作未完成",
    click_already_fired: "点击已先触发",
    protected_click_expired: "点击保护已过期",
    pointer_target_mismatch: "指针目标与链接不一致",
    site_retrigger_navigation: "页面脚本重新触发导航",
    non_anchor_navigation: "非标准链接导航",
    unsupported_interaction_model: "当前交互模型暂不支持",
    not_chrome: "非 Chrome 前台",
    native_host_disconnected: "Native host 已断开",
    page_unavailable: "当前页面不可用",
    no_target: "未命中可打开链接",
    superseded_by_tap: "被后续点按取代",
    unknown: "未知"
  };
  return labels[reason];
}

function suggestionFor(reason: DiagnosticReason | null): string {
  if (reason === "distance_too_short") {
    return "可以尝试“灵敏”";
  }
  if (reason === "horizontal_ratio_too_low") {
    return "手势偏斜，先保持当前灵敏度";
  }
  if (reason === "too_slow") {
    return "动作需要更短促";
  }
  if (reason === "native_host_disconnected" || reason === "page_unavailable") {
    return "先排查连接或页面状态";
  }
  if (reason === "flick_switch_disabled" || reason === "edge_tap_disabled" || reason === "double_tap_disabled") {
    return "检查对应开关是否符合预期";
  }
  if (reason === "click_already_fired") {
    return "页面原生点击先于手势处理发生";
  }
  if (reason === "no_target") {
    return "把鼠标停在普通 http/https 链接上";
  }
  if (reason === "superseded_by_tap") {
    return "被后续手势取代，属于正常行为";
  }
  if (reason === "protected_click_expired") {
    return "页面跳转快于手势消费，可先导出诊断继续排查";
  }
  if (reason === "non_anchor_navigation" || reason === "unsupported_interaction_model") {
    return "当前阶段不承诺此类交互，先导出诊断";
  }
  if (reason === "site_retrigger_navigation") {
    return "页面脚本重新触发导航，建议使用普通内容页";
  }
  if (reason === "pointer_target_mismatch") {
    return "指针位置与实际链接不匹配，检查光标是否准确停在链接上";
  }
  return "继续观察，暂不调整";
}

function reasonFromActionResult(status: ActionStatus, details: Record<string, unknown> | undefined): DiagnosticReason {
  if (isDiagnosticReason(details?.reason)) {
    return details.reason;
  }
  if (status === "native_host_disconnected") {
    return "native_host_disconnected";
  }
  if (status === "page_unavailable") {
    return "page_unavailable";
  }
  if (status === "no_target") {
    return "no_target";
  }
  if (status === "gesture_unstable") {
    return "unknown";
  }
  if (status === "error") {
    return "chrome_action_failed";
  }
  return status === "success" ? "success" : "unknown";
}

function recommendedSensitivityFor(reason: DiagnosticReason | null, successRate: number): SwipeSensitivity {
  if (reason === "distance_too_short") {
    return "sensitive";
  }
  if (successRate >= 0.8) {
    return "standard";
  }
  return "standard";
}

function recommendedMinSwipeDistance(swipes: GestureDiagnosticEntry[]): number | null {
  const successfulDx = swipes
    .filter((event) => event.reason === "success" && typeof event.dx === "number")
    .map((event) => Math.abs(event.dx as number))
    .sort((a, b) => a - b);
  if (successfulDx.length === 0) {
    return null;
  }
  const index = Math.floor((successfulDx.length - 1) * 0.25);
  return round3(Math.min(0.11, Math.max(0.07, successfulDx[index])));
}

function sensitivityLabel(sensitivity: SwipeSensitivity): string {
  if (sensitivity === "sensitive") {
    return "灵敏";
  }
  if (sensitivity === "robust") {
    return "稳健";
  }
  return "标准";
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function isDiagnosticEntry(value: unknown): value is GestureDiagnosticEntry {
  return isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.timestamp === "number" &&
    isDiagnosticSource(value.source) &&
    isDiagnosticEventKind(value.kind) &&
    isDiagnosticReason(value.reason);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isDiagnosticSource(value: unknown): value is DiagnosticSource {
  return value === "app" || value === "host" || value === "extension";
}

function isDiagnosticEventKind(value: unknown): value is DiagnosticEventKind {
  return value === "gesture" || value === "action" || value === "connection" || value === "settings";
}

function isDiagnosticReason(value: unknown): value is DiagnosticReason {
  return value === "success" ||
    value === "distance_too_short" ||
    value === "too_slow" ||
    value === "too_fast" ||
    value === "horizontal_ratio_too_low" ||
    value === "cooldown" ||
    value === "flick_switch_disabled" ||
    value === "edge_tap_disabled" ||
    value === "double_tap_disabled" ||
    value === "tap_duration_unstable" ||
    value === "chrome_action_failed" ||
    value === "click_already_fired" ||
    value === "protected_click_expired" ||
    value === "pointer_target_mismatch" ||
    value === "site_retrigger_navigation" ||
    value === "non_anchor_navigation" ||
    value === "unsupported_interaction_model" ||
    value === "not_chrome" ||
    value === "native_host_disconnected" ||
    value === "page_unavailable" ||
    value === "no_target" ||
    value === "superseded_by_tap" ||
    value === "unknown";
}
