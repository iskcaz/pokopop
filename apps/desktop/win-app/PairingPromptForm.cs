using System;
using System.Drawing;
using System.Windows.Forms;

namespace PokoPop.WinApp
{
    internal sealed class PairingPromptForm : Form
    {
        private readonly Timer timer = new Timer { Interval = 250 };
        private readonly DateTime deadline;
        internal readonly string RequestId;
        internal bool Allowed => DialogResult == DialogResult.Yes && DateTime.UtcNow < deadline;

        internal PairingPromptForm(string requestId, string deviceName, string code, int expiresInMs)
        {
            RequestId = requestId;
            deadline = DateTime.UtcNow.AddMilliseconds(Math.Min(expiresInMs, 60000));
            Text = "PokoPop  ·  核对配对码";
            StartPosition = FormStartPosition.CenterScreen;
            TopMost = true;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MinimizeBox = MaximizeBox = false;
            AutoScaleDimensions = new SizeF(96, 96);
            AutoScaleMode = AutoScaleMode.Dpi;
            Font = new Font("Microsoft YaHei UI", 10F);
            ClientSize = new Size(480, 270);
            BackColor = Color.FromArgb(255, 250, 240);
            ForeColor = Color.FromArgb(54, 54, 45);
            var name = new Label { Text = "允许 “" + deviceName + "” 连接本机？", UseMnemonic = false,
                AutoEllipsis = true, Bounds = new Rectangle(26, 24, 428, 36), Font = new Font(Font.FontFamily, 13, FontStyle.Bold) };
            var digits = new Label { Text = code.Substring(0, 3) + " " + code.Substring(3), AutoSize = true,
                Location = new Point(22, 67), Font = new Font("Consolas", 32F, FontStyle.Bold), ForeColor = Color.FromArgb(44, 106, 85) };
            var tip = new Label { Text = "允许后，这台手机可以发送指令、审批并管理设备。\n请确认两端的 6 位数字一致。若非本人操作，请拒绝。",
                Bounds = new Rectangle(26, 132, 430, 64) };
            var countdown = new Label { AutoSize = true, Location = new Point(26, 215) };
            var reject = new Button { Text = "拒绝", DialogResult = DialogResult.No, Bounds = new Rectangle(230, 206, 105, 38), TabIndex = 0 };
            var allow = new Button { Text = "允许", DialogResult = DialogResult.Yes, Bounds = new Rectangle(347, 206, 105, 38), TabIndex = 1 };
            Controls.AddRange(new Control[] { name, digits, tip, countdown, reject, allow });
            AcceptButton = CancelButton = reject;
            ActiveControl = reject;
            EventHandler tick = delegate {
                var seconds = (int)Math.Ceiling((deadline - DateTime.UtcNow).TotalSeconds);
                if (seconds <= 0) { Reject(); return; }
                countdown.Text = seconds + " 秒后自动拒绝";
            };
            timer.Tick += tick;
            Shown += delegate { reject.Focus(); tick(this, EventArgs.Empty); timer.Start(); };
        }

        internal void Reject()
        {
            DialogResult = DialogResult.No;
            Close();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) timer.Dispose();
            base.Dispose(disposing);
        }
    }
}
