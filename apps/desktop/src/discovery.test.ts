import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverClaudeProjects, discoverCodexState } from "./discovery.js";

function createCodexFixture(path: string, drifted = false) {
  const db = new DatabaseSync(path);
  if (drifted) {
    db.exec("CREATE TABLE threads (id TEXT)");
  } else {
    db.exec("CREATE TABLE threads (id TEXT, title TEXT, updated_at_ms INTEGER, archived INTEGER, cwd TEXT)");
    const insert = db.prepare("INSERT INTO threads (id, title, updated_at_ms, archived, cwd) VALUES (?, ?, ?, ?, ?)");
    insert.run("thread-a", "Synthetic task A", 1_700_000_000_000, 0, "/tmp/a");
    insert.run("thread-b", "Synthetic task B", 1_700_000_001_000, 0, "/tmp/b");
  }
  db.close();
}

describe("discovery", () => {
  it("reads Claude fixtures", async () => {
    const root = await mkdtemp(join(tmpdir(), "claude-synthetic-"));
    try {
      for (const id of ["alpha", "beta"]) {
        await mkdir(join(root, id));
        const user = {type: "user", sessionId: id, message: {content: "Synthetic " + id}};
        await writeFile(join(root, id, id + ".jsonl"), JSON.stringify(user) + "\n");
      }
      const tasks = await discoverClaudeProjects(root);
      expect(tasks.map(task => task.title).sort()).toEqual(["Synthetic alpha", "Synthetic beta"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads a generated Codex database and gracefully handles schema drift", async () => {
    const root = await mkdtemp(join(tmpdir(), "vpad-discovery-"));
    try {
      const normal = join(root, "state.sqlite");
      const drifted = join(root, "state-drifted.sqlite");
      createCodexFixture(normal);
      createCodexFixture(drifted, true);
      expect(discoverCodexState(normal)).toHaveLength(2);
      expect(discoverCodexState(drifted)).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
