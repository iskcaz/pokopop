import { execFile, spawn } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { PendingApproval, TaskAction, TaskStatus } from "@vpad/protocol";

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

export interface InjectionRequest {
  appName: string;
  bundleId?: string;
  windowTitle?: string;
  sessionTitle?: string;
  text: string;
  autoSubmit: boolean;
}

export interface KeyActionRequest {
  appName: string;
  bundleId?: string;
  windowTitle?: string;
  sessionTitle?: string;
  action: TaskAction["action"];
}

export interface FocusWindowRequest {
  appName: string;
  bundleId?: string;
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

  constructor(private readonly executable = fileURLToPath(new URL("../mac-helper/vpad-mac-helper", import.meta.url))) {}

  get lastHealthError(): string | undefined {
    return this.healthError;
  }

  async health(): Promise<InjectorHealth> {
    try {
      await access(this.executable, constants.X_OK);
      const { stdout } = await promisify(execFile)(this.executable, ["check-health"], {
        encoding: "utf8", timeout: 3_000, maxBuffer: 4096,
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
      const child = spawn(this.executable, args, { stdio: ["pipe", "pipe", "ignore"] });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        this.healthError = error.code ?? "HELPER_SPAWN_FAILED";
        resolve(fallback ?? ({ ok: false, reasonCode: "INJECT_FAILED" } as T));
      });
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
    return this.runHelper<RunningAppWindow[]>(["list-windows"], undefined, []);
  }

  async focusWindow(target: FocusWindowRequest): Promise<InjectionResult> {
    return this.runHelper<InjectionResult>(["focus-window"], target);
  }

  async inject(request: InjectionRequest): Promise<InjectionResult> {
    return this.runHelper<InjectionResult>(["inject-text"], request);
  }

  async sendAction(request: KeyActionRequest): Promise<InjectionResult> {
    return this.runHelper<InjectionResult>(["send-action"], request);
  }
}
