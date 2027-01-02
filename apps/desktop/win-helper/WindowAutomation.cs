using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;

namespace PokoPop.WinHelper
{
    // A resolved target stays local to a single helper operation. Never treat a
    // display name, a matching title alone, or the current foreground as a target.
    internal sealed class WindowAutomation
    {
        private static readonly HashSet<string> Allowed = new HashSet<string>(StringComparer.Ordinal)
        {
            "antigravity.exe", "codex.exe", "chatgpt.exe", "claude.exe", "cursor.exe", "code.exe",
            "doubao.exe", "workbuddy.exe", "gemini.exe", "windowsterminal.exe", "pwsh.exe", "powershell.exe", "cmd.exe"
        };

        internal readonly int Pid;
        internal readonly string Image;
        internal readonly string Title;
        internal readonly IntPtr Handle;
        internal bool IsTerminal => Image == "windowsterminal.exe" || Image == "pwsh.exe"
            || Image == "powershell.exe" || Image == "cmd.exe";

        private WindowAutomation(IntPtr handle, int pid, string image, string title)
        {
            Handle = handle;
            Pid = pid;
            Image = image;
            Title = title;
        }

        private static string AllowedImage(int pid)
        {
            try
            {
                using (var process = Process.GetProcessById(pid))
                {
                    if (!Allowed.Contains(process.ProcessName.ToLowerInvariant() + ".exe")) return null;
                    var image = Path.GetFileName(process.MainModule.FileName).ToLowerInvariant();
                    return Allowed.Contains(image) ? image : null;
                }
            }
            catch { return null; }
        }

        private static string WindowTitle(IntPtr hwnd)
        {
            int length = GetWindowTextLength(hwnd);
            // Never route on an empty or truncated title. Detect a change during the read.
            if (length <= 0 || length > 8192) return null;
            var buffer = new StringBuilder(length + 2);
            return GetWindowText(hwnd, buffer, buffer.Capacity) == length ? buffer.ToString() : null;
        }

        private static bool IsTargetWindow(IntPtr hwnd)
        {
            return IsWindowVisible(hwnd) && IsWindowEnabled(hwnd) && GetWindow(hwnd, 4 /* GW_OWNER */) == IntPtr.Zero;
        }

        private static List<WindowAutomation> Enumerate(int requestedPid)
        {
            var windows = new List<WindowAutomation>();
            if (!EnumWindows((hwnd, unused) =>
            {
                uint rawPid;
                if (GetWindowThreadProcessId(hwnd, out rawPid) == 0 || rawPid == 0 || rawPid > Int32.MaxValue) return true;
                int pid = (int)rawPid;
                if ((requestedPid != 0 && pid != requestedPid) || !IsTargetWindow(hwnd)) return true;
                string image = AllowedImage(pid);
                if (image == null) return true;
                string title = WindowTitle(hwnd);
                if (!String.IsNullOrWhiteSpace(title)) windows.Add(new WindowAutomation(hwnd, pid, image, title));
                return true;
            }, IntPtr.Zero)) windows.Clear();
            return windows;
        }

        internal static WindowAutomation Resolve(int pid, string bundleId, string windowTitle)
        {
            if (pid <= 0 || String.IsNullOrWhiteSpace(windowTitle) || String.IsNullOrEmpty(bundleId)) return null;
            WindowAutomation found = null;
            foreach (var window in Enumerate(pid))
            {
                if (bundleId != "win:" + window.Image || windowTitle != window.Title) continue;
                if (found != null) return null;
                found = window;
            }
            return found;
        }

        internal static List<Dictionary<string, object>> ListAllowedWindows()
        {
            var result = new List<Dictionary<string, object>>();
            var windows = Enumerate(0);
            foreach (var window in windows)
            {
                // Two identical titles in one process cannot be addressed uniquely over this contract.
                if (windows.Exists(other => other != window && other.Pid == window.Pid && other.Title == window.Title)) continue;
                var item = new Dictionary<string, object>
                {
                    { "pid", window.Pid }, { "process", "win:" + window.Image }, { "title", window.Title }
                };
                if (!window.IsTerminal && !IsIconic(window.Handle)) ButtonMatcher.Describe(window, item);
                if (window.IsCurrent()) result.Add(item);
            }
            return result;
        }

        private bool IsCurrent()
        {
            uint current;
            return GetWindowThreadProcessId(Handle, out current) != 0 && current == (uint)Pid
                && IsTargetWindow(Handle) && AllowedImage(Pid) == Image && WindowTitle(Handle) == Title;
        }

        internal bool IsForeground()
        {
            return IsCurrent() && !IsIconic(Handle) && GetForegroundWindow() == Handle;
        }

        internal bool Focus()
        {
            if (!IsCurrent()) return false;
            if (IsForeground()) return true;
            if (IsIconic(Handle)) ShowWindowAsync(Handle, 9 /* SW_RESTORE */);
            SetForegroundWindow(Handle);
            if (!IsForeground())
            {
                uint fgPid;
                IntPtr fg = GetForegroundWindow();
                uint fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
                uint curThread = GetCurrentThreadId();
                bool attached = fgThread != 0 && fgThread != curThread && AttachThreadInput(curThread, fgThread, true);
                try
                {
                    BringWindowToTop(Handle);
                    SetForegroundWindow(Handle);
                }
                finally
                {
                    if (attached) AttachThreadInput(curThread, fgThread, false);
                }
            }
            for (int attempt = 0; attempt < 6; attempt++)
            {
                if (IsForeground()) return true;
                Thread.Sleep(40);
            }
            return IsForeground();
        }

        internal AutomationElement Root()
        {
            if (!IsCurrent() || IsIconic(Handle)) return null;
            var root = AutomationElement.FromHandle(Handle);
            return root != null && root.Current.ProcessId == Pid && root.Current.IsEnabled && !root.Current.IsOffscreen ? root : null;
        }

        internal bool Contains(AutomationElement element)
        {
            // Child controls may be virtual UIA nodes with no Win32 handle.
            var root = Root();
            if (root == null) return false;
            for (int depth = 0; element != null && depth < 64; depth++)
            {
                if (Automation.Compare(root, element)) return true;
                element = TreeWalker.RawViewWalker.GetParent(element);
            }
            return false;
        }

        internal AutomationElement EditableFocus()
        {
            try
            {
                if (!IsForeground()) return null;
                var focus = AutomationElement.FocusedElement;
                if (focus == null || focus.Current.ProcessId != Pid || !focus.Current.HasKeyboardFocus
                    || !focus.Current.IsEnabled || focus.Current.IsOffscreen || focus.Current.IsPassword
                    || !Contains(focus)) return null;
                var type = focus.Current.ControlType;
                if (type != ControlType.Edit && type != ControlType.Document && !(IsTerminal && type == ControlType.Text)) return null;
                if (!IsTerminal)
                {
                    object pattern;
                    if (focus.TryGetCurrentPattern(ValuePattern.Pattern, out pattern))
                    {
                        if (((ValuePattern)pattern).Current.IsReadOnly) return null;
                    }
                    else
                    {
                        if (!focus.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return null;
                        var readOnly = ((TextPattern)pattern).DocumentRange.GetAttributeValue(TextPattern.IsReadOnlyAttribute);
                        if (!Object.Equals(readOnly, false)) return null;
                    }
                }
                return IsForeground() && focus.Current.HasKeyboardFocus ? focus : null;
            }
            catch { return null; }
        }

        internal bool SameEditableFocus(AutomationElement original)
        {
            var current = EditableFocus();
            return current != null && Automation.Compare(original, current) && IsForeground();
        }

        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool BringWindowToTop(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("user32.dll")] private static extern bool ShowWindowAsync(IntPtr hwnd, int command);
        [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr hwnd, uint command);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowTextLength(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int max);
        private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr param);
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr param);
    }
}
