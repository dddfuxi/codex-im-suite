using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

// This credential belongs to the Harness model only. Never import keys from
// the old direct API backend, Codex, the desktop profile, or the WebView.
internal static class DshModelAccess
{
    internal const string Command = "executor.configureDshModel";
    internal const string ProtectedKey = "CTI_DSH_API_KEY_DPAPI";

    internal static void RequireLocal(JsonElement payload, bool local)
    {
        if (!local || payload.ValueKind != JsonValueKind.Object || payload.EnumerateObject().Any())
            throw new InvalidOperationException("仅可在本机设置页打开 DeepSeek Harness 模型接入，不接受任何参数。");
    }

    internal static string RequireApp(BotFleet.Profile bot)
    {
        var app = bot.Get("CTI_FEISHU_APP_ID");
        if (!Regex.IsMatch(app, @"\A[A-Za-z0-9_-]{1,180}\z"))
            throw new InvalidOperationException("请先在主面板的「机器人管理」中配置当前机器人的飞书应用。");
        return app;
    }

    internal static bool Installed()
    {
        try
        {
            var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Programs", "DeepSeek Harness");
            foreach (var relative in new[] { "DeepSeek Harness.exe", @"resources\app.asar", @"resources\runtime\cli\bin\dsh.cmd" })
            {
                var file = Path.Combine(root, relative);
                BotFleet.Guard(file);
                if (!File.Exists(file) || new FileInfo(file).Length == 0) return false;
            }
            return true;
        }
        catch { return false; }
    }

    private static byte[] Entropy(BotFleet.Profile bot) =>
        Encoding.UTF8.GetBytes($"codex-im-suite/dsh/v1\n{bot.Id}\n{RequireApp(bot)}");

    // This is a local format/binding check, not proof that the service accepts the key.
    internal static bool CanReuse(BotFleet.Profile bot)
    {
        var cipher = bot.Get(ProtectedKey);
        if (cipher.Length is < 64 or > 4096) return false;
        try
        {
            var bytes = Convert.FromBase64String(cipher);
            if (Convert.ToBase64String(bytes) != cipher) return false;
            var key = ProtectedData.Unprotect(bytes, Entropy(bot), DataProtectionScope.CurrentUser);
            try
            {
                return key.Length is >= 15 and <= 243 && key.AsSpan().StartsWith("sk-"u8)
                    && key.AsSpan(3).IndexOfAnyExcept("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-"u8) < 0;
            }
            finally { CryptographicOperations.ZeroMemory(key); }
        }
        catch (Exception ex) when (ex is FormatException or CryptographicException or InvalidOperationException)
        {
            return false;
        }
    }

    // These are display hints derived at read time. Never trust them from disk or
    // persist them alongside executor-status, which survives a Bridge restart.
    internal static void ProjectStatus(JsonObject report, BotFleet? localFleet)
    {
        if (report["executors"] is not JsonArray rows) return;
        var matches = new List<JsonObject>();
        foreach (var row in rows.OfType<JsonObject>())
        {
            if (row["configSchema"] is not JsonObject schema) continue;
            schema.Remove("credentialReadable");
            schema.Remove("credentialRestartRequired");
            schema.Remove("credentialLocalOnly");
            if (row["id"]?.ToString() == "deepseek-harness" && schema["protocol"]?.ToString() == "dsh_headless")
                matches.Add(schema);
        }
        if (localFleet == null || matches.Count != 1 || report["protocol"]?.ToString() != "executor-runtime/v1") return;
        var target = matches[0];
        try
        {
            var bot = localFleet.Read(localFleet.CurrentId);
            target["credentialLocalOnly"] = IsLocalOnly(bot);
            if (bot.Get(ProtectedKey).Length > 0) target["credentialReadable"] = CanReuse(bot);
            var status = BotFleet.State<BridgeRuntimeStatus>(bot.Home, "status.json");
            var audit = BotFleet.State<BridgeRuntimeAuditRecord>(bot.Home, "bridge-runtime-audit.json");
            var pid = BotFleet.Pid(bot.Home, "bridge.pid");
            if (status == null || status.Pid != pid || audit == null || string.IsNullOrWhiteSpace(status.RunId)) return;
            var now = DateTimeOffset.UtcNow;
            if (!BridgePanelStatus.IsCurrent(status, audit, MainForm.IsBridgeProcessAlive(pid), now)
                || !DateTimeOffset.TryParse(audit.StartedAt, out var started)
                || !DateTimeOffset.TryParse(report["updatedAt"]?.ToString(), out var reported)
                || reported < started || reported > now.AddSeconds(5)) return;
            var path = Path.Combine(bot.Home, "config.env");
            var lastWrite = File.GetLastWriteTimeUtc(path);
            if (!File.Exists(path) || localFleet.Read(bot.Id).Revision != bot.Revision)
            {
                target.Remove("credentialReadable");
                target.Remove("credentialLocalOnly");
                return;
            }
            // A later save may also have changed unrelated settings. No credential
            // fingerprint is sent to the browser or stored in a second file.
            target["credentialRestartRequired"] = lastWrite > started.UtcDateTime;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException or JsonException or DecoderFallbackException)
        {
            // A missing, changing or unreadable snapshot cannot confirm a running configuration.
        }
    }

    internal static bool IsLocalOnly(BotFleet.Profile bot)
    {
        var route = bot.Get("CTI_LOCAL_LLM_ROUTER_MODE").Trim().ToLowerInvariant();
        if (route is "hybrid" or "codex_only") return false;
        return route == "local_only" ||
            MainForm.ReadModelSetting(bot.Lines, "CTI_LOCAL_LLM_FALLBACK_TO_CODEX") is not (null or "true");
    }

    internal static string? Blocker(BotFleet.Profile bot)
    {
        if (!Installed()) return "未检测到 DeepSeek Harness 桌面版内置 CLI，请先在本机安装";
        if (IsLocalOnly(bot))
            return "仅本地模式禁止使用 DeepSeek Harness 云端模型";
        if (bot.Get(ExecutorSettings.ModelKey) is not ("" or DeepSeek.Flash or DeepSeek.Pro))
            return "请在设置页核对 DeepSeek Harness 的模型";
        return bot.Get(ProtectedKey).Length is < 64 or > 4096 ? "请在此机器人的「设置」中配置 DeepSeek Harness 模型接入" : null;
    }

    internal static bool Configure(BotFleet.Profile bot, string key, bool clear)
    {
        RequireApp(bot);
        if (clear)
        {
            if (key.Length != 0) throw new InvalidOperationException("不能同时清除和填写密钥。");
            bot.Set(ProtectedKey, "");
            return true;
        }
        if (key.Length == 0) return false;
        if (!Regex.IsMatch(key, @"\Ask-[A-Za-z0-9_-]{12,240}\z"))
            throw new InvalidOperationException("请填写以 sk- 开头的 DeepSeek 模型密钥，不能包含空格或换行。");
        bot.Set(ProtectedKey, DeepSeek.Protect(key, Entropy(bot)));
        return true;
    }
}

internal sealed partial class MainForm
{
    private async Task<SettingsSnapshot> ConfigureDshModelAsync(JsonElement payload, bool local)
    {
        DshModelAccess.RequireLocal(payload, local);
        var bot = _fleet.Read(_fleet.CurrentId);
        DshModelAccess.RequireApp(bot);
        await Task.Yield();
        using var dialog = new Form
        {
            Text = "DeepSeek Harness 模型接入 · " + bot.Name, Font = Font, AutoScaleMode = AutoScaleMode.Dpi,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
            ShowInTaskbar = false, StartPosition = FormStartPosition.CenterParent, ClientSize = new Size(554, 248)
        };
        var saved = bot.Get(DshModelAccess.ProtectedKey).Length > 0;
        var readable = saved && DshModelAccess.CanReuse(bot);
        var key = new TextBox { Left = 20, Top = 88, Width = 514, MaxLength = 256, UseSystemPasswordChar = true,
            PlaceholderText = readable ? "自动使用本机凭证，只有更换时才需填写" : "DeepSeek 模型 API Key（sk-…）" };
        var clear = new CheckBox { Left = 20, Top = 125, Width = 510, Text = "清除此机器人的 Harness 模型密钥", Enabled = saved };
        clear.CheckedChanged += (_, _) =>
        {
            if (clear.Checked) key.Clear();
            key.Enabled = !clear.Checked;
        };
        var save = new Button { Text = "保存", Left = 436, Top = 196, Width = 98, Height = 34 };
        var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Left = 326, Top = 196, Width = 98, Height = 34 };
        dialog.Controls.AddRange([
            new Label { Left = 20, Top = 14, Width = 515, Height = 69,
                Text = (readable ? "此机器人的本机凭证可读取，无需重复填写。" : saved ? "本机凭证无法读取，请核对 Windows 账号及应用绑定。" : "首次接入需填写一次模型密钥，不沿用桌面登录。")
                    + "任务所需上下文将发往 DeepSeek 官方服务，按用量计费。" },
            key, clear,
            new Label { Left = 20, Top = 157, Width = 515, Height = 32, Text = "凭证仅供此机器人使用。更改或清除后，请重启此机器人的 Bridge。" },
            save, cancel
        ]);
        dialog.AcceptButton = save;
        dialog.CancelButton = cancel;
        save.Click += (_, _) =>
        {
            try
            {
                if (DshModelAccess.Configure(bot, key.Text, clear.Checked)) _fleet.SaveCurrent(bot);
                CompleteLocalEditor(dialog);
            }
            catch (InvalidOperationException ex) { LocalEditorError(dialog, ex.Message); }
            catch { LocalEditorError(dialog, "保存失败，请刷新并核对机器人的配置。"); }
        };
        try { await ShowEditorAsync(dialog); }
        finally { if (!key.IsDisposed) key.Clear(); }
        LoadConfig();
        return GetSettingsSnapshot();
    }
}
