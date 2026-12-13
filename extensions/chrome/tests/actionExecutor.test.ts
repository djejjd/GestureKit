import { describe, expect, it, vi } from "vitest";
import { executeGestureAction, executeStandardAction } from "../src/background/actionExecutor";
import type { ChromeApi } from "../src/background/chromeApi";

type MockTab = { id: number; openerTabId?: number; index: number; active?: boolean; windowId: number; pinned?: boolean; mutedInfo?: { muted: boolean }; url?: string };

function makeChromeApi(tabs: MockTab[]): ChromeApi {
  return {
    tabs: {
      query: vi.fn(async (queryInfo) => {
        if (queryInfo.active) {
          return tabs.filter((tab) => tab.active);
        }
        if (queryInfo.currentWindow) {
          return tabs;
        }
        return tabs;
      }),
      create: vi.fn(async (createProperties) => {
        const tab = {
          id: 100,
          index: createProperties.index ?? 0,
          active: Boolean(createProperties.active),
          windowId: createProperties.windowId ?? 1
        };
        tabs.push(tab);
        return tab;
      }),
      update: vi.fn(async (tabId, updateProperties) => ({
        id: tabId,
        active: Boolean(updateProperties.active),
        pinned: Boolean(updateProperties.pinned),
        muted: Boolean(updateProperties.muted),
        index: 0,
        windowId: 1
      })),
      remove: vi.fn(async (tabIds) => {
        const ids = Array.isArray(tabIds) ? tabIds : [tabIds];
        for (const id of ids) {
          const index = tabs.findIndex((tab) => tab.id === id);
          if (index >= 0) {
            tabs.splice(index, 1);
          }
        }
      }),
      goBack: vi.fn(async () => {}),
      goForward: vi.fn(async () => {}),
      reload: vi.fn(async () => {}),
      sendMessage: vi.fn(async (_tabId, message: any) => (
        message.type === "gesturekit.closeClickArm"
          ? { status: "close_click_armed" }
          : { status: "success" }
      ))
    },
    sessions: {
      restore: vi.fn(async () => ({}))
    }
  };
}

describe("executeGestureAction", () => {
  it("opens three background links in reading order and keeps the source active", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);
    let nextId = 100;
    const tabs = [{ id: 10, index: 0, active: true, windowId: 7, openerTabId: undefined as number | undefined }];
    tabs.push({ id: 52, index: 2, active: false, windowId: 7, openerTabId: 10 });
    vi.mocked(api.tabs.query).mockImplementation(async q => (q.active ? [tabs[0]] : tabs) as chrome.tabs.Tab[]);
    vi.mocked(api.tabs.create).mockImplementation(async args => {
      const tab = { id: nextId++, index: args.index!, active: !!args.active, windowId: 7, openerTabId: args.openerTabId };
      tabs.splice(tab.index, 0, tab);
      return tab as chrome.tabs.Tab;
    });
    await Promise.all(["A", "B", "C"].map(id => executeStandardAction(api, "browser.link.open_background", `https://example.test/${id}`)));
    expect(vi.mocked(api.tabs.create).mock.calls.map(([args]) => [args.index, args.active])).toEqual([[1,false],[2,false],[3,false]]);
    expect(tabs.filter(tab => tab.active).map(tab => tab.id)).toEqual([10]);
  });
  it("maps browser.history.back to Chrome tabs.goBack", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);

    await expect(executeStandardAction(api, "browser.history.back")).resolves.toEqual({ status: "success" });
    expect(api.tabs.goBack).toHaveBeenCalledWith(10);
  });

  it("opens http link next to active tab in the background", async () => {
    const api = makeChromeApi([{ id: 10, index: 2, active: true, windowId: 7 }]);

    const result = await executeGestureAction(api, {
      action: "open_link_background",
      url: "https://example.com/docs"
    });

    expect(result.status).toBe("success");
    expect(api.tabs.create).toHaveBeenCalledWith({
      url: "https://example.com/docs",
      active: true,
      index: 3,
      windowId: 7
    });
  });

  it("rejects unsupported link scheme", async () => {
    const api = makeChromeApi([{ id: 10, index: 2, active: true, windowId: 7 }]);

    const result = await executeGestureAction(api, {
      action: "open_link_background",
      url: "javascript:alert(1)"
    });

    expect(result.status).toBe("unsupported_url_scheme");
    expect(api.tabs.create).not.toHaveBeenCalled();
  });

  it("wraps left edge to the last tab in the same window", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, active: true, windowId: 7 },
      { id: 11, index: 1, windowId: 7 },
      { id: 12, index: 2, windowId: 7 }
    ]);

    const result = await executeGestureAction(api, { action: "activate_left_tab" });

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(12, { active: true });
  });

  it("activates right tab in same window", async () => {
    const api = makeChromeApi([
      { id: 20, index: 0, windowId: 7 },
      { id: 21, index: 1, active: true, windowId: 7 },
      { id: 22, index: 2, windowId: 7 }
    ]);

    const result = await executeGestureAction(api, { action: "activate_right_tab" });

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(22, { active: true });
  });

  it("wraps right edge to the first tab in the same window", async () => {
    const api = makeChromeApi([
      { id: 20, index: 0, windowId: 7 },
      { id: 21, index: 1, active: true, windowId: 7 }
    ]);

    const result = await executeGestureAction(api, { action: "activate_right_tab" });

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(20, { active: true });
  });

  it("closes the active tab", async () => {
    const api = makeChromeApi([{ id: 20, index: 0, active: true, windowId: 7 }]);

    const result = await executeGestureAction(api, { action: "close_tab" });

    expect(result.status).toBe("success");
    expect(api.tabs.remove).toHaveBeenCalledWith(20);
  });

  it.each([10, 12])("uses the browser opener %i only when returning to that tab", async openerTabId => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7, url: "https://source.example/" },
      { id: 11, index: 1, windowId: 7, active: true, openerTabId }
    ]);
    await executeStandardAction(api, "browser.tab.close_current", undefined, undefined,
      { closeClickIsolation: { gestureSessionId: "native-close" } });
    expect(api.tabs.sendMessage).toHaveBeenCalledWith(10, {
      type: "gesturekit.closeClickArm", gestureSessionId: "native-close", leaseMs: 1200,
      ...(openerTabId === 10 ? { returningToOpener: true } : {})
    }, { frameId: 0 });
  });

  it("arms the replacement document before switching and closing the active tab", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7, url: "https://replacement.example/" },
      { id: 11, index: 1, active: true, windowId: 7, url: "https://current.example/" }
    ]);

    const result = await executeStandardAction(
      api,
      "browser.tab.close_current",
      undefined,
      undefined,
      { closeClickIsolation: { gestureSessionId: "double-tap-close", leaseMs: 1_200 } }
    );

    expect(result).toEqual({ status: "success" });
    expect(api.tabs.sendMessage).toHaveBeenCalledWith(10, {
      type: "gesturekit.closeClickArm",
      gestureSessionId: "double-tap-close",
      leaseMs: 1_200
    }, { frameId: 0 });
    const sendOrder = vi.mocked(api.tabs.sendMessage).mock.invocationCallOrder[0];
    const updateOrder = vi.mocked(api.tabs.update).mock.invocationCallOrder[0];
    const removeOrder = vi.mocked(api.tabs.remove).mock.invocationCallOrder[0];
    expect(sendOrder).toBeLessThan(updateOrder);
    expect(updateOrder).toBeLessThan(removeOrder);
  });

  it("disarms replacement-document isolation when closing fails after arming", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7, url: "https://replacement.example/" },
      { id: 11, index: 1, active: true, windowId: 7, url: "https://current.example/" }
    ]);
    vi.mocked(api.tabs.update).mockRejectedValueOnce(new Error("update failed"));

    await expect(executeStandardAction(
      api,
      "browser.tab.close_current",
      undefined,
      undefined,
      { closeClickIsolation: { gestureSessionId: "double-tap-close", leaseMs: 1_200 } }
    )).rejects.toThrow("update failed");

    expect(api.tabs.sendMessage).toHaveBeenLastCalledWith(10, {
      type: "gesturekit.closeClickDisarm",
      gestureSessionId: "double-tap-close"
    }, { frameId: 0 });
    expect(api.tabs.remove).not.toHaveBeenCalled();
  });

  it("disarms replacement-document isolation when tab removal fails after activation", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7, url: "https://replacement.example/" },
      { id: 11, index: 1, active: true, windowId: 7, url: "https://current.example/" }
    ]);
    vi.mocked(api.tabs.remove).mockRejectedValueOnce(new Error("remove failed"));

    await expect(executeStandardAction(
      api,
      "browser.tab.close_current",
      undefined,
      undefined,
      { closeClickIsolation: { gestureSessionId: "double-tap-close", leaseMs: 1_200 } }
    )).rejects.toThrow("remove failed");

    expect(api.tabs.update).toHaveBeenCalledWith(10, { active: true });
    expect(api.tabs.sendMessage).toHaveBeenLastCalledWith(10, {
      type: "gesturekit.closeClickDisarm",
      gestureSessionId: "double-tap-close"
    }, { frameId: 0 });
  });

  it("fails closed when replacement-document click isolation is unavailable", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7, url: "https://replacement.example/" },
      { id: 11, index: 1, active: true, windowId: 7, url: "https://current.example/" }
    ]);
    vi.mocked(api.tabs.sendMessage).mockRejectedValueOnce(new Error("content script unavailable"));

    await expect(executeStandardAction(
      api,
      "browser.tab.close_current",
      undefined,
      undefined,
      { closeClickIsolation: { gestureSessionId: "double-tap-close", leaseMs: 1_200 } }
    )).resolves.toEqual({ status: "page_unavailable" });

    expect(api.tabs.sendMessage).toHaveBeenLastCalledWith(10, {
      type: "gesturekit.closeClickDisarm",
      gestureSessionId: "double-tap-close"
    }, { frameId: 0 });
    expect(api.tabs.update).not.toHaveBeenCalled();
    expect(api.tabs.remove).not.toHaveBeenCalled();
  });

  it("disarms when the replacement document does not confirm click isolation", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7, url: "https://replacement.example/" },
      { id: 11, index: 1, active: true, windowId: 7, url: "https://current.example/" }
    ]);
    vi.mocked(api.tabs.sendMessage).mockResolvedValueOnce({ status: "close_click_unavailable" });

    await expect(executeStandardAction(
      api,
      "browser.tab.close_current",
      undefined,
      undefined,
      { closeClickIsolation: { gestureSessionId: "double-tap-close", leaseMs: 1_200 } }
    )).resolves.toEqual({ status: "page_unavailable" });

    expect(api.tabs.sendMessage).toHaveBeenLastCalledWith(10, {
      type: "gesturekit.closeClickDisarm",
      gestureSessionId: "double-tap-close"
    }, { frameId: 0 });
    expect(api.tabs.update).not.toHaveBeenCalled();
    expect(api.tabs.remove).not.toHaveBeenCalled();
  });

  it.each([
    "chrome://newtab/",
    "chrome://extensions/",
    "https://chromewebstore.google.com/detail/example",
    "https://chrome.google.com/webstore/category/extensions"
  ])("closes the known restricted replacement tab without arming: %s", async (url) => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7, url },
      { id: 11, index: 1, active: true, windowId: 7, url: "https://current.example/" }
    ]);

    await expect(executeStandardAction(
      api,
      "browser.tab.close_current",
      undefined,
      undefined,
      { closeClickIsolation: { gestureSessionId: "double-tap-close", leaseMs: 1_200 } }
    )).resolves.toEqual({ status: "success" });

    expect(api.tabs.sendMessage).not.toHaveBeenCalled();
    expect(api.tabs.update).toHaveBeenCalledWith(10, { active: true });
    expect(api.tabs.remove).toHaveBeenCalledWith(11);
  });

  it("isolates replacement-document clicks for the legacy close gesture path", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7, url: "https://replacement.example/" },
      { id: 11, index: 1, active: true, windowId: 7, url: "https://current.example/" }
    ]);

    await expect(executeGestureAction(api, {
      action: "close_tab",
      gestureSessionId: "legacy-gesture-close"
    })).resolves.toMatchObject({ status: "success" });

    expect(api.tabs.sendMessage).toHaveBeenCalledWith(10, {
      type: "gesturekit.closeClickArm",
      gestureSessionId: "legacy-gesture-close",
      leaseMs: 1_200
    }, { frameId: 0 });
  });

  it("returns to the opener tab when closing a GestureKit-opened tab", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, active: true, windowId: 7 },
      { id: 11, index: 1, windowId: 7 }
    ]);

    await executeGestureAction(api, {
      action: "open_link_background",
      url: "https://example.com/docs"
    });
    const openedTab = await api.tabs.create.mock.results[0].value;
    const tabs = [
      { id: 10, index: 0, windowId: 7, url: "https://source.example/" },
      { id: openedTab.id!, index: 1, active: true, windowId: 7 },
      { id: 11, index: 2, windowId: 7 }
    ];
    const closeApi = makeChromeApi(tabs);

    const result = await executeGestureAction(closeApi, { action: "close_tab", gestureSessionId: "close" });
    expect(closeApi.tabs.sendMessage).toHaveBeenCalledWith(10, expect.objectContaining({
      type: "gesturekit.closeClickArm", returningToOpener: true, gestureSessionId: "close"
    }), { frameId: 0 });

    expect(result.status).toBe("success");
    expect(closeApi.tabs.update).toHaveBeenCalledWith(10, { active: true });
    expect(closeApi.tabs.remove).toHaveBeenCalledWith(openedTab.id);
  });

  it("activates the left tab before closing when no opener is available", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, windowId: 7 },
      { id: 11, index: 1, active: true, windowId: 7 },
      { id: 12, index: 2, windowId: 7 }
    ]);

    const result = await executeGestureAction(api, { action: "close_tab" });

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(10, { active: true });
    expect(api.tabs.remove).toHaveBeenCalledWith(11);
  });

  it("activates the right tab before closing when the active tab is leftmost", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, active: true, windowId: 7 },
      { id: 11, index: 1, windowId: 7 },
      { id: 12, index: 2, windowId: 7 }
    ]);

    const result = await executeGestureAction(api, { action: "close_tab" });

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(11, { active: true });
    expect(api.tabs.remove).toHaveBeenCalledWith(10);
  });
});

describe("executeStandardAction V2.5 新增动作", () => {
  it("opens a new tab in the active window", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);

    const result = await executeStandardAction(api, "browser.tab.open_new");

    expect(result.status).toBe("success");
    expect(api.tabs.create).toHaveBeenCalledWith({ active: true, windowId: 7 });
  });

  it("pins the active tab", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);

    const result = await executeStandardAction(api, "browser.tab.pin");

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(10, { pinned: true });
  });

  it("unpins the active tab", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7, pinned: true }]);

    const result = await executeStandardAction(api, "browser.tab.unpin");

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(10, { pinned: false });
  });

  it("mutes an unmuted active tab", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7, mutedInfo: { muted: false } }]);

    const result = await executeStandardAction(api, "browser.tab.toggle_mute");

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(10, { muted: true });
  });

  it("unmutes a muted active tab", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7, mutedInfo: { muted: true } }]);

    const result = await executeStandardAction(api, "browser.tab.toggle_mute");

    expect(result.status).toBe("success");
    expect(api.tabs.update).toHaveBeenCalledWith(10, { muted: false });
  });

  it("closes all tabs except the active and pinned ones", async () => {
    const api = makeChromeApi([
      { id: 10, index: 0, active: true, windowId: 7 },
      { id: 11, index: 1, windowId: 7 },
      { id: 12, index: 2, windowId: 7, pinned: true },
      { id: 13, index: 3, windowId: 7 }
    ]);

    const result = await executeStandardAction(api, "browser.tab.close_others");

    expect(result.status).toBe("success");
    expect(api.tabs.remove).toHaveBeenCalledWith([11, 13]);
  });

  it("restores the most recently closed tab", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);

    const result = await executeStandardAction(api, "browser.tab.restore");

    expect(result.status).toBe("success");
    expect(api.sessions.restore).toHaveBeenCalledOnce();
  });

  it("copies the resolved link URL to the clipboard via the active tab content script", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);

    const result = await executeStandardAction(api, "browser.link.copy", "https://example.com/a");

    expect(result.status).toBe("success");
    expect(api.tabs.sendMessage).toHaveBeenCalledWith(10, { type: "gesturekit.copyText", text: "https://example.com/a" });
  });

  it("returns page_unavailable when copying a link without a resolved URL", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);

    const result = await executeStandardAction(api, "browser.link.copy");

    expect(result.status).toBe("page_unavailable");
    expect(api.tabs.sendMessage).not.toHaveBeenCalled();
  });

  it("copies the active tab URL to the clipboard", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7, url: "https://example.com/current" }]);

    const result = await executeStandardAction(api, "browser.page.copy_url");

    expect(result.status).toBe("success");
    expect(api.tabs.sendMessage).toHaveBeenCalledWith(10, { type: "gesturekit.copyText", text: "https://example.com/current" });
  });

  it("scrolls to the top by default", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);

    const result = await executeStandardAction(api, "browser.page.scroll_top_bottom");

    expect(result.status).toBe("success");
    expect(api.tabs.sendMessage).toHaveBeenCalledWith(10, { type: "gesturekit.scroll", position: "top" });
  });

  it("scrolls to the bottom when parameters specify position=bottom", async () => {
    const api = makeChromeApi([{ id: 10, index: 0, active: true, windowId: 7 }]);

    const result = await executeStandardAction(api, "browser.page.scroll_top_bottom", undefined, { position: "bottom" });

    expect(result.status).toBe("success");
    expect(api.tabs.sendMessage).toHaveBeenCalledWith(10, { type: "gesturekit.scroll", position: "bottom" });
  });
});
