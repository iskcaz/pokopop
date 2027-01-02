using System;
using System.Collections.Generic;
using System.Windows.Automation;

namespace PokoPop.WinHelper
{
    internal static class ButtonMatcher
    {
        // No substring matches, generic Yes/No dialogs or persistent grants.
        private static readonly HashSet<string> ApproveNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "允许", "允许一次", "本次允许", "批准", "同意", "确认执行", "继续执行", "Allow", "Allow once", "Approve", "Proceed"
        };
        private static readonly HashSet<string> RejectNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "拒绝", "不允许", "驳回", "拒绝全部", "Reject", "Reject all", "Deny", "Decline"
        };
        private static readonly HashSet<string> StopNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "停止", "停止生成", "停止回答", "停止输出", "停止回复", "停止 (Esc)", "Stop", "Stop generating",
            "Stop response", "Stop streaming", "Stop (Esc)", "Interrupt", "取消 (⌃C)", "Cancel (⌃C)",
            "取消 (Ctrl+C)", "Cancel (Ctrl+C)"
        };

        private static bool IsStop(string image, string name)
        {
            if (image == "antigravity.exe" && (name == "取消任务" || name == "终止任务")) return false;
            return StopNames.Contains(name);
        }

        private sealed class Button
        {
            internal AutomationElement Element;
            internal string Name;
        }

        private sealed class Controls
        {
            internal Button Approve;
            internal Button Reject;
            internal Button Stop;
            internal bool Paired;
        }

        private static bool IsAvailable(WindowAutomation window, AutomationElement element, string name)
        {
            object pattern;
            return element.Current.ProcessId == window.Pid && element.Current.ControlType == ControlType.Button
                && element.Current.IsEnabled && !element.Current.IsOffscreen && !element.Current.IsPassword
                && element.Current.Name.Trim() == name && element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern);
        }

        private static bool SameGroup(WindowAutomation window, Button approve, Button reject)
        {
            if (approve == null || reject == null || Automation.Compare(approve.Element, reject.Element)) return false;
            var parent = TreeWalker.ControlViewWalker.GetParent(approve.Element);
            var other = TreeWalker.ControlViewWalker.GetParent(reject.Element);
            return parent != null && other != null && Automation.Compare(parent, other)
                && parent.Current.ProcessId == window.Pid && parent.Current.IsEnabled && !parent.Current.IsOffscreen
                && window.Contains(parent);
        }

        private static Controls Scan(WindowAutomation window)
        {
            var root = window.Root();
            if (root == null || window.IsTerminal) return null;
            var buttons = root.FindAll(TreeScope.Descendants,
                new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button));
            // A partial scan cannot prove uniqueness.
            if (buttons.Count > 2000) return null;
            var controls = new Controls();
            bool ambiguousPair = false, ambiguousStop = false;
            for (int i = 0; i < buttons.Count; i++)
            {
                var element = buttons[i];
                string name = element.Current.Name.Trim();
                bool approve = ApproveNames.Contains(name), reject = RejectNames.Contains(name);
                if (!approve && !reject && !IsStop(window.Image, name)) continue;
                if (!IsAvailable(window, element, name)) continue;
                var button = new Button { Element = element, Name = name };
                if (approve)
                {
                    if (controls.Approve != null) ambiguousPair = true;
                    controls.Approve = button;
                }
                else if (reject)
                {
                    if (controls.Reject != null) ambiguousPair = true;
                    controls.Reject = button;
                }
                else
                {
                    if (controls.Stop != null) ambiguousStop = true;
                    controls.Stop = button;
                }
            }
            controls.Paired = !ambiguousPair && SameGroup(window, controls.Approve, controls.Reject);
            // Do not interpret an approval or a partially loaded prompt as an interruption.
            if (ambiguousStop || controls.Approve != null || controls.Reject != null) controls.Stop = null;
            return controls;
        }

        internal static void Describe(WindowAutomation window, Dictionary<string, object> item)
        {
            try
            {
                var controls = Scan(window);
                if (controls == null) return;
                if (controls.Paired)
                {
                    item["observedStatus"] = "waiting";
                    item["pendingApproval"] = new { approveLabel = controls.Approve.Name, rejectLabel = controls.Reject.Name };
                }
                else item["observedStatus"] = controls.Stop == null ? "idle" : "busy";
            }
            catch { /* A disappearing UIA node must not suppress the entire window list. */ }
        }

        internal static bool NoApproval(WindowAutomation window)
        {
            try
            {
                var controls = Scan(window);
                return controls != null && controls.Approve == null && controls.Reject == null;
            }
            catch { return false; }
        }

        internal static bool Invoke(WindowAutomation window, string action)
        {
            try
            {
                if (!window.IsForeground()) return false;
                var controls = Scan(window);
                if (controls == null) return false;
                Button target;
                if (action == "approve" || action == "reject")
                {
                    if (!controls.Paired || !SameGroup(window, controls.Approve, controls.Reject)
                        || !IsAvailable(window, controls.Approve.Element, controls.Approve.Name)
                        || !IsAvailable(window, controls.Reject.Element, controls.Reject.Name)) return false;
                    target = action == "approve" ? controls.Approve : controls.Reject;
                }
                else if (action == "interrupt" && controls.Stop != null) target = controls.Stop;
                else return false;

                object pattern;
                if (!window.Contains(target.Element) || !IsAvailable(window, target.Element, target.Name)
                    || !target.Element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)
                    || !window.IsForeground()) return false;
                ((InvokePattern)pattern).Invoke();
                return true;
            }
            catch { return false; }
        }

        internal static object SelfTest()
        {
            bool approvalPair = ApproveNames.Contains("允许") && ApproveNames.Contains("Allow once")
                && RejectNames.Contains("拒绝") && !ApproveNames.Contains("Yes") && !RejectNames.Contains("Cancel");
            bool antigravityBackgroundExcluded = !IsStop("antigravity.exe", "取消任务") && !IsStop("antigravity.exe", "终止任务")
                && !IsStop("antigravity.exe", "Stop task") && !IsStop("antigravity.exe", "Cancel")
                && IsStop("antigravity.exe", "取消 (⌃C)") && IsStop("antigravity.exe", "Cancel (Ctrl+C)");
            return new { ok = approvalPair && antigravityBackgroundExcluded && NativeInput.ValidLayout,
                approvalPair, antigravityBackgroundExcluded, zeroScreenCapture = true };
        }
    }
}
