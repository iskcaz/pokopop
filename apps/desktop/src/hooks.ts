import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type HookStatus = "idle" | "busy" | "waiting";
export interface HookEvent {
  type?: string;
  hook_event_name?: string;
  [key: string]: unknown;
}

export const HOOK_FAIL_OPEN_TIMEOUT_MS = 5000;

function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function safeTokenMatch(actual: string | undefined, expected: string): boolean {
  if (!actual) return false;
  const ha = createHash("sha256").update(actual).digest();
  const hb = createHash("sha256").update(expected).digest();
  return timingSafeEqual(ha, hb);
}

async function writeFileAtomic(targetPath: string, content: string, mode?: number): Promise<void> {
  const tmpPath = `${targetPath}.vpad.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmpPath, content, "utf8");
  if (mode !== undefined) {
    await chmod(tmpPath, mode & 0o777);
  }
  await rename(tmpPath, targetPath);
}

export function statusFromHookEvent(event: HookEvent): HookStatus {
  const name = event.hook_event_name ?? event.type;
  if (name === "PreToolUse" || name === "UserPromptSubmit") return "busy";
  if (name === "PermissionRequest" || name === "Notification" || name === "agent-turn-complete") return "waiting";
  return "idle";
}

export class HookStateMachine {
  status: HookStatus = "idle";
  lastHeartbeat = 0;
  mobileOnline = false;

  observe(event: HookEvent): HookStatus {
    this.status = statusFromHookEvent(event);
    return this.status;
  }

  heartbeat(at = Date.now()): void {
    this.mobileOnline = true;
    this.lastHeartbeat = at;
  }

  offline(): void {
    this.mobileOnline = false;
  }

  shouldFailOpen(now = Date.now()): boolean {
    return !this.mobileOnline || now - this.lastHeartbeat > HOOK_FAIL_OPEN_TIMEOUT_MS;
  }

  hookResponse(now = Date.now()): { allow: true; status: HookStatus; failOpen: boolean } {
    const failOpen = this.shouldFailOpen(now);
    return { allow: true, status: this.status, failOpen };
  }
}

export interface HookReceiver {
  server: ReturnType<typeof createServer>;
  port: number;
  close(): Promise<void>;
}

/**
 * Local 127.0.0.1 hook receiver enforcing a hard execution deadline (default 5s)
 * so slow/incomplete client bodies never block a coding agent.
 */
export function createHookReceiver(
  machine: HookStateMachine,
  token: string,
  port = 0,
  requestTimeoutMs = HOOK_FAIL_OPEN_TIMEOUT_MS,
): Promise<HookReceiver> {
  return new Promise((resolve, reject) => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== "POST" || !safeTokenMatch(req.headers.authorization, `Bearer ${token}`)) {
        res.writeHead(401, { connection: "close" });
        res.end();
        return;
      }
      let finished = false;
      const respond = (payload: { allow: true; status: HookStatus; failOpen: boolean }, forceClose = false) => {
        if (finished || res.writableEnded) return;
        finished = true;
        clearTimeout(deadline);
        res.writeHead(200, {
          "content-type": "application/json",
          ...(forceClose ? { connection: "close" } : {}),
        });
        res.end(JSON.stringify(payload), () => {
          if (forceClose) req.destroy();
        });
      };

      const deadline = setTimeout(() => {
        respond({ allow: true, status: machine.status, failOpen: true }, true);
      }, requestTimeoutMs);
      deadline.unref?.();

      let body = "";
      let bytesRead = 0;
      req.on("data", (chunk: Buffer) => {
        bytesRead += chunk.byteLength;
        if (bytesRead <= 64 * 1024) body += chunk.toString("utf8");
      });
      req.on("error", () => {
        respond({ allow: true, status: machine.status, failOpen: true }, true);
      });
      req.on("end", () => {
        try {
          machine.observe(JSON.parse(body) as HookEvent);
        } catch {
          /* fail-open on malformed JSON */
        }
        respond(machine.hookResponse());
      });
    });

    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address() as { port: number };
      resolve({
        server,
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

export interface HookInstallOptions {
  path: string;
  kind: "claude" | "codex";
  hookCommand: string;
  dryRun?: boolean;
  /** Optional path where the chaining wrapper script for Codex notify will be written. */
  chainScriptPath?: string;
  /** Hard execution deadline in seconds for generated Codex wrapper script (default 5s). */
  timeoutSec?: number;
}

interface HookBackupMeta {
  existed: boolean;
  kind: "claude" | "codex";
  installedAt: string;
  installedSha256: string;
  hookCommand: string;
  originalMode?: number;
  chainScriptPath?: string;
  originalNotifyBlock?: string;
}

function backupPaths(targetPath: string) {
  return {
    backupPath: `${targetPath}.vpad.backup`,
    metaPath: `${targetPath}.vpad.meta.json`,
  };
}

/** Strip TOML `# ...` comment outside double/single quotes. */
function stripTomlComment(line: string): string {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inDouble) {
      escaped = true;
      continue;
    }
    if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === "#" && !inDouble && !inSingle) return line.slice(0, i);
  }
  return line;
}

function parseTomlStringOrArray(rawExpr: string): string[] {
  const cleaned = rawExpr
    .split(/\r?\n/)
    .map((line) => stripTomlComment(line))
    .join("\n")
    .trim()
    .replace(/,\s*\]$/, "]");
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (typeof parsed === "string") return [parsed];
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) return parsed as string[];
  } catch {
    /* fallback below for single-quoted TOML strings */
  }
  const matches = [...cleaned.matchAll(/"((?:\\.|[^"\\])*)"|'([^']*)'/g)];
  return matches.map((m) => (m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2] ?? ""));
}

/**
 * Parse top-level `notify = ...` in TOML (supports single-line, multi-line arrays, inline comments,
 * and CRLF/LF exact character offsets) strictly before the first `[table]` header.
 */
function findTopLevelNotify(toml: string): { start: number; end: number; rawBlock: string; existingCommands: string[] } | null {
  const lineRegex = /[^\r\n]*(?:\r?\n|$)/g;
  let match: RegExpExecArray | null;
  while ((match = lineRegex.exec(toml)) !== null) {
    const fullChunk = match[0];
    if (fullChunk === "") break;
    const lineStart = match.index;
    const lineText = fullChunk.replace(/\r?\n$/, "");
    const lineEnd = lineStart + lineText.length;
    const trimmed = stripTomlComment(lineText).trim();
    if (trimmed.startsWith("[")) break;
    const assign = /^notify\s*=\s*(.+)$/.exec(trimmed);
    if (!assign) continue;

    let rhs = assign[1]!.trim();
    let blockEnd = lineEnd;
    if (rhs.startsWith("[") && !rhs.endsWith("]")) {
      // Multi-line TOML array: consume lines until balanced closing `]` outside quotes.
      let depth = 0;
      let cursor = lineStart + lineText.indexOf("[");
      let inDouble = false;
      let inSingle = false;
      let escaped = false;
      let inComment = false;
      for (; cursor < toml.length; cursor++) {
        const ch = toml[cursor]!;
        if (inComment) {
          if (ch === "\n") inComment = false;
          continue;
        }
        if (escaped) {
          escaped = false;
          continue;
        }
        if (ch === "\\" && inDouble) {
          escaped = true;
          continue;
        }
        if (ch === '"' && !inSingle) inDouble = !inDouble;
        else if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === "#" && !inDouble && !inSingle) inComment = true;
        else if (!inDouble && !inSingle) {
          if (ch === "[") depth += 1;
          else if (ch === "]") {
            depth -= 1;
            if (depth === 0) {
              blockEnd = cursor + 1;
              break;
            }
          }
        }
      }
      rhs = toml.slice(lineStart + lineText.indexOf("["), blockEnd);
    }
    const rawBlock = toml.slice(lineStart, blockEnd);
    return {
      start: lineStart,
      end: blockEnd,
      rawBlock,
      existingCommands: parseTomlStringOrArray(rhs),
    };
  }
  return null;
}

function buildCodexChainScript(existingArgs: string[], hookCommand: string, timeoutSec = 5): string {
  const quote = (arg: string) => `'${arg.replace(/'/g, "'\\''")}'`;
  const innerSteps: string[] = [];
  if (existingArgs.length > 0) {
    innerSteps.push(`${existingArgs.map(quote).join(" ")} "$@" >/dev/null 2>&1 || true`);
  }
  innerSteps.push(`${hookCommand} "$@" >/dev/null 2>&1 || true`);
  // Enforce a single hard deadline over the ENTIRE chain (both existing notify and vpad hook),
  // detach stdio so orphans can never hold Codex's pipe open, terminate child processes, and fail-open exit 0.
  return [
    "#!/bin/sh",
    `# Generated by PokoPop: chains existing Codex notify with a hard ${timeoutSec}s fail-open deadline.`,
    "(",
    ...innerSteps.map((step) => `  ${step}`),
    ") </dev/null >/dev/null 2>&1 &",
    "CHAIN_PID=$!",
    `(sleep ${timeoutSec}; pkill -TERM -P $CHAIN_PID 2>/dev/null || true; kill -TERM $CHAIN_PID 2>/dev/null || true; sleep 1; pkill -KILL -P $CHAIN_PID 2>/dev/null || true; kill -KILL $CHAIN_PID 2>/dev/null || true) </dev/null >/dev/null 2>&1 &`,
    "WATCH_PID=$!",
    "wait $CHAIN_PID 2>/dev/null || true",
    "pkill -TERM -P $WATCH_PID 2>/dev/null || true",
    "kill -TERM $WATCH_PID 2>/dev/null || true",
    "exit 0",
    "",
  ].join("\n");
}

function insertAtTopLevelToml(toml: string, assignmentLine: string): string {
  const firstTableIdx = toml.search(/^\s*\[/m);
  const eol = toml.includes("\r\n") ? "\r\n" : "\n";
  if (firstTableIdx === -1) {
    const trimmed = toml.trimEnd();
    return trimmed ? `${trimmed}${eol}${assignmentLine}${eol}` : `${assignmentLine}${eol}`;
  }
  const head = toml.slice(0, firstTableIdx).trimEnd();
  const tail = toml.slice(firstTableIdx);
  return head ? `${head}${eol}${assignmentLine}${eol}${eol}${tail}` : `${assignmentLine}${eol}${eol}${tail}`;
}

export async function installHook(
  options: HookInstallOptions,
): Promise<{ backupPath: string; changed: boolean; content: string; chainScriptPath?: string }> {
  const { backupPath, metaPath } = backupPaths(options.path);
  const timeoutSec = Math.max(1, Math.floor(options.timeoutSec ?? 5));

  let existed = true;
  let original = "";
  let originalMode: number | undefined;
  try {
    const [raw, info] = await Promise.all([readFile(options.path, "utf8"), stat(options.path)]);
    original = raw;
    originalMode = info.mode & 0o777;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      existed = false;
      original = options.kind === "claude" ? "{}\n" : "";
    } else {
      throw err;
    }
  }

  let content = original;
  let chainScriptPath: string | undefined;
  let chainScriptBody: string | undefined;
  let originalNotifyBlock: string | undefined;

  if (options.kind === "claude") {
    const parsed = (original.trim() ? JSON.parse(original) : {}) as Record<string, unknown>;
    const hooks = (parsed.hooks && typeof parsed.hooks === "object" ? parsed.hooks : {}) as Record<string, unknown>;
    const existing = Array.isArray(hooks.Stop) ? (hooks.Stop as Array<Record<string, unknown>>) : [];
    const alreadyPresent = existing.some((entry) => {
      const inner = Array.isArray(entry.hooks) ? (entry.hooks as Array<Record<string, unknown>>) : [];
      return inner.some((h) => h.command === options.hookCommand);
    });
    if (!alreadyPresent) {
      hooks.Stop = [...existing, { hooks: [{ type: "command", command: options.hookCommand, timeout: timeoutSec }] }];
      parsed.hooks = hooks;
      content = `${JSON.stringify(parsed, null, 2)}\n`;
    }
  } else {
    chainScriptPath = options.chainScriptPath ?? join(dirname(options.path), ".vpad-codex-notify.sh");
    const notifyLine = `notify = ["/bin/sh", ${JSON.stringify(chainScriptPath)}]`;
    const found = findTopLevelNotify(original);
    if (found && found.existingCommands.includes(chainScriptPath)) {
      content = original;
    } else {
      originalNotifyBlock = found?.rawBlock;
      chainScriptBody = buildCodexChainScript(found?.existingCommands ?? [], options.hookCommand, timeoutSec);
      if (found) {
        content = `${original.slice(0, found.start)}${notifyLine}${original.slice(found.end)}`;
      } else {
        content = insertAtTopLevelToml(original, notifyLine);
      }
    }
  }

  if (!options.dryRun) {
    await mkdir(dirname(options.path), { recursive: true });
    let activeMeta = false;
    try {
      await readFile(metaPath, "utf8");
      activeMeta = true;
    } catch {
      activeMeta = false;
    }
    if (!activeMeta) {
      const meta: HookBackupMeta = {
        existed,
        kind: options.kind,
        installedAt: new Date().toISOString(),
        installedSha256: sha256Hex(content),
        hookCommand: options.hookCommand,
        ...(originalMode !== undefined ? { originalMode } : {}),
        ...(chainScriptPath ? { chainScriptPath } : {}),
        ...(originalNotifyBlock !== undefined ? { originalNotifyBlock } : {}),
      };
      if (existed) {
        await writeFileAtomic(backupPath, original, originalMode);
      }
      await writeFileAtomic(metaPath, JSON.stringify(meta, null, 2) + "\n", 0o600);
    }
    if (chainScriptPath && chainScriptBody) {
      await writeFileAtomic(chainScriptPath, chainScriptBody, 0o755);
    }
    await writeFileAtomic(options.path, content, originalMode);
  }

  return {
    backupPath,
    changed: content !== original,
    content,
    ...(chainScriptPath ? { chainScriptPath } : {}),
  };
}

export async function uninstallHook(targetPath: string): Promise<void> {
  const { backupPath, metaPath } = backupPaths(targetPath);
  const meta = JSON.parse(await readFile(metaPath, "utf8")) as HookBackupMeta;
  let current = "";
  let currentExists = true;
  try {
    current = await readFile(targetPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") currentExists = false;
    else throw err;
  }

  const unchangedSinceInstall = currentExists && sha256Hex(current) === meta.installedSha256;
  if (unchangedSinceInstall) {
    if (meta.existed) {
      const backupContent = await readFile(backupPath, "utf8");
      await writeFileAtomic(targetPath, backupContent, meta.originalMode);
    } else {
      await rm(targetPath, { force: true });
    }
  } else if (currentExists) {
    // User modified config after install: perform surgical removal of ONLY vpad's hook entry to preserve newer user edits.
    if (meta.kind === "claude") {
      const parsed = JSON.parse(current) as Record<string, unknown>;
      if (parsed.hooks && typeof parsed.hooks === "object") {
        const hooks = parsed.hooks as Record<string, unknown>;
        if (Array.isArray(hooks.Stop)) {
          const filtered = (hooks.Stop as Array<Record<string, unknown>>).filter((entry) => {
            const inner = Array.isArray(entry.hooks) ? (entry.hooks as Array<Record<string, unknown>>) : [];
            return !inner.some((h) => h.command === meta.hookCommand);
          });
          if (filtered.length > 0) hooks.Stop = filtered;
          else delete hooks.Stop;
        }
        if (Object.keys(hooks).length === 0) delete parsed.hooks;
      }
      await writeFileAtomic(targetPath, `${JSON.stringify(parsed, null, 2)}\n`, meta.originalMode);
    } else if (meta.chainScriptPath) {
      const found = findTopLevelNotify(current);
      if (found && found.existingCommands.includes(meta.chainScriptPath)) {
        const updated =
          meta.originalNotifyBlock !== undefined
            ? `${current.slice(0, found.start)}${meta.originalNotifyBlock}${current.slice(found.end)}`
            : `${current.slice(0, found.start)}${current.slice(found.end).replace(/^\r?\n/, "")}`;
        await writeFileAtomic(targetPath, updated, meta.originalMode);
      }
    }
  }

  await rm(backupPath, { force: true });
  if (meta.chainScriptPath) {
    await rm(meta.chainScriptPath, { force: true });
  }
  await rm(metaPath, { force: true });
}
