import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface DiscoveredTask {
  taskId: string;
  agentBrand: string;
  title: string;
  sourceType: "cli" | "browser" | "desktop";
  status: "idle" | "busy" | "waiting";
  cwd?: string;
  windowTitle?: string;
  bundleId?: string;
  autoSubmitDefault: boolean;
  updatedAt: number;
  summary?: string;
}

export async function discoverClaudeProjects(root: string): Promise<DiscoveredTask[]> {
  const result: DiscoveredTask[] = [];
  let projects;
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let files: string[];
    try {
      files = await readdir(join(root, project.name));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith(".jsonl")) continue;
      try {
        const lines = (await readFile(join(root, project.name, file), "utf8")).split(/\r?\n/).filter(Boolean);
        const records = lines.flatMap((line) => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        });
        if (records.length === 0) continue;
        const first =
          records.find((record) => record.type === "user" && record.message && typeof record.message === "object") ??
          records[0];
        const latest = records.at(-1);
        const message = first?.message as { content?: unknown } | undefined;
        const firstContent =
          typeof message?.content === "string"
            ? message.content
            : typeof first?.content === "string"
              ? first.content
              : "Claude session";
        const sessionId = String(first?.sessionId ?? file.replace(/\.jsonl$/, "")).trim() || file.replace(/\.jsonl$/, "");
        const rawTs = Date.parse(String(latest?.timestamp ?? first?.timestamp ?? 0));
        const timestamp = Number.isFinite(rawTs) ? rawTs : 0;
        const slugTitle = typeof first?.slug === "string" ? first.slug.trim() : "";
        const title = slugTitle || firstContent.trim().slice(0, 80) || "Claude session";
        const task: DiscoveredTask = {
          taskId: sessionId,
          agentBrand: "Claude",
          title,
          sourceType: "cli",
          status: "idle",
          windowTitle: "Claude Code",
          autoSubmitDefault: true,
          updatedAt: timestamp,
        };
        if (typeof first?.cwd === "string" && first.cwd.trim()) task.cwd = first.cwd;
        result.push(task);
      } catch {
        // Isolate per-file errors so one corrupted session never hides other valid tasks.
      }
    }
  }
  return result.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function discoverCodexState(path: string): DiscoveredTask[] {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const columns = db.prepare("PRAGMA table_info(threads)").all() as Array<{ name?: string }>;
    const names = new Set(columns.map((column) => column.name));
    const hasId = names.has("id");
    const titleCol = names.has("title") ? "title" : names.has("name") ? "name" : null;
    const timeCol = names.has("updated_at_ms") ? "updated_at_ms" : names.has("updated_at") ? "updated_at" : null;
    if (!hasId || !titleCol || !timeCol) {
      return [];
    }
    // Select strictly metadata columns (avoid loading prompt preview plaintext into memory).
    const selectCols = ["id", titleCol, timeCol];
    if (names.has("cwd")) selectCols.push("cwd");
    const whereClause = names.has("archived") ? "WHERE archived = 0" : "";
    const rows = db
      .prepare(`SELECT ${selectCols.join(", ")} FROM threads ${whereClause} ORDER BY ${timeCol} DESC LIMIT 50`)
      .all() as Array<Record<string, unknown>>;
    return rows.flatMap((row) => {
      const id = String(row.id ?? "").trim();
      if (!id) return [];
      const rawUpdated =
        timeCol === "updated_at_ms"
          ? Number(row.updated_at_ms ?? 0)
          : Number(row.updated_at ?? 0) * 1000;
      const title = String(row[titleCol] ?? "").trim() || "Codex task";
      const task: DiscoveredTask = {
        taskId: id,
        agentBrand: "Codex",
        title,
        sourceType: "cli",
        status: "idle",
        windowTitle: "Codex",
        autoSubmitDefault: true,
        updatedAt: Number.isFinite(rawUpdated) ? rawUpdated : 0,
      };
      if (typeof row.cwd === "string" && row.cwd.trim()) task.cwd = row.cwd;
      return [task];
    });
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      /* ignore close errors */
    }
  }
}

export async function discoverAll(fixturesRoot: string): Promise<DiscoveredTask[]> {
  const [claude] = await Promise.all([discoverClaudeProjects(join(fixturesRoot, "claude-projects"))]);
  return [...claude, ...discoverCodexState(join(fixturesRoot, "codex-state", "state_5.sqlite"))];
}
