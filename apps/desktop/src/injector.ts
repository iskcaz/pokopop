import { execFile, spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { pendingApprovalSchema, type PendingApproval, type TaskAction, type TaskStatus } from "@vpad/protocol";

export type InjectionFailure =
  | "NOT_WHITELISTED"
  | "NOT_EDITABLE_FOCUS"
  | "SECURE_INPUT_ACTIVE"
  | "TARGET_NOT_FOUND"
  | "INJECT_FAILED";

export interface RunningAppWindow {
  appName: string;
  bundleId: string;
  pid?: number;
  windowTitles: string[];
  sessions?: string[];
  observedStatus?: TaskStatus;
  pendingApproval?: PendingApproval;
}

export interface InjectionRequest extends FocusWindowRequest {
  text: string;
  autoSubmit: boolean;
}

export interface KeyActionRequest extends FocusWindowRequest {
  action: TaskAction["action"];
}

export interface FocusWindowRequest {
  appName: string;
  bundleId?: string;
  /** OS process id used by the Windows helper to re-validate the target window. */
  pid?: number;
  windowTitle?: string;
  sessionTitle?: string;
}

export interface InjectionResult {
  ok: boolean;
  reasonCode?: "OK" | InjectionFailure;
  detail?: string;
}

export interface InjectorHealth {
  helperReady: boolean;
  accessibilityGranted: boolean | null;
  error?: string;
}

export interface DesktopInjector {
  health?(): Promise<InjectorHealth>;
  listWindows(): Promise<RunningAppWindow[]>;
  focusWindow(target: FocusWindowRequest): Promise<InjectionResult>;
  inject(request: InjectionRequest): Promise<InjectionResult>;
  sendAction(request: KeyActionRequest): Promise<InjectionResult>;
}

export class MockDesktopInjector implements DesktopInjector {
  healthState: InjectorHealth = { helperReady: true, accessibilityGranted: true };
  mode: "ok" | "secure" | "not-editable" | "missing" = "ok";
  windows: RunningAppWindow[] = [];
  last?: InjectionRequest;
  lastFocus?: FocusWindowRequest;
  lastAction?: KeyActionRequest;
  inFlight = 0;
  maxObservedConcurrency = 0;
  delayMs = 0;

  async health(): Promise<InjectorHealth> {
    return { ...this.healthState };
  }

  async listWindows(): Promise<RunningAppWindow[]> {
    return this.windows;
  }

  async focusWindow(target: FocusWindowRequest): Promise<InjectionResult> {
    this.lastFocus = target;
    if (this.mode === "missing") return { ok: false, reasonCode: "TARGET_NOT_FOUND" };
    return { ok: true, reasonCode: "OK" };
  }

  async inject(request: InjectionRequest): Promise<InjectionResult> {
    this.inFlight += 1;
    if (this.inFlight > this.maxObservedConcurrency) {
      this.maxObservedConcurrency = this.inFlight;
    }
    try {
      if (this.delayMs > 0) await new Promise((r) => setTimeout(r, this.delayMs));
      this.last = request;
      if (this.mode === "secure") return { ok: false, reasonCode: "SECURE_INPUT_ACTIVE" };
      if (this.mode === "not-editable") return { ok: false, reasonCode: "NOT_EDITABLE_FOCUS" };
      if (this.mode === "missing") return { ok: false, reasonCode: "TARGET_NOT_FOUND" };
      return { ok: true, reasonCode: "OK" };
    } finally {
      this.inFlight -= 1;
    }
  }

  async sendAction(request: KeyActionRequest): Promise<InjectionResult> {
    this.lastAction = request;
    if (this.mode === "secure") return { ok: false, reasonCode: "SECURE_INPUT_ACTIVE" };
    if (this.mode === "missing") return { ok: false, reasonCode: "TARGET_NOT_FOUND" };
    return { ok: true, reasonCode: "OK" };
  }
}

export class ProcessDesktopInjector implements DesktopInjector {
  private healthError: string | undefined;

  constructor(private readonly executable = defaultHelperExecutable()) {}

  get lastHealthError(): string | undefined {
    return this.healthError;
  }

  async health(): Promise<InjectorHealth> {
    try {
      await access(this.executable, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      const { stdout } = await promisify(execFile)(this.executable, ["check-health"], {
        encoding: "utf8", timeout: 3_000, maxBuffer: 4096,
        windowsHide: process.platform === "win32",
      });
      const result = JSON.parse(stdout);
      if (result?.ok === true && typeof result.accessibilityGranted === "boolean") {
        this.healthError = undefined;
        return { helperReady: true, accessibilityGranted: result.accessibilityGranted };
      }
      this.healthError = "INVALID_HEALTH_RESPONSE";
    } catch (error) {
      // Never expose helper output, command arguments or filesystem paths.
      const code = (error as NodeJS.ErrnoException).code;
      this.healthError = typeof code === "string" ? code : "HELPER_CHECK_FAILED";
    }
    return { helperReady: false, accessibilityGranted: null, error: this.healthError };
  }

  private async runHelper<T>(args: string[], stdinPayload?: unknown, fallback?: T): Promise<T> {
    return await new Promise<T>((resolve) => {
      const child = spawn(this.executable, args, {
        stdio: ["pipe", "pipe", "ignore"],
        windowsHide: process.platform === "win32",
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      const fail = (error: NodeJS.ErrnoException) => {
        this.healthError = error.code ?? "HELPER_SPAWN_FAILED";
        resolve(fallback ?? ({ ok: false, reasonCode: "INJECT_FAILED" } as T));
      };
      child.on("error", fail);
      // The helper can exit before it consumes stdin. The pipe then emits a
      // separate EPIPE error, even if the child already emitted an error.
      child.stdin.on("error", fail);
      child.on("close", () => {
        try {
          resolve(JSON.parse(output) as T);
        } catch {
          resolve(fallback ?? ({ ok: false, reasonCode: "INJECT_FAILED" } as T));
        }
      });
      if (stdinPayload !== undefined) {
        child.stdin.end(JSON.stringify(stdinPayload));
      } else {
        child.stdin.end();
      }
    });
  }

  async listWindows(): Promise<RunningAppWindow[]> {
    const windows = await this.runHelper<unknown>(["list-windows"], undefined, []);
    if (!Array.isArray(windows)) return [];
    return windows.flatMap((value): RunningAppWindow[] => {
      if (!value || typeof value !== "object") return [];
      const raw = value as Record<string, unknown>;

      // Never accept the macOS display-name fallback as a Windows process.
      if (process.platform === "win32" || "process" in raw) {
        if (typeof raw.process !== "string" || !validWindowsPid(raw.pid) || !validWindowsTitle(raw.title)) return [];
        const appName = windowsAppName(raw.process);
        if (!appName) return [];
        const win: RunningAppWindow = { appName, bundleId: raw.process.toLowerCase(), pid: raw.pid, windowTitles: [raw.title] };
        if (raw.observedStatus === "idle" || raw.observedStatus === "busy" || raw.observedStatus === "waiting") {
          win.observedStatus = raw.observedStatus;
        }
        if (win.observedStatus === "waiting") {
          const prompt = pendingApprovalSchema.safeParse(raw.pendingApproval);
          if (prompt.success) {
            const { approveLabel, rejectLabel } = prompt.data;
            if (approveLabel?.trim() && rejectLabel?.trim() && approveLabel.trim() !== rejectLabel.trim()) {
              win.pendingApproval = { approveLabel, rejectLabel };
            }
          }
        }
        return [win];
      }

      // Preserve the macOS helper's existing response contract, while
      // defensively dropping malformed optional PIDs from either platform.
      if (typeof raw.appName !== "string" || typeof raw.bundleId !== "string" || /^win:/i.test(raw.bundleId)
        || !Array.isArray(raw.windowTitles)
        || !raw.windowTitles.every(title => typeof title === "string")) return [];
      if (raw.pid !== undefined && (!Number.isSafeInteger(raw.pid) || Number(raw.pid) <= 0)) return [];
      return [{
        appName: raw.appName,
        bundleId: raw.bundleId,
        ...(raw.pid !== undefined ? { pid: Number(raw.pid) } : {}),
        windowTitles: raw.windowTitles as string[],
        ...(Array.isArray(raw.sessions) && raw.sessions.every(session => typeof session === "string")
          ? { sessions: raw.sessions as string[] } : {}),
        ...(raw.observedStatus === "idle" || raw.observedStatus === "busy" || raw.observedStatus === "waiting"
          ? { observedStatus: raw.observedStatus } : {}),
        ...(raw.pendingApproval && typeof raw.pendingApproval === "object"
          ? { pendingApproval: raw.pendingApproval as PendingApproval } : {}),
      }];
    });
  }

  private async runTarget(command: string, target: FocusWindowRequest): Promise<InjectionResult> {
    if (process.platform === "win32") {
      if (!target.bundleId || windowsAppName(target.bundleId) !== target.appName) {
        return { ok: false, reasonCode: "NOT_WHITELISTED" };
      }
      if (!validWindowsPid(target.pid) || !validWindowsTitle(target.windowTitle) || target.sessionTitle !== undefined) {
        return { ok: false, reasonCode: "TARGET_NOT_FOUND" };
      }
    }
    return this.runHelper<InjectionResult>([command], target);
  }

  async focusWindow(target: FocusWindowRequest): Promise<InjectionResult> {
    return this.runTarget("focus-window", target);
  }

  async inject(request: InjectionRequest): Promise<InjectionResult> {
    return this.runTarget("inject-text", request);
  }

  async sendAction(request: KeyActionRequest): Promise<InjectionResult> {
    return this.runTarget("send-action", request);
  }
}

const WINDOWS_APP_NAMES: Record<string, string> = {
  "antigravity.exe": "Antigravity",
  "codex.exe": "Codex",
  "chatgpt.exe": "ChatGPT",
  "claude.exe": "Claude",
  "cursor.exe": "Cursor",
  "code.exe": "Visual Studio Code",
  "doubao.exe": "Doubao",
  "workbuddy.exe": "WorkBuddy",
  "gemini.exe": "Gemini",
  "windowsterminal.exe": "Windows Terminal",
  "pwsh.exe": "PowerShell",
  "powershell.exe": "PowerShell",
  "cmd.exe": "Command Prompt",
};

function windowsAppName(bundleId: string): string | undefined {
  const image = /^win:([a-z0-9_-]+\.exe)$/i.exec(bundleId)?.[1]?.toLowerCase();
  return image ? WINDOWS_APP_NAMES[image] : undefined;
}

function validWindowsPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0x7fffffff;
}

function validWindowsTitle(value: unknown): value is string {
  return typeof value === "string" && value.length <= 8192 && value.trim().length > 0 && !value.includes("\0");
}

function defaultHelperExecutable(): string {
  if (process.platform === "win32") {
    return process.env.VPAD_HELPER_BIN || fileURLToPath(new URL("../win-helper/vpad-win-helper.exe", import.meta.url));
  }
  return fileURLToPath(new URL("../mac-helper/vpad-mac-helper", import.meta.url));
}
