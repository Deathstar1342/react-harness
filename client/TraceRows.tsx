import { ChevronRight, Cpu, FileSearch, Terminal, Wrench } from "lucide-react";
import type { Message, RunEvent } from "../shared/types";
import { consoleText } from "./terminal";

export interface TraceItem {
  id: string;
  eventId: number;
  kind: "command" | "tool" | "subagent";
  label: string;
  status?: string;
  detail?: string;
}

function summarizeAction(name: string, args: Record<string, unknown>): string {
  switch (name) {
    case "read_file":
    case "read_file_range":
      return `Read ${String(args.path ?? "file")}`;
    case "list_files":
      return `Listed ${String(args.path || "workspace")}`;
    case "search_files":
    case "search_files_page":
      return `Searched "${String(args.query ?? "")}"`;
    case "write_file":
      return `Wrote ${String(args.path ?? "file")}`;
    case "edit_file":
    case "replace_lines":
    case "apply_patch":
      return `Edited ${String(args.path ?? "file")}`;
    case "delete_file":
      return `Deleted ${String(args.path ?? "file")}`;
    case "move_file":
      return `Moved ${String(args.path ?? "")} → ${String(args.destinationPath ?? "")}`;
    case "git_status":
      return "Checked Git status";
    case "git_diff":
      return `Inspected Git diff${args.path ? ` (${String(args.path)})` : ""}`;
    case "run_tests":
      return `Ran tests · ${String(args.command ?? "")}`.trim();
    case "set_plan":
      return "Updated plan";
    default:
      return name.replaceAll("_", " ");
  }
}

export function traceBucketsByMessage(
  messages: Message[],
  events: RunEvent[],
): Map<number, TraceItem[]> {
  const messageEvents = new Map<string, number>();
  for (const event of events) {
    const data = event.data as { id?: unknown } | null;
    if (event.type === "message" && typeof data?.id === "string") {
      messageEvents.set(data.id, event.id);
    }
  }

  const commandMap = new Map<string, TraceItem>();
  const subagentMap = new Map<string, TraceItem>();
  const toolMap = new Map<string, TraceItem>();
  const items: TraceItem[] = [];

  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, any>;
    if (event.type === "command" && typeof data.commandId === "string") {
      const cmdText =
        data.action?.name === "execute_python"
          ? "python -c …"
          : String(data.action?.args?.command ?? data.action?.name ?? "command")
              .replace(/\s+/g, " ")
              .trim();
      const existing = commandMap.get(data.commandId);
      const output =
        typeof data.output === "string" && data.output.trim()
          ? consoleText(data.output).slice(0, 4000)
          : existing?.detail;
      const next: TraceItem = {
        id: `cmd:${data.commandId}`,
        eventId: existing?.eventId ?? event.id,
        kind: "command",
        label: `Ran ${cmdText.slice(0, 96)}${cmdText.length > 96 ? "…" : ""}`,
        status: typeof data.status === "string" ? data.status : undefined,
        detail: output,
      };
      commandMap.set(data.commandId, next);
      if (!existing) items.push(next);
      else {
        const idx = items.findIndex((i) => i.id === next.id);
        if (idx >= 0) items[idx] = next;
      }
    } else if (
      (event.type === "subagent" || event.type === "subagent_spawned") &&
      typeof data.subagentId === "string"
    ) {
      const mode = String(data.mode ?? data.subagentMode ?? "worker");
      const objective = String(data.objective ?? "").replace(/\s+/g, " ").trim();
      const next: TraceItem = {
        id: `sub:${data.subagentId}`,
        eventId: event.id,
        kind: "subagent",
        label: `Subagent (${mode}) · ${objective.slice(0, 84)}${objective.length > 84 ? "…" : ""}`,
        status: "running",
        detail: objective,
      };
      subagentMap.set(data.subagentId, next);
      items.push(next);
    } else if (
      event.type === "subagent_completed" &&
      typeof data.subagentId === "string"
    ) {
      const existing = subagentMap.get(data.subagentId);
      const summary = typeof data.summary === "string" ? data.summary : "";
      if (existing) {
        existing.status = "completed";
        existing.detail = summary || existing.detail;
      } else {
        items.push({
          id: `sub:${data.subagentId}`,
          eventId: event.id,
          kind: "subagent",
          label: `Subagent (${String(data.mode ?? data.subagentMode ?? "worker")}) completed`,
          status: "completed",
          detail: summary,
        });
      }
    } else if (event.type === "tool") {
      const actionName = String(data.action?.name ?? "");
      if (
        !actionName ||
        ["run_shell", "execute_python", "start_process", "spawn_subagent", "submit_completion"].includes(
          actionName,
        )
      ) {
        continue;
      }
      const toolKey =
        typeof data.commandId === "string"
          ? data.commandId
          : typeof data.toolCallId === "string"
            ? data.toolCallId
            : undefined;
      if (data.result?.ok === false) {
        if (toolKey && toolMap.has(toolKey)) {
          toolMap.delete(toolKey);
          const idx = items.findIndex((i) => i.id === `tool:${toolKey}`);
          if (idx >= 0) items.splice(idx, 1);
        }
        continue;
      }
      const args = (data.action?.args ?? {}) as Record<string, unknown>;
      const hasResult = data.result !== undefined && data.result !== null;
      const existing = toolKey ? toolMap.get(toolKey) : undefined;
      const output =
        typeof data.result?.output === "string" && data.result.output.trim()
          ? data.result.output.slice(0, 2400)
          : existing?.detail;
      const next: TraceItem = {
        id: toolKey ? `tool:${toolKey}` : `tool:${event.id}`,
        eventId: existing?.eventId ?? event.id,
        kind: "tool",
        label: summarizeAction(actionName, args),
        status: hasResult ? "completed" : (existing?.status ?? "running"),
        detail: output,
      };
      if (toolKey) {
        toolMap.set(toolKey, next);
      }
      if (!existing) {
        items.push(next);
      } else {
        const idx = items.findIndex((i) => i.id === next.id);
        if (idx >= 0) items[idx] = next;
      }
    }
  }

  const buckets = new Map<number, TraceItem[]>();
  for (const item of items) {
    const nextIdx = messages.findIndex((message) => {
      const evId = messageEvents.get(message.id);
      return evId !== undefined && evId > item.eventId;
    });
    const target = nextIdx < 0 ? messages.length : nextIdx;
    const list = buckets.get(target) ?? [];
    list.push(item);
    buckets.set(target, list);
  }
  return buckets;
}

function TraceIcon({ item }: { item: TraceItem }) {
  return (
    <span className="trace-icon" aria-hidden="true">
      {item.kind === "command" ? (
        <Terminal size={13} />
      ) : item.kind === "subagent" ? (
        <Cpu size={13} />
      ) : item.label.startsWith("Read") ||
        item.label.startsWith("Listed") ||
        item.label.startsWith("Searched") ? (
        <FileSearch size={13} />
      ) : (
        <Wrench size={13} />
      )}
    </span>
  );
}

export function TraceGroup({ items }: { items: TraceItem[] }) {
  if (!items.length) return null;
  return (
    <div className="trace-group" aria-label="Agent activity trace">
      {items.map((item) => {
        const hasDetail = Boolean(item.detail?.trim());
        if (!hasDetail) {
          return (
            <div key={item.id} className={`trace-row trace-${item.kind} trace-static`}>
              <div className="trace-summary">
                <TraceIcon item={item} />
                <span className="trace-label">{item.label}</span>
                {item.status === "running" && (
                  <span className="trace-pill running">running</span>
                )}
              </div>
            </div>
          );
        }
        return (
          <details key={item.id} className={`trace-row trace-${item.kind}`}>
            <summary>
              <TraceIcon item={item} />
              <span className="trace-label">{item.label}</span>
              {item.status === "running" && (
                <span className="trace-pill running">running</span>
              )}
              <ChevronRight size={13} className="trace-chevron" aria-hidden="true" />
            </summary>
            <pre className="trace-detail">{item.detail}</pre>
          </details>
        );
      })}
    </div>
  );
}
