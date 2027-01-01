// Read only the machine-generated envelope. Task descriptions, stdout and replies
// can contain quoted transcripts or complete prompts and must never become labels.
type ToolCall = { name?: string; args?: Record<string, unknown> };
export type TranscriptStep = {
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  tool_calls?: ToolCall[];
};

export const BACKGROUND_WINDOW_MS = 30 * 60_000;

export function parseTranscript(lines: string[]): TranscriptStep[] {
  const steps: TranscriptStep[] = [];
  for (const line of lines) {
    try {
      const step = JSON.parse(line);
      if (step && typeof step === "object" && !Array.isArray(step)) steps.push(step);
    } catch {
      // Preserve the last complete step during a concurrent append.
    }
  }
  return steps;
}

function systemMessage(text: string) {
  // Some records contain only the message, others carry the Antigravity preamble.
  const body = text.split(/(?:^|\n)<SYSTEM_MESSAGE>\s*/, 2).at(-1)!.trimStart();
  const header = /^(?:\[Message\]\s+)?(?:timestamp=\S+\s+)?sender=(\S+)\s+(?:priority=\S+\s+)?content=/.exec(body);
  return { sender: header?.[1], content: body.slice(header?.[0].length ?? 0) };
}

export function backgroundWork(steps: TranscriptStep[], now: number) {
  const tasks = new Set<string>();
  const children = new Set<string>();
  let calls: ToolCall[] = [];
  let index = 0;
  let settled = false;
  for (const step of steps) {
    if (step.type === "USER_INPUT" || step.type === "CANCELLED" || step.type === "CANCELED") {
      tasks.clear();
      children.clear();
      calls = [];
      settled = true;
    } else if (step.type === "PLANNER_RESPONSE") {
      calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      index = 0;
      settled = !calls.length && step.status === "DONE";
    } else if (step.type === "SYSTEM_MESSAGE") {
      const { sender, content } = systemMessage(typeof step.content === "string" ? step.content : "");
      if ((!sender || sender === "system") && /^(?:\[Notice\]\s*)?All your subagents and background tasks have been stopped due to server restart/i.test(content)) {
        tasks.clear();
        children.clear();
        calls = [];
        settled = true;
      } else if (sender && children.delete(sender)) {
        settled = true;
      } else {
        const end = /^Task id "([^"\s]+\/task-\d+)" (?:finished|was cancel(?:l)?ed) with result:/.exec(content);
        if (end?.[1] && (!sender || sender === end[1] || sender === "system")) {
          tasks.delete(end[1]);
          settled = true;
        }
      }
    } else if (step.type === "GENERIC") {
      // Every result consumes one slot, including unrelated tools, failures and
      // daemons. A truncated tail without its planner must not invent a job.
      const call = calls[index++];
      const text = typeof step.content === "string" ? step.content : "";
      const result = text.replace(/^(?:(?:Created|Completed) At: [^\n]*\n)*/, "").trimStart();
      const start = /^Tool is running as a background task with task id:\s*([^\s]+\/task-\d+)(?:\s|$)/.exec(result);
      // An unrelated result without a matching call cannot reopen a completed turn.
      if (call || start) settled = !!start;
      if (!call || step.status === "ERROR") continue;
      // Reminders update the transcript mtime, never the launch time.
      const age = typeof step.created_at === "string" ? now - Date.parse(step.created_at) : NaN;
      const recent = age >= -1000 && age <= BACKGROUND_WINDOW_MS;
      if (call.name === "run_command" && start?.[1] && recent) {
        const daemon = call.args?.IsDaemon;
        if (daemon == null || daemon === false || daemon === "false") {
          tasks.add(start[1]);
        }
      } else if (call.name === "invoke_subagent" || call.name === "send_message") {
        const child = call.name === "invoke_subagent"
          ? /^(?:Created the following subagent:\s*)?\{\s*"conversationId"\s*:\s*"([\w-]+)"/.exec(result)?.[1]
          : /^Message sent to "([\w-]+)"\.?/.exec(result)?.[1];
        if (child) {
          // Even a stale handoff ends the hidden window's foreground grace period.
          if (recent) children.add(child);
          settled = true;
        }
      }
    }
  }
  const labels: string[] = [];
  if (tasks.size) {
    const label = tasks.size > 1 ? `${tasks.size} 项` : "执行命令";
    labels.push(`等待后台任务：${label}`);
  }
  if (children.size) labels.push(`等待子代理：${children.size} 位`);
  return { children, summary: labels.join(" · "), settled };
}
