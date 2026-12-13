import { beforeEach, describe, expect, it, vi } from "vitest";
import { initializePopup, popupStateForTesting } from "../src/popup/popup";

const listeners: Array<(changes: Record<string, { newValue?: unknown }>, areaName: string) => void> = [];

function setupDom(): void {
  document.body.innerHTML = `
    <p id="pageSupport"></p><strong id="appConnection"></strong><strong id="providerConnection"></strong>
    <strong id="presetName"></strong><strong id="latestResult"></strong><p id="latestResultDetail"></p>
    <button id="openControlCenter" type="button"></button>
    <p id="controlCenterFeedback"></p>
  `;
}

function storageWith(status: unknown) {
  return { get: vi.fn(async () => ({ gesturekitStatus: status })) };
}

describe("minimal popup", () => {
  beforeEach(() => {
    setupDom();
    listeners.length = 0;
    Object.defineProperty(globalThis, "chrome", {
      configurable: true,
      value: {
        runtime: { sendMessage: vi.fn(async () => undefined) },
        storage: { onChanged: { addListener: vi.fn((listener) => listeners.push(listener)) } }
      }
    });
  });

  it("renders only page context and a control-center entry", async () => {
    await initializePopup(document, storageWith({ nativeConnected: true, appConnected: true, pageSupported: true, presetName: "标准浏览", lastResult: "activate_next success" }));
    expect(document.querySelector("#pageSupport")?.textContent).toBe("当前页面支持手势");
    expect(document.querySelector("#presetName")?.textContent).toBe("标准浏览");
    expect(document.querySelector("#openControlCenter")).toBeInstanceOf(HTMLButtonElement);
    expect(document.querySelector("#mode")).toBeNull();
    expect(document.querySelector("#diagnosticsList")).toBeNull();
    expect(document.querySelector("#returnTraceToggle, #returnTraceDownload")).toBeNull();
  });

  it("exposes one practice entry after a bundle-only update of an existing popup", async () => {
    await initializePopup(document, storageWith({}));
    await initializePopup(document, storageWith({}));
    expect(document.querySelectorAll('a[href="dist/practice.html"]')).toHaveLength(1);
  });

  it("maps guard failure without leaking internal status", () => {
    const state = popupStateForTesting({ lastResult: "guard_unavailable" });
    expect(state.latestResult).toMatchObject({ title: "为避免误触，本次操作未执行" });
    expect(state.latestResult?.title).not.toContain("guard_unavailable");
  });

  it("requests opening the control center and shows a successful response", async () => {
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ status: "opened" });
    await initializePopup(document, storageWith({}));
    (document.querySelector("#openControlCenter") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector("#controlCenterFeedback")?.textContent).toBe("已打开 GestureKit 控制中心"));
    expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: "gesturekit.openControlCenter" });
  });

  it("shows a visible failure when the control center cannot be opened", async () => {
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ status: "unavailable" });
    await initializePopup(document, storageWith({}));
    (document.querySelector("#openControlCenter") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector("#controlCenterFeedback")?.textContent).toBe("无法打开控制中心，请确认 GestureKit 已连接"));
  });

  it("shows a visible failure when opening the control center request is rejected", async () => {
    (chrome.runtime.sendMessage as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("background unavailable"));
    await initializePopup(document, storageWith({}));
    (document.querySelector("#openControlCenter") as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.querySelector("#controlCenterFeedback")?.textContent).toBe("无法打开控制中心，请确认 GestureKit 已连接"));
  });
});
