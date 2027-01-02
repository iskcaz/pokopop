using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;

namespace PokoPop.WinHelper
{
    internal static class Program
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        private static void Write(object value)
        {
            Console.WriteLine(Json.Serialize(value));
            Console.Out.Flush();
        }

        private static void Fail(string code, string detail)
        {
            Write(new { ok = false, reasonCode = code, detail });
        }

        private static void Ok() => Write(new { ok = true, reasonCode = "OK" });

        private static Dictionary<string, object> ReadPayload()
        {
            var line = Console.ReadLine();
            if (String.IsNullOrWhiteSpace(line) || line.Length > 128 * 1024) return null;
            return Json.DeserializeObject(line) as Dictionary<string, object>;
        }

        [STAThread]
        public static void Main(string[] args)
        {
            try
            {
                // The packaged helper uses redirected pipes with no console. Setting
                // the global console code page can fail on a detached Windows process.
                var utf8 = new UTF8Encoding(false);
                Console.SetIn(new StreamReader(Console.OpenStandardInput(), utf8, false));
                Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), utf8) { AutoFlush = true });
                string command = args.Length == 1 ? args[0] : "";
                switch (command)
                {
                    case "check-health":
                        bool ready = AutomationElement.RootElement != null && NativeInput.ValidLayout;
                        Write(new { ok = true, accessibilityGranted = ready, zeroScreenCapture = true });
                        break;
                    case "list-windows":
                        Write(WindowAutomation.ListAllowedWindows());
                        break;
                    case "focus-window":
                    case "inject-text":
                    case "send-action":
                        HandleTarget(command, ReadPayload());
                        break;
                    case "prompt-pairing":
                        PromptPairing(ReadPayload());
                        break;
                    case "self-test-matcher":
                        Write(ButtonMatcher.SelfTest());
                        break;
                    default:
                        Fail("INJECT_FAILED", "unknown command");
                        break;
                }
            }
            catch
            {
                // Never echo exception details, UIA text, clipboard data, or the pairing request.
                try { Fail("INJECT_FAILED", "helper operation failed"); } catch { }
            }
        }

        private static string Value(Dictionary<string, object> payload, string key)
        {
            object value;
            return payload != null && payload.TryGetValue(key, out value) ? value as string : null;
        }

        private static void HandleTarget(string command, Dictionary<string, object> payload)
        {
            object rawPid;
            if (payload == null || !payload.TryGetValue("pid", out rawPid) || !(rawPid is int)
                || payload.ContainsKey("sessionTitle"))
            {
                Fail("TARGET_NOT_FOUND", "invalid target");
                return;
            }
            var window = WindowAutomation.Resolve((int)rawPid, Value(payload, "bundleId"), Value(payload, "windowTitle"));
            if (window == null)
            {
                Fail("TARGET_NOT_FOUND", "target window not uniquely identified");
                return;
            }
            if (command == "focus-window")
            {
                if (window.Focus()) Ok();
                else Fail("TARGET_NOT_FOUND", "cannot activate target");
                return;
            }
            if (!window.Focus() || !window.IsForeground())
            {
                Fail("TARGET_NOT_FOUND", "cannot activate target");
                return;
            }
            if (command == "inject-text")
            {
                object submit;
                bool requested = payload.TryGetValue("autoSubmit", out submit) && Object.Equals(submit, true);
                InjectText(window, Value(payload, "text"), requested && !window.IsTerminal);
            }
            else SendAction(window, Value(payload, "action"));
        }

        private static bool SingleLine(string text)
        {
            foreach (char c in text)
                if (Char.IsControl(c) || c == '\u2028' || c == '\u2029') return false;
            return true;
        }

        private static void InjectText(WindowAutomation window, string text, bool autoSubmit)
        {
            if (String.IsNullOrEmpty(text) || text.IndexOf('\0') >= 0 || (window.IsTerminal && !SingleLine(text)))
            {
                Fail("INJECT_FAILED", "invalid input for this target");
                return;
            }
            var focus = window.EditableFocus();
            if (focus == null)
            {
                Fail("NOT_EDITABLE_FOCUS", "cannot verify editable input");
                return;
            }
            var guard = ClipboardGuard.Create();
            if (guard == null)
            {
                Fail("INJECT_FAILED", "clipboard backup failed");
                return;
            }
            bool delivered;
            using (guard)
            {
                delivered = guard.WriteConcealedText(text) && window.SameEditableFocus(focus)
                    && guard.IsCurrent && NativeInput.SendCtrlV();
                if (delivered)
                {
                    // Keep the concealed clipboard alive while the destination handles paste.
                    Thread.Sleep(250);
                    if (autoSubmit)
                        delivered = ButtonMatcher.NoApproval(window) && window.SameEditableFocus(focus)
                            && guard.IsCurrent && NativeInput.SendEnter();
                }
            }
            if (!delivered || !guard.Restored) Fail("INJECT_FAILED", "delivery or clipboard restore failed");
            else Ok();
        }

        private static void SendAction(WindowAutomation window, string action)
        {
            // Raw terminals allow only a single-line paste. No command keys or approvals.
            if (window.IsTerminal)
            {
                Fail("NOT_WHITELISTED", "terminal actions disabled");
                return;
            }
            if (action == "approve" || action == "reject" || action == "interrupt")
            {
                if (ButtonMatcher.Invoke(window, action)) Ok();
                else Fail("TARGET_NOT_FOUND", "no verified active control");
                return;
            }
            if (action != "enter" && action != "new_chat")
            {
                Fail("INJECT_FAILED", "unsupported control action");
                return;
            }
            if (!ButtonMatcher.NoApproval(window) || window.EditableFocus() == null || !window.IsForeground())
            {
                Fail("NOT_EDITABLE_FOCUS", "keyboard action unavailable");
                return;
            }
            if (action == "enter" ? NativeInput.SendEnter() : NativeInput.SendCtrlN()) Ok();
            else Fail("INJECT_FAILED", "keyboard action failed");
        }

        private static void PromptPairing(Dictionary<string, object> payload)
        {
            string code = Value(payload, "code");
            bool accepted = code != null && code.Length == 6 && Array.TrueForAll(code.ToCharArray(), c => c >= '0' && c <= '9')
                && PairingDialog.Show(code, Value(payload, "deviceName"));
            Write(new { ok = true, accepted });
        }
    }
}
