using System.Diagnostics;

namespace ClaudeToImControlPanel;

// Local modal only. The first click queries Feishu; only a separate confirmation saves.
internal sealed class FeishuOwnerPicker
{
    private readonly BotFleet _fleet;
    private readonly BotFleet.Profile _bot;
    private readonly TextBox _app, _secret, _owner;
    private readonly Button _action;
    private readonly LinkLabel _mode, _help;
    private readonly Label _note;
    private readonly HttpMessageHandler? _handler;
    private CancellationTokenSource? _active;
    private bool _manual, _closed;

    internal FeishuOwnerCandidate? Candidate { get; private set; }
    internal bool NeedsLookup => !_manual && Candidate == null;
    internal string OpenId => _manual ? _owner.Text : Candidate?.OpenId ?? "";
    internal int Bottom { get; }

    internal FeishuOwnerPicker(Form dialog, BotFleet fleet, BotFleet.Profile bot, TextBox app, TextBox secret,
        Button action, int y, HttpMessageHandler? handler)
    {
        _fleet = fleet;
        _bot = bot;
        _app = app;
        _secret = secret;
        _handler = handler;
        _action = action;
        var line = dialog.Font.Height + 4;
        var title = new Label { Left = 20, Top = y + 3, Width = 124, Height = line, Text = "管理员" };
        _owner = new TextBox { Left = 145, Top = y, Width = 395, MaxLength = 103, AccessibleName = "管理员 Open ID" };
        y += Math.Max(38, _owner.PreferredHeight + 8);
        _mode = new LinkLabel { Left = 20, Top = y, Width = 124, Height = line };
        _help = new LinkLabel { Left = 20, Top = y + line + 2, Width = 124, Height = line, Text = "如何获取？" };
        _note = new Label { Left = 145, Top = y, Width = 395, Height = line * 4, UseMnemonic = false };
        Bottom = y + _note.Height + 5;
        dialog.Controls.AddRange([title, _owner, _mode, _help, _note]);
        _mode.LinkClicked += (_, _) => { _manual = !_manual; Reset(); if (_manual) _owner.Focus(); };
        _help.LinkClicked += (_, _) =>
        {
            try { Process.Start(new ProcessStartInfo("https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid") { UseShellExecute = true }); }
            catch { MessageBox.Show(dialog, "请在飞书开放平台查找「如何获取 Open ID」。"); }
        };
        _app.TextChanged += (_, _) => Reset();
        _secret.TextChanged += (_, _) => Reset();
        dialog.FormClosing += (_, _) => Close();
        dialog.Disposed += (_, _) => Close();
        Reset();
    }

    private void Close()
    {
        _closed = true;
        Invalidate();
    }

    private void Invalidate()
    {
        var old = _active;
        _active = null;
        Candidate = null;
        old?.Cancel();
    }

    private void Reset()
    {
        if (_closed) return;
        Invalidate();
        _owner.ReadOnly = !_manual;
        _owner.Text = _manual ? "" : "飞书应用所有者（待识别）";
        _owner.PlaceholderText = _manual ? "此应用下的 Open ID（ou_…）" : "";
        _mode.Text = _manual ? "改为自动识别" : "手动指定";
        _help.Visible = _manual;
        _note.ForeColor = SystemColors.ControlText;
        _note.Text = _manual
            ? "在飞书 API 调试台选中这个应用，复制目标成员的 Open ID。其他应用的 ID 不能通用。"
            : "点「自动识别」读取飞书应用所有者。\n确认保存后，此人将拥有最高管理权限。";
        _action.Enabled = true;
        _action.Text = _manual ? "确认并保存" : "自动识别";
    }

    internal async Task LookupAsync()
    {
        if (_closed || !NeedsLookup || _active != null) return;
        using var pending = new CancellationTokenSource();
        _active = pending;
        _action.Enabled = false;
        _action.Text = "正在识别…";
        _note.ForeColor = SystemColors.ControlText;
        _note.Text = "正在向飞书查询这个应用的所有者…";
        try
        {
            var candidate = await _fleet.SuggestOwnerAsync(_bot.Id, _bot.Revision, _app.Text, _secret.Text, pending.Token, _handler);
            if (_active != pending || _closed) return;
            Candidate = candidate;
            _owner.Text = candidate.OpenId;
            _owner.Select(0, 0);
            var who = candidate.Name.Length == 0 ? "飞书未返回可显示的姓名，请核对上方 Open ID。" : "飞书应用所有者：" + candidate.Name;
            _note.Text = who + "\n保存将授予此人最高管理权限。\n若不是本人，请点「手动指定」。";
            _action.Text = "确认并保存";
        }
        catch (Exception ex)
        {
            if (_active != pending || _closed) return;
            _note.ForeColor = Color.Firebrick;
            _note.Text = ex is InvalidOperationException ? ex.Message : "未能核实应用所有者，请刷新后重试或手动指定。";
            _action.Text = "重新识别";
        }
        finally
        {
            if (_active == pending)
            {
                _active = null;
                _action.Enabled = true;
            }
        }
    }
}
