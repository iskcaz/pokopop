using Microsoft.Win32;
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Linq;
using System.Windows.Forms;

namespace PokoPop.WinApp
{
    internal sealed class MainForm : Form
    {
        private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private static readonly Color Green = Color.FromArgb(40, 103, 83);
        private static readonly Color Amber = Color.FromArgb(154, 90, 31);
        private static readonly Color Ink = Color.FromArgb(58, 55, 47);
        private static readonly Color Muted = Color.FromArgb(102, 99, 88);
        private readonly DaemonBridge bridge;
        private readonly NotifyIcon tray;
        private readonly ToolStripMenuItem startupItem = new ToolStripMenuItem("开机自启");
        private readonly Label status = Caption("●  正在启动本机服务", 11, true);
        private readonly Label network = Caption("正在读取局域网地址…");
        private readonly Label qrTitle = Caption("局域网配对", 13, true);
        private readonly Label qrHint = Caption("等待本机服务就绪");
        private readonly PictureBox picture = new PictureBox { SizeMode = PictureBoxSizeMode.CenterImage,
            BackColor = Color.White, Size = new Size(352, 352), Anchor = AnchorStyles.None, AccessibleName = "配对二维码" };
        private readonly Button switchMode = ButtonFor("显示跨网配对码");
        private readonly Button retry = ButtonFor("重新启动服务");
        private readonly CheckBox lockNew = new CheckBox { AutoSize = true, Text = "锁定新设备" };
        private readonly CheckBox startup = new CheckBox { AutoSize = true, Text = "开机自启" };
        private readonly Label deviceTitle = Caption("已信任设备", 11, true);
        private readonly DataGridView devices = new DataGridView();
        private readonly Button expand = ButtonFor("＋  跨网中继设置（可选）");
        private readonly Button rotate = ButtonFor("更换会话");
        private readonly Button save = ButtonFor("保存并重启服务");
        private readonly Button disable = ButtonFor("关闭跨网中继");
        private readonly TextBox relayUrl = new TextBox { Dock = DockStyle.Fill, MaxLength = 412 };
        private readonly TextBox pageBase = new TextBox { Dock = DockStyle.Fill, MaxLength = 412 };
        private readonly TableLayoutPanel settings = Stack(2);
        private readonly Label feedback = Caption("");
        private PairingPromptForm prompt;
        private bool exiting, available, configured, relayAvailable, pendingChange, savedConfig;
        private string mode = "lan";
        private string lanUri = "";

        internal MainForm(DaemonBridge daemon)
        {
            bridge = daemon;
            Text = "PokoPop  ·  手机连接";
            StartPosition = FormStartPosition.CenterScreen;
            AutoScaleDimensions = new SizeF(96, 96);
            AutoScaleMode = AutoScaleMode.Dpi;
            Font = new Font("Microsoft YaHei UI", 9.5F);
            BackColor = Color.FromArgb(251, 247, 237);
            ForeColor = Ink;
            AutoScroll = true;
            MinimumSize = new Size(870, 560);
            ClientSize = new Size(934, 692);
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;
            BuildPanel();
            var menu = new ContextMenuStrip();
            menu.Items.Add("打开面板", null, delegate { OpenPanel(); });
            menu.Items.Add(startupItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出", null, delegate { ExitApp(); });
            menu.Opening += delegate { ReadStartup(); };
            tray = new NotifyIcon { Text = "PokoPop", Icon = Icon, ContextMenuStrip = menu, Visible = true };
            tray.DoubleClick += delegate { OpenPanel(); };
            startupItem.Click += delegate { SetStartup(!startupItem.Checked); };
            startup.Click += delegate { SetStartup(startup.Checked); };

            bridge.State += ApplyState;
            bridge.Prompt += AskPairing;
            bridge.CancelPrompt += id => { if (prompt?.RequestId == id) prompt.Reject(); };
            bridge.Qr += ReceiveQr;
            bridge.Notice += OnNotice;
            bridge.Stopped += ServiceStopped;
            Shown += delegate { ReadStartup(); bridge.Start(); };
            Resize += delegate { if (WindowState == FormWindowState.Minimized) HideToTray(); };
            UpdateActions();
        }

        private static Label Caption(string text, float size = 9.5F, bool bold = false)
        {
            return new Label { Text = text, UseMnemonic = false, AutoSize = true, ForeColor = bold ? Ink : Muted,
                Font = new Font("Microsoft YaHei UI", size, bold ? FontStyle.Bold : FontStyle.Regular),
                Anchor = AnchorStyles.Left, Margin = new Padding(4, 5, 4, 5) };
        }

        private static Button ButtonFor(string text)
        {
            var button = new Button { Text = text, FlatStyle = FlatStyle.Flat, AutoSize = true, ForeColor = Green,
                BackColor = Color.White, Padding = new Padding(9, 3, 9, 3), Cursor = Cursors.Hand };
            button.FlatAppearance.BorderColor = Color.FromArgb(204, 215, 197);
            return button;
        }

        private static TableLayoutPanel Stack(int columns = 1)
        {
            return new TableLayoutPanel { ColumnCount = columns, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Dock = DockStyle.Top, GrowStyle = TableLayoutPanelGrowStyle.AddRows, Margin = Padding.Empty };
        }

        private static FlowLayoutPanel Row(params Control[] items)
        {
            var row = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = Padding.Empty, Anchor = AnchorStyles.Left };
            row.Controls.AddRange(items);
            return row;
        }

        private void BuildPanel()
        {
            var page = Stack();
            page.Padding = new Padding(24, 17, 24, 18);
            page.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            var logo = Caption("PokoPop", 20, true);
            logo.ForeColor = Green;
            logo.Margin = new Padding(4, 0, 24, 0);
            retry.Visible = false;
            retry.Click += delegate { retry.Visible = false; status.Text = "●  正在启动本机服务"; bridge.Start(); };
            page.Controls.Add(Row(logo, status, retry));
            network.MaximumSize = new Size(820, 0);
            network.Margin = new Padding(5, 6, 4, 16);
            page.Controls.Add(network);

            var body = Stack(2);
            body.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 386));
            body.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            var left = Stack();
            left.BackColor = Color.White;
            left.Padding = new Padding(9, 10, 9, 12);
            left.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            qrTitle.Anchor = qrHint.Anchor = switchMode.Anchor = AnchorStyles.None;
            qrHint.MaximumSize = new Size(352, 0);
            qrHint.TextAlign = ContentAlignment.MiddleCenter;
            switchMode.Click += delegate {
                if (mode == "relay") ShowLan();
                else
                {
                    mode = "relay";
                    ClearBitmap();
                    qrHint.Text = "正在生成跨网配对码…";
                    bridge.GetQr("relay");
                }
            };
            left.Controls.Add(qrTitle);
            left.Controls.Add(picture);
            left.Controls.Add(qrHint);
            left.Controls.Add(switchMode);
            body.Controls.Add(left, 0, 0);

            var right = Stack();
            right.Padding = new Padding(22, 0, 0, 0);
            right.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            right.Controls.Add(Caption("第一次连接", 13, true));
            right.Controls.Add(Caption("1    手机与电脑连入同一网络，用手机端扫码。"));
            right.Controls.Add(Caption("2    比对两端的 6 位数字，一致后在电脑上点允许。"));
            right.Controls.Add(Caption("3    在手机上选好 Agent 和会话，按住说话再发送。"));
            var firewall = Caption("Windows 防火墙弹窗出现时，只允许专用网络。\n请勿关闭防火墙或开放公用网络。", 9);
            firewall.ForeColor = Amber;
            firewall.BackColor = Color.FromArgb(250, 236, 212);
            firewall.Padding = new Padding(12, 9, 12, 9);
            firewall.Dock = DockStyle.Fill;
            right.Controls.Add(firewall);
            lockNew.Click += delegate {
                lockNew.Enabled = false;
                if (lockNew.Checked) ShowLan();
                bridge.SetLock(lockNew.Checked);
            };
            lockNew.Margin = new Padding(4, 12, 26, 12);
            startup.Margin = new Padding(4, 12, 4, 12);
            right.Controls.Add(Row(lockNew, startup));
            right.Controls.Add(deviceTitle);
            BuildDeviceList();
            right.Controls.Add(devices);
            right.Controls.Add(Caption("移除后立即断开连接。重新授权需再次配对。", 9));
            body.Controls.Add(right, 1, 0);
            page.Controls.Add(body);

            expand.Click += delegate { ToggleSettings(!settings.Visible); };
            rotate.Click += delegate {
                if (MessageBox.Show(this, "现有连接将断开，旧二维码将失效，所有手机都需要重新扫码。继续吗？",
                    "更换会话", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
                BeginChange();
                bridge.Rotate();
            };
            var actions = Row(expand, rotate);
            actions.Margin = new Padding(0, 14, 0, 0);
            page.Controls.Add(actions);
            feedback.MaximumSize = new Size(800, 0);
            page.Controls.Add(feedback);
            settings.Visible = false;
            settings.BackColor = Color.White;
            settings.Padding = new Padding(12);
            settings.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            settings.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            settings.Controls.Add(Caption("中继地址  wss://"), 0, 0);
            settings.Controls.Add(relayUrl, 1, 0);
            settings.Controls.Add(Caption("手机网页  https://"), 0, 1);
            settings.Controls.Add(pageBase, 1, 1);
            settings.Controls.Add(Caption("填入两个完整地址，请勿包含账号、密钥、查询参数或片段。"), 1, 2);
            save.Click += delegate {
                if (String.IsNullOrWhiteSpace(relayUrl.Text) || String.IsNullOrWhiteSpace(pageBase.Text))
                { Report("请填写中继地址和手机网页地址。", true); return; }
                BeginChange();
                bridge.SetConfig(relayUrl.Text.Trim(), pageBase.Text.Trim());
            };
            disable.Click += delegate { BeginChange(); bridge.SetConfig("", ""); };
            settings.Controls.Add(Row(save, disable), 1, 3);
            page.Controls.Add(settings);
            Controls.Add(page);
        }

        private void BuildDeviceList()
        {
            devices.Dock = DockStyle.Top;
            devices.Height = 142;
            devices.ReadOnly = true;
            devices.AllowUserToAddRows = devices.AllowUserToDeleteRows = devices.AllowUserToResizeRows = false;
            devices.RowHeadersVisible = devices.ColumnHeadersVisible = false;
            devices.BackgroundColor = Color.White;
            devices.BorderStyle = BorderStyle.None;
            devices.CellBorderStyle = DataGridViewCellBorderStyle.SingleHorizontal;
            devices.GridColor = BackColor;
            devices.RowTemplate.Height = 36;
            devices.DefaultCellStyle.SelectionBackColor = Color.FromArgb(235, 244, 235);
            devices.DefaultCellStyle.SelectionForeColor = Ink;
            devices.SelectionMode = DataGridViewSelectionMode.FullRowSelect;
            devices.Columns.Add(new DataGridViewTextBoxColumn { AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill });
            devices.Columns.Add(new DataGridViewTextBoxColumn { Width = 80 });
            devices.Columns.Add(new DataGridViewButtonColumn { Text = "移除", UseColumnTextForButtonValue = true, Width = 65 });
            devices.CellContentClick += (sender, e) => {
                if (e.RowIndex >= 0 && e.ColumnIndex == 2 && devices.Rows[e.RowIndex].Tag is string id) bridge.Revoke(id);
            };
        }

        private static object Value(IDictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) ? value : null;
        }

        private void ApplyState(IDictionary<string, object> state)
        {
            var capabilities = Value(state, "capabilities") as IDictionary<string, object>;
            bool ready = Equals(Value(capabilities, "lanDirect"), true);
            bool connected = Equals(Value(capabilities, "relayConnected"), true);
            configured = Equals(Value(state, "relayConfigured"), true);
            relayAvailable = configured && Equals(Value(capabilities, "relayPairingAvailable"), true);
            if (savedConfig) { Report("设置已生效。"); savedConfig = false; }
            available = true;
            lockNew.Checked = Equals(Value(capabilities, "pairingLocked"), true);
            var ips = (Value(state, "lanIps") as IEnumerable ?? new object[0]).OfType<string>().ToArray();
            var mobile = Value(capabilities, "onlineMobileCount") ?? 0;
            var lanStatus = ready && ips.Length > 0 ? "局域网就绪" : "等待局域网";
            status.ForeColor = connected || (ready && ips.Length > 0) ? Green : Amber;
            status.Text = "●  " + lanStatus + "    ·    " + mobile + " 个连接" +
                (configured ? (connected ? "    ·    中继已连接" : "    ·    中继未连接") : "");
            network.Text = DaemonBridge.Field(state, "hostName") + "    /    " +
                (ips.Length == 0 ? "未检测到局域网地址" : String.Join("   ·   ", ips.Select(ip => ip + ":" + Value(state, "port"))));
            devices.Rows.Clear();
            foreach (var device in (Value(state, "devices") as IEnumerable ?? new object[0]).OfType<IDictionary<string, object>>())
            {
                var id = DaemonBridge.Field(device, "deviceId");
                if (id.Length == 0) continue;
                var name = DaemonBridge.Field(device, "deviceName");
                var role = DaemonBridge.Field(device, "role") == "admin" ? "管理员" : "成员";
                int index = devices.Rows.Add(name.Length > 0 ? name : id, role);
                devices.Rows[index].Tag = id;
                devices.Rows[index].Cells[0].ToolTipText = id;
            }
            deviceTitle.Text = devices.Rows.Count == 0 ? "还没有已信任设备" : "已信任设备  ·  " + devices.Rows.Count;
            UpdateActions();
            if (lockNew.Checked || !relayAvailable || mode == "lan") ShowLan();
        }

        private void UpdateActions()
        {
            bool active = available && !pendingChange;
            lockNew.Enabled = rotate.Enabled = save.Enabled = devices.Enabled = active;
            disable.Enabled = active && configured;
            switchMode.Visible = relayAvailable && !lockNew.Checked;
            switchMode.Enabled = active;
            expand.Enabled = !pendingChange;
        }

        private void ReceiveQr(string kind, string data)
        {
            if (kind == "lan") lanUri = data;
            if (kind != mode || !available || pendingChange) return;
            if (kind == "lan") ShowLan();
            else if (kind == "relay" && relayAvailable && !lockNew.Checked && Visible)
            {
                if (String.IsNullOrEmpty(data)) { ShowLan(); Report("当前无法生成跨网配对码。", true); return; }
                qrTitle.Text = "跨网配对";
                switchMode.Text = "返回局域网配对";
                qrHint.ForeColor = Amber;
                qrHint.Text = "此码包含密钥，仅供自己的手机扫码，请勿分享。";
                DrawQr(data);
            }
        }

        private void ShowLan()
        {
            mode = "lan";
            qrTitle.Text = "局域网配对";
            switchMode.Text = "显示跨网配对码";
            qrHint.ForeColor = Muted;
            qrHint.Text = lockNew.Checked ? "已锁定新设备，解锁后可配对。" :
                configured && !relayAvailable ? "跨网配对已过期。添加跨网设备前请更换会话。" :
                lanUri.Length == 0 ? "等待局域网连接，连上后将自动刷新。" : "此码只用于发现电脑，配对时还需核对数字。";
            DrawQr(lockNew.Checked ? "" : lanUri);
        }

        private void ClearBitmap()
        {
            var old = picture.Image;
            picture.Image = null;
            old?.Dispose();
        }

        private void DrawQr(string data)
        {
            ClearBitmap();
            if (String.IsNullOrEmpty(data)) return;
            try { picture.Image = QrCodeGenerator.Generate(data, Math.Min(picture.ClientSize.Width, picture.ClientSize.Height)); }
            catch (ArgumentException) { qrHint.Text = "地址过长，无法生成二维码。请缩短地址后重试。"; }
        }

        private void AskPairing(string id, string name, string code, int expiresInMs)
        {
            if (exiting || !available || lockNew.Checked || prompt != null)
            { bridge.PairingReply(id, false); return; }
            using (var dialog = new PairingPromptForm(id, name, code, expiresInMs))
            {
                prompt = dialog;
                try
                {
                    dialog.ShowDialog();
                    if (prompt == dialog && !exiting && available) bridge.PairingReply(id, dialog.Allowed);
                }
                finally { prompt = null; }
            }
        }

        private void ToggleSettings(bool open)
        {
            settings.Visible = open;
            expand.Text = open ? "－  收起跨网中继设置" : "＋  跨网中继设置（可选）";
            if (open) { relayUrl.Focus(); ScrollControlIntoView(settings); }
            else AutoScrollPosition = Point.Empty;
        }

        private void BeginChange()
        {
            pendingChange = true;
            UpdateActions();
            ShowLan();
            Report("正在更新并重启本机服务…");
        }

        private void OnNotice(string type)
        {
            if (type == "config_saved" || type == "session_rotated")
            {
                savedConfig = type == "config_saved";
                relayUrl.Clear();
                pageBase.Clear();
                ToggleSettings(false);
                Report(type == "config_saved" ? "设置已保存，正在重启服务。" : "会话已更换，请让手机重新扫码。");
                return;
            }
            pendingChange = false;
            UpdateActions();
            Report(type == "config_error" ? "保存失败。请检查两个地址的协议、长度及配置目录权限。" : "操作失败，请检查配置目录权限。", true);
        }

        private void ServiceStopped(bool restarting)
        {
            available = configured = relayAvailable = pendingChange = false;
            prompt?.Reject();
            devices.Rows.Clear();
            deviceTitle.Text = "已信任设备";
            ClearBitmap();
            mode = "lan";
            lanUri = "";
            qrTitle.Text = "局域网配对";
            qrHint.Text = "等待本机服务就绪";
            network.Text = "暂时没有连接信息";
            status.ForeColor = Amber;
            status.Text = restarting ? "●  正在重启服务" : "●  本机服务已停止";
            retry.Visible = !restarting;
            if (!restarting) Report("请检查安装文件和本机配置，然后重新启动服务。", true);
            UpdateActions();
        }

        private void Report(string text, bool error = false)
        {
            feedback.Text = text;
            feedback.ForeColor = error ? Amber : Green;
        }

        private static string StartupCommand => "\"" + Application.ExecutablePath + "\"";
        private void ReadStartup()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunKey))
                    startupItem.Checked = startup.Checked = String.Equals(key?.GetValue("PokoPop") as string,
                        StartupCommand, StringComparison.OrdinalIgnoreCase);
            }
            catch { Report("无法读取开机自启设置。", true); }
        }

        private void SetStartup(bool enabled)
        {
            try
            {
                using (var key = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (enabled) key.SetValue("PokoPop", StartupCommand, RegistryValueKind.String);
                    else key.DeleteValue("PokoPop", false);
                }
            }
            catch { Report("无法更改开机自启设置，请检查当前用户的权限。", true); }
            ReadStartup();
        }

        internal void OpenPanel()
        {
            if (prompt != null) { prompt.Activate(); return; }
            Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            BringToFront();
        }

        private void HideToTray()
        {
            if (mode == "relay") ShowLan();
            Hide();
        }

        internal void ExitApp()
        {
            exiting = true;
            prompt?.Reject();
            Close();
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!exiting && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                HideToTray();
            }
            else
            {
                exiting = true;
                prompt?.Reject();
            }
            base.OnFormClosing(e);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing && tray != null && !IsDisposed)
            {
                tray.Visible = false;
                tray.ContextMenuStrip?.Dispose();
                tray.Dispose();
                ClearBitmap();
            }
            base.Dispose(disposing);
        }
    }
}
