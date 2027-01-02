using System;
using System.Drawing;
using System.Text.RegularExpressions;
using System.Windows.Forms;

namespace PokoPop.WinHelper
{
    // Used by the command-line daemon when the tray application is not handling prompts.
    internal static class PairingDialog
    {
        internal static bool Show(string code, string deviceName)
        {
            string name = Regex.Replace(deviceName ?? "", @"[^\p{L}\p{N} ._()-]", " ").Trim();
            if (String.IsNullOrEmpty(name)) name = "未知设备";
            Application.EnableVisualStyles();
            Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
            using (var form = new Form())
            using (var timer = new Timer())
            using (var ui = new Font("Microsoft YaHei UI", 10))
            using (var digits = new Font("Consolas", 25, FontStyle.Bold))
            {
                form.Text = "PokoPop 配对确认";
                form.Font = ui;
                form.AutoScaleMode = AutoScaleMode.Dpi;
                form.StartPosition = FormStartPosition.CenterScreen;
                form.TopMost = true;
                form.FormBorderStyle = FormBorderStyle.FixedDialog;
                form.MinimizeBox = false;
                form.MaximizeBox = false;
                form.ClientSize = new Size(450, 244);
                var title = new Label { Text = "请求配对的设备　" + name, AutoEllipsis = true, UseMnemonic = false,
                    Bounds = new Rectangle(24, 20, 400, 28) };
                var codeLabel = new Label { Text = code.Insert(3, " "), Font = digits, AutoSize = true, Location = new Point(22, 52) };
                var tip = new Label { Text = "请核对手机上的 6 位数字。允许后，设备可操控本机的 AI\n应用并管理其他设备。若非本人操作，请拒绝。",
                    Bounds = new Rectangle(24, 111, 405, 60) };
                var reject = new Button { Text = "拒绝（60 秒）", DialogResult = DialogResult.No, TabIndex = 0,
                    Bounds = new Rectangle(155, 185, 145, 38) };
                var allow = new Button { Text = "允许", DialogResult = DialogResult.Yes, TabIndex = 1,
                    Bounds = new Rectangle(312, 185, 112, 38) };
                form.Controls.AddRange(new Control[] { title, codeLabel, tip, reject, allow });
                form.AcceptButton = reject;
                form.CancelButton = reject;
                form.ActiveControl = reject;
                form.Shown += (sender, e) => reject.Focus();

                var deadline = DateTime.UtcNow.AddSeconds(60);
                timer.Interval = 250;
                timer.Tick += (sender, e) =>
                {
                    int seconds = (int)Math.Ceiling((deadline - DateTime.UtcNow).TotalSeconds);
                    if (seconds <= 0) form.DialogResult = DialogResult.No;
                    else reject.Text = "拒绝（" + seconds + " 秒）";
                };
                timer.Start();
                return form.ShowDialog() == DialogResult.Yes && DateTime.UtcNow < deadline;
            }
        }
    }
}
