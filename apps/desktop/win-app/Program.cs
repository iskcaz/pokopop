using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace PokoPop.WinApp
{
    internal static class Program
    {
        private const string MutexName = @"Local\PokoPopWindowsApp";
        private static readonly IntPtr PerMonitorV2 = new IntPtr(-4);
        [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr context);
        [DllImport("user32.dll")] private static extern bool AllowSetForegroundWindow(uint processId);

        [STAThread]
        private static void Main()
        {
            // Do not log exception objects: a failing callback can hold a pairing URL.
            AppDomain.CurrentDomain.UnhandledException += delegate { Environment.Exit(1); };
            try
            {
                try { SetProcessDpiAwarenessContext(PerMonitorV2); }
                catch (EntryPointNotFoundException) { }
                Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
                Application.ThreadException += delegate { ShowFailure(); Application.Exit(); };
                using (var mutex = new Mutex(true, MutexName, out bool created))
                using (var show = new EventWaitHandle(false, EventResetMode.AutoReset, MutexName + "_Show"))
                {
                    if (!created)
                    {
                        AllowExistingWindow();
                        show.Set();
                        return;
                    }
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    using (var exit = new EventWaitHandle(false, EventResetMode.AutoReset, MutexName + "_Exit"))
                    using (var bridge = new DaemonBridge())
                    using (var panel = new MainForm(bridge))
                    using (var timer = new System.Windows.Forms.Timer { Interval = 200 })
                    {
                        timer.Tick += delegate {
                            if (exit.WaitOne(0)) panel.ExitApp();
                            else if (show.WaitOne(0)) panel.OpenPanel();
                        };
                        timer.Start();
                        Application.Run(panel);
                    }
                }
            }
            catch { ShowFailure(); }
        }

        private static void AllowExistingWindow()
        {
            // Transfer foreground permission only to our existing process.
            using (var self = Process.GetCurrentProcess())
            {
                foreach (var candidate in Process.GetProcessesByName(self.ProcessName))
                using (candidate)
                {
                    try
                    {
                        if (candidate.Id != self.Id && candidate.SessionId == self.SessionId &&
                            String.Equals(candidate.MainModule.FileName, Application.ExecutablePath, StringComparison.OrdinalIgnoreCase))
                            AllowSetForegroundWindow((uint)candidate.Id);
                    }
                    catch { /* The other instance may be exiting. Still signal the show event. */ }
                }
            }
        }

        private static void ShowFailure()
        {
            try { MessageBox.Show("PokoPop 已停止。请检查安装文件后重新打开。", "PokoPop",
                MessageBoxButtons.OK, MessageBoxIcon.Warning); }
            catch { }
        }
    }
}
