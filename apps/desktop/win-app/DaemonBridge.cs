using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace PokoPop.WinApp
{
    // All state transitions and writes run on the Forms thread. One background
    // reader posts complete lines and then EOF, in order, for this child only.
    internal sealed class DaemonBridge : IDisposable
    {
        private static readonly Encoding Utf8 = new UTF8Encoding(false);
        private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 1024 * 1024 };
        private readonly System.Windows.Forms.Timer restartDeadline = new System.Windows.Forms.Timer { Interval = 4000 };
        private Process child;
        private JobObject job;
        private StreamWriter input;
        private bool restart, disposed;

        internal event Action<IDictionary<string, object>> State;
        internal event Action<string, string, string, int> Prompt;
        internal event Action<string> CancelPrompt;
        internal event Action<string, string> Qr;
        internal event Action<string> Notice;
        internal event Action<bool> Stopped;

        internal static string Field(IDictionary<string, object> data, string key)
        {
            object value;
            return data != null && data.TryGetValue(key, out value) ? value as string ?? "" : "";
        }

        internal DaemonBridge()
        {
            restartDeadline.Tick += delegate {
                if (restart && !disposed && child != null) FinishChild();
            };
        }

        internal void Start()
        {
            if (disposed || child != null) return;
            var ui = SynchronizationContext.Current;
            var root = AppDomain.CurrentDomain.BaseDirectory;
            var script = Path.Combine(root, "app", "scripts", "start-desktop.mjs");
            var info = new ProcessStartInfo
            {
                FileName = Path.Combine(root, "node.exe"),
                Arguments = "\"" + script + "\" --ipc-stdio",
                WorkingDirectory = root,
                CreateNoWindow = true, UseShellExecute = false,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Utf8, StandardErrorEncoding = Utf8
            };
            info.EnvironmentVariables["VPAD_HELPER_BIN"] = Path.Combine(root, "vpad-win-helper.exe");
            // Do not inherit debug options that could log or persist the IPC stream.
            info.EnvironmentVariables.Remove("NODE_OPTIONS");
            info.EnvironmentVariables.Remove("NODE_DEBUG");
            restart = false;
            try
            {
                if (ui == null || !File.Exists(script) || !File.Exists(info.EnvironmentVariables["VPAD_HELPER_BIN"]))
                    throw new InvalidOperationException();
                job = JobObject.Create();
                var process = Process.Start(info);
                child = process;
                job.Assign(process);
                // ProcessStartInfo.StandardInputEncoding is unavailable on .NET Framework.
                input = new StreamWriter(process.StandardInput.BaseStream, Utf8) { AutoFlush = true };
                process.BeginErrorReadLine(); // Drain, never display or persist stderr.
                ThreadPool.QueueUserWorkItem(_ => ReadOutput(process, ui));
            }
            catch
            {
                Release();
                Stopped?.Invoke(false);
            }
        }

        private void ReadOutput(Process process, SynchronizationContext ui)
        {
            try
            {
                while (true)
                {
                    var line = process.StandardOutput.ReadLine();
                    if (line == null) break;
                    if (line.Length > 1024 * 1024) continue;
                    ui.Post(_ => { if (child == process && !disposed) Receive(line); }, null);
                }
                process.WaitForExit(2000);
            }
            catch (Exception) { /* Exiting may close both redirected pipes. */ }
            try
            {
                ui.Post(_ => {
                    if (disposed || child != process) return;
                    FinishChild();
                }, null);
            }
            catch (InvalidOperationException) { /* UI thread already shut down. */ }
        }

        private void FinishChild()
        {
            Release();
            Stopped?.Invoke(restart);
            if (restart) Start();
        }

        private void Receive(string line)
        {
            IDictionary<string, object> message;
            try { message = json.DeserializeObject(line) as IDictionary<string, object>; }
            catch { return; }
            var type = Field(message, "type");
            var id = Field(message, "requestId");
            switch (type)
            {
                case "state":
                    State?.Invoke(message);
                    break;
                case "pairing_prompt":
                    object value;
                    var code = Field(message, "code");
                    if (!Guid.TryParseExact(id, "D", out _) || !System.Text.RegularExpressions.Regex.IsMatch(code, @"\A[0-9]{6}\z")
                        || !message.TryGetValue("expiresInMs", out value) || !(value is int) || (int)value <= 0)
                    {
                        PairingReply(id, false);
                        return;
                    }
                    Prompt?.Invoke(id, Field(message, "deviceName"), code, Math.Min(60000, (int)value));
                    break;
                case "pairing_cancelled":
                    CancelPrompt?.Invoke(id);
                    break;
                case "qr_data":
                    Qr?.Invoke(Field(message, "mode"), Field(message, "data"));
                    break;
                case "config_saved":
                case "session_rotated":
                    // The write is durable. A stuck helper or relay close must not
                    // keep the tray waiting for EOF indefinitely after this ACK.
                    restart = true;
                    restartDeadline.Start();
                    Notice?.Invoke(type);
                    break;
                case "config_error":
                case "command_error":
                    Notice?.Invoke(type);
                    break;
            }
        }

        private void Send(object message)
        {
            if (input == null) return;
            try { input.WriteLine(json.Serialize(message)); }
            catch (IOException) { Release(); Stopped?.Invoke(false); }
            catch (ObjectDisposedException) { Release(); Stopped?.Invoke(false); }
        }

        internal void PairingReply(string requestId, bool allow) => Send(new { type = "pairing_reply", requestId, allow });
        internal void Revoke(string deviceId) => Send(new { type = "revoke_device", deviceId });
        internal void SetLock(bool locked) => Send(new { type = "set_pairing_lock", locked });
        internal void SetConfig(string relayUrl, string pageBase) => Send(new { type = "set_config", relayUrl, pageBase });
        internal void Rotate() => Send(new { type = "rotate_session" });
        internal void GetQr(string mode) => Send(new { type = "get_qr", mode });

        private void Release()
        {
            restartDeadline.Stop();
            var process = child;
            child = null;
            job?.Dispose();
            job = null;
            try { input?.Dispose(); } catch { }
            input = null;
            // Also handles a failed job assignment during startup.
            try { if (process != null && !process.HasExited) process.Kill(); } catch { }
            process?.Dispose();
        }

        public void Dispose()
        {
            if (disposed) return;
            disposed = true;
            try
            {
                input?.WriteLine(json.Serialize(new { type = "shutdown" }));
                child?.WaitForExit(1500);
            }
            catch { }
            finally { Release(); restartDeadline.Dispose(); }
        }
    }
}
