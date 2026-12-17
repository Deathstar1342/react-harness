import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, eventText, request, terminalEvents } from "../client/api";
import { traceBucketsByMessage } from "../client/TraceRows";
import type { Message, RunEvent } from "../shared/types";

afterEach(() => vi.unstubAllGlobals());
describe("UI API transport", () => {
  it("preserves server conflict details so the editor can retain its buffer", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "File version changed" }), {
            status: 409,
          }),
        ),
    );
    await expect(
      request("/projects/p/file", {
        method: "PUT",
        body: JSON.stringify({
          content: "unsaved text",
          baseHash: "old",
          owner: "editor-owner",
        }),
      }),
    ).rejects.toMatchObject({ status: 409, message: "File version changed" });
  });
  it("fails visibly for non-JSON proxy errors and never treats them as success", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response("<html>proxy error</html>", { status: 502 }),
        ),
    );
    await expect(request("/chats/c")).rejects.toMatchObject({
      status: 502,
      message: "Request failed (502)",
    });
  });
  it("rejects a malformed successful response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not json")));
    await expect(request("/chats/c")).rejects.toBeInstanceOf(ApiError);
  });
  it("sends edits with their exact version and owner without browser credentials", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ path: "app.ts", content: "next", hash: "new" }),
        ),
      );
    vi.stubGlobal("fetch", fetcher);
    const edit = {
      path: "app.ts",
      content: "next",
      baseHash: "opened-version",
      owner: "editor-123",
    };
    await request("/projects/p/file", {
      method: "PUT",
      body: JSON.stringify(edit),
    });
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe("/api/projects/p/file");
    expect(JSON.parse(options.body)).toEqual(edit);
    expect(options.headers).toEqual({ "Content-Type": "application/json" });
  });
  it("extracts only textual output from events", () => {
    expect(eventText({ agentId: "coder", output: "real output" })).toBe(
      "real output",
    );
    expect(eventText({ role: "architect", text: "{partial" })).toBe("{partial");
    expect(eventText({ action: { name: "write_file" } })).toBe("");
  });
  it("deduplicates pre-execution and post-execution tool events by commandId in trace rows and activity feed", () => {
    const messages: Message[] = [
      { id: "u1", chatId: "c1", role: "user", content: "Write gauge", createdAt: "2026-12-16T20:00:00Z" },
      { id: "a1", chatId: "c1", role: "agent", content: "Done!", createdAt: "2026-12-16T20:01:00Z" },
    ];
    const startTool: RunEvent = {
      id: 10,
      chatId: "c1",
      type: "tool",
      createdAt: "2026-12-16T20:00:10Z",
      data: {
        agentId: "f1",
        commandId: "cmd-gauge",
        sessionId: "f1",
        action: { name: "write_file", args: { path: "src/NeonRadialGauge.tsx", content: "export {}" } },
      },
    };
    const finishTool: RunEvent = {
      id: 12,
      chatId: "c1",
      type: "tool",
      createdAt: "2026-12-16T20:00:11Z",
      data: {
        agentId: "f1",
        commandId: "cmd-gauge",
        sessionId: "f1",
        action: { name: "write_file", args: { path: "src/NeonRadialGauge.tsx", content: "export {}" } },
        result: { ok: true, output: "Saved src/NeonRadialGauge.tsx" },
        messageId: "t1",
      },
    };
    const msgU1: RunEvent = { id: 1, chatId: "c1", type: "message", createdAt: messages[0].createdAt, data: messages[0] };
    const msgA1: RunEvent = { id: 20, chatId: "c1", type: "message", createdAt: messages[1].createdAt, data: messages[1] };

    // While in-flight (only start event arrived), renders a single running trace item
    const inFlight = traceBucketsByMessage(messages.slice(0, 1), [msgU1, startTool]);
    expect(inFlight.get(1)).toEqual([
      {
        id: "tool:cmd-gauge",
        eventId: 10,
        kind: "tool",
        label: "Wrote src/NeonRadialGauge.tsx",
        status: "running",
        detail: undefined,
      },
    ]);

    // Once completed (both start and finish events present), renders a single completed row with output
    const completed = traceBucketsByMessage(messages, [msgU1, startTool, finishTool, msgA1]);
    expect(completed.get(1)).toEqual([
      {
        id: "tool:cmd-gauge",
        eventId: 10,
        kind: "tool",
        label: "Wrote src/NeonRadialGauge.tsx",
        status: "completed",
        detail: "Saved src/NeonRadialGauge.tsx",
      },
    ]);

    // Activity drawer terminalEvents also drops the redundant blank pre-execution tool event once settled
    expect(terminalEvents([startTool, finishTool]).map(e => e.id)).toEqual([12]);
    expect(terminalEvents([startTool]).map(e => e.id)).toEqual([10]);
  });
});
