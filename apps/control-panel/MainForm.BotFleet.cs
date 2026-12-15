using System.Diagnostics;
using System.Text.Json;

namespace ClaudeToImControlPanel;

internal sealed partial class MainForm
{
    private readonly BotFleet _fleet;
    internal void RunFleetWindow()
    {
        if (!_fleet.IsChild) { Application.Run(this); return; }
        var key = BotFleet.WindowKey(_ctiHome);
        using var gate = new Mutex(false, key);
        using var focus = new EventWaitHandle(false, EventResetMode.AutoReset, key + ".show");
        // A normal in-place panel restart creates its replacement just before closing.
        try { if (!gate.WaitOne(3000)) { focus.Set(); return; } }
        catch (AbandonedMutexException) { }
        using var poll = new System.Windows.Forms.Timer { Interval = 500 };
        poll.Tick += (_, _) =>
        {
            if (!focus.WaitOne(0)) return;
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Show();
            Activate();
        };
        poll.Start();
        try { Application.Run(this); }
        finally { gate.ReleaseMutex(); }
    }

    internal static Dictionary<string, string> FleetRequest(string command, JsonElement payload, bool local, bool child)
    {
        if (!local || (child && command != "botFleet.list"))
            throw new InvalidOperationException("请在本机主面板管理机器人。");
        string[] keys = command switch
        {
            "botFleet.list" => [],
            "botFleet.create" => ["name", "harness"],
            "botFleet.edit" => ["id", "revision", "name", "harness"],
            "botFleet.open" => ["id"],
            "botFleet.configure" => ["id", "revision"],
            _ => throw new InvalidOperationException("未知机器人操作。")
        };
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        if (payload.ValueKind != JsonValueKind.Object) throw new InvalidOperationException("机器人请求无效。");
        foreach (var field in payload.EnumerateObject())
            if (!keys.Contains(field.Name) || field.Value.ValueKind != JsonValueKind.String ||
                field.Value.GetString() is not { Length: > 0 and <= 128 } value || !result.TryAdd(field.Name, value))
                throw new InvalidOperationException("机器人请求字段无效。");
        if (result.Count != keys.Length) throw new InvalidOperationException("机器人请求不完整。");
        return result;
    }

    private async Task<object> ExecuteFleetAsync(string command, JsonElement payload, bool local)
    {
        var input = FleetRequest(command, payload, local, _fleet.IsChild);
        try
        {
            switch (command)
            {
                case "botFleet.list":
                    return _fleet.List();
                case "botFleet.create":
                    _fleet.Create(input["name"], input["harness"]);
                    break;
                case "botFleet.edit":
                    _fleet.Edit(input["id"], input["revision"], input["name"], input["harness"]);
                    break;
                case "botFleet.configure":
                    var bot = _fleet.ForSetup(input["id"], input["revision"]);
                    await Task.Yield(); // leave WebView2's message callback before opening a native modal
                    AskForBotAccount(bot);
                    break;
                case "botFleet.open":
                {
                    var key = input["id"];
                    var info = _fleet.StartInfo(key);
                    if (EventWaitHandle.TryOpenExisting(BotFleet.WindowKey(_fleet.Home(key)) + ".show", out var focus))
                    {
                        using (focus) focus.Set();
                        return "opened";
                    }
                    using var process = Process.Start(info) ?? throw new InvalidOperationException("未能打开独立面板。");
                    return "opened";
                }
            }
            if (input.GetValueOrDefault("id") == _fleet.CurrentId)
            {
                LoadConfig();
                await PushWebStateAsync();
            }
            return _fleet.List();
        }
        catch (InvalidOperationException) { throw; }
        catch { throw new InvalidOperationException("无法核实机器人目录或配置。请检查本机文件与权限后重试。"); }
    }

    private void AskForBotAccount(BotFleet.Profile bot)
    {
        using var dialog = BuildAccountDialog(_fleet, bot, Font);
        dialog.ShowDialog(this);
    }

    internal static Form BuildAccountDialog(BotFleet fleet, BotFleet.Profile bot, Font font, HttpMessageHandler? handler = null)
    {
        var dialog = new Form { Text = "配置接入 · " + bot.Name, Font = font, AutoScaleMode = AutoScaleMode.Dpi,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
            ShowInTaskbar = false, StartPosition = FormStartPosition.CenterParent, ClientSize = new Size(560, 355),
            AutoScroll = true };
        dialog.SuspendLayout();
        var y = 18;
        void Hint(string text)
        {
            var hint = new Label { Left = 20, Top = y, Width = 520, Font = font, Text = text, UseMnemonic = false };
            var height = hint.GetPreferredSize(new Size(510, 0)).Height + 5;
            hint.Height = height;
            dialog.Controls.Add(hint);
            y += height + 6;
        }
        TextBox Field(string label, string initial = "", bool password = false)
        {
            dialog.Controls.Add(new Label { Left = 20, Top = y + 3, Width = 124, Height = font.Height + 6, Text = label });
            var box = new TextBox { Left = 145, Top = y, Width = 395, Text = initial, UseSystemPasswordChar = password,
                AccessibleName = label, MaxLength = 256 };
            dialog.Controls.Add(box);
            y += Math.Max(39, box.PreferredHeight + 10);
            return box;
        }
        Hint("填写飞书自建应用凭据，密钥仅在本机保存。");
        var app = Field("App ID", bot.Get("CTI_FEISHU_APP_ID"));
        app.ReadOnly = app.TextLength > 0;
        var secret = Field("App Secret", password: true);
        if (app.ReadOnly && bot.Get("CTI_FEISHU_APP_SECRET").Length > 0) secret.PlaceholderText = "已保存，留空保持";
        var ok = new Button { Width = 132, Height = 36, Text = "保存" };
        FeishuOwnerPicker? owner = null;
        TextBox? mavis = null;
        ComboBox? deepSeekModel = null;
        TextBox? deepSeekKey = null;
        CheckBox? clearDeepSeek = null;
        if (bot.Get("CTI_FEISHU_OWNER_USERS").Length == 0)
        {
            owner = new FeishuOwnerPicker(dialog, fleet, bot, app, secret, ok, y, handler);
            y = owner.Bottom;
        }
        else Hint("已设置管理员。请在这台机器人的「权限」页管理成员和角色。");
        if (bot.Harness == "deepseek")
        {
            dialog.Controls.Add(new Label { Left = 20, Top = y + 4, Width = 124, Text = "DeepSeek 模型" });
            deepSeekModel = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Left = 145, Top = y, Width = 395 };
            deepSeekModel.Items.AddRange(["Flash  ·  deepseek-flash", "V4 Pro  ·  deepseek-v4-pro"]);
            deepSeekModel.SelectedIndex = bot.Get(DeepSeek.ModelKey) switch { DeepSeek.Pro => 1, DeepSeek.Flash => 0, _ => -1 };
            dialog.Controls.Add(deepSeekModel);
            y += 39;
            var saved = bot.Get(DeepSeek.ProtectedKey).Length > 0;
            deepSeekKey = Field("API Key", password: true);
            deepSeekKey.PlaceholderText = saved ? "已加密保存，留空保持" : "sk-…  可稍后填写";
            var help = new LinkLabel { Left = 145, Top = y, Width = 178, Height = 24, Text = "获取 DeepSeek API Key" };
            help.LinkClicked += (_, _) =>
            {
                try { Process.Start(new ProcessStartInfo("https://platform.deepseek.com/api_keys") { UseShellExecute = true }); }
                catch { MessageBox.Show(dialog, "请在浏览器打开 platform.deepseek.com/api_keys。"); }
            };
            dialog.Controls.Add(help);
            if (saved)
            {
                clearDeepSeek = new CheckBox { Left = 345, Top = y - 3, Width = 195, Height = 26, Text = "清除此机器人的密钥" };
                clearDeepSeek.CheckedChanged += (_, _) =>
                {
                    if (clearDeepSeek.Checked) deepSeekKey.Clear();
                    deepSeekKey.Enabled = !clearDeepSeek.Checked;
                };
                dialog.Controls.Add(clearDeepSeek);
            }
            y += 32;
            Hint("使用 DeepSeek 官方 API，按用量计费。密钥由当前 Windows 用户加密保存。");
            Hint("会将本轮问题和任务所需的上下文发送到 api.deepseek.com。");
        }
        else if (bot.UsesMiniMax)
        {
            mavis = Field("MiniMax Code", BotFleet.SuggestMiniMax(bot.Get("CTI_MAVIS_CLI_PATH")));
            mavis.PlaceholderText = "未发现 MCode CLI 0.8.x，可先保存飞书接入";
            mavis.ReadOnly = true;
            mavis.Width -= 86;
            var select = new Button { Text = "选择…", Left = 463, Top = mavis.Top - 1, Width = 77, Height = 28 };
            select.Click += (_, _) =>
            {
                using var picker = new OpenFileDialog { Filter = "MiniMax Code|mcode.cmd;cli.js;mavis.cmd;mavis.exe;mavis.bat", CheckFileExists = true };
                if (picker.ShowDialog(dialog) == DialogResult.OK) mavis.Text = picker.FileName;
            };
            dialog.Controls.Add(select);
            var help = new LinkLabel { Left = 145, Top = y, Width = 390, Height = 25,
                Text = "查看官方 CLI 安装说明（桌面应用和 mcode-tools 不等于 CLI）" };
            help.LinkClicked += (_, _) =>
            {
                try { Process.Start(new ProcessStartInfo("https://github.com/MiniMax-AI/minimax-code/blob/main/README_ZH.md") { UseShellExecute = true }); }
                catch { MessageBox.Show(dialog, "请在浏览器打开 github.com/MiniMax-AI/minimax-code 查看官方说明。"); }
            };
            dialog.Controls.Add(help);
            y += 30;
            Hint("MCode 0.8.x 用于纯文字问答。兼容的 Mavis 用于 Owner 可写项目开发。");
        }
        if (bot.Harness == "deepseek-harness")
            Hint("DeepSeek Harness 的模型在「设置」中配置。");
        Hint("在飞书启用机器人和长连接后，到「服务」页启动。");
        ok.Location = new Point(408, y + 8);
        var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Left = 302, Top = y + 8, Width = 95, Height = 36 };
        dialog.Controls.AddRange([cancel, ok]);
        dialog.AcceptButton = ok;
        dialog.CancelButton = cancel;
        dialog.ClientSize = new Size(560, y + 60);
        dialog.ResumeLayout();
        ok.Click += async (_, _) =>
        {
            if (owner != null && owner.NeedsLookup)
            {
                await owner.LookupAsync();
                return;
            }
            try
            {
                if (deepSeekModel?.SelectedIndex == -1) throw new InvalidOperationException("请选择 DeepSeek 模型。");
                var model = deepSeekModel?.SelectedIndex switch { 0 => DeepSeek.Flash, 1 => DeepSeek.Pro, _ => "" };
                fleet.Configure(bot.Id, bot.Revision, new(app.Text, secret.Text, owner?.OpenId ?? "", mavis?.Text ?? "",
                    model, deepSeekKey?.Text ?? "", clearDeepSeek?.Checked == true), owner?.Candidate);
                dialog.DialogResult = DialogResult.OK;
            }
            catch (InvalidOperationException ex)
            {
                MessageBox.Show(dialog, ex.Message, "接入未保存", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
            catch { MessageBox.Show(dialog, "请核对本机的配置与权限，刷新后重试。", "接入未保存", MessageBoxButtons.OK, MessageBoxIcon.Warning); }
        };
        return dialog;
    }
}
