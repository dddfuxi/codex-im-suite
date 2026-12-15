using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace ClaudeToImControlPanel;

internal sealed partial class MainForm
{
    private bool _editingProject;
    internal const string ProjectEditorLink = "https://control-panel.local/index.html#manage-registered-projects";

    internal static bool MayOpenProjectEditor(bool initiated, string? top, string? origin, string? target)
        => initiated && target == ProjectEditorLink && ControlPanelDesktopOrigin.IsPanelDocument(top)
            && ControlPanelDesktopOrigin.IsPanelDocument(origin);

    private void OnProjectEditorRequested(object? sender, CoreWebView2NewWindowRequestedEventArgs args)
    {
        if (args.Uri != ProjectEditorLink) return;
        args.Handled = true;
        if (_editingProject || !MayOpenProjectEditor(args.IsUserInitiated, _webView.CoreWebView2.Source,
            args.OriginalSourceFrameInfo?.Source, args.Uri)) return;
        _editingProject = true;
        // Never enter a nested native message loop inside a WebView2 callback.
        BeginInvoke(new Action(async () =>
        {
            try { await EditRegisteredProjectAsync(); }
            catch (VersionedJsonFileException e)
            {
                ProjectAlert(e.Code switch
                {
                    "registry_missing" => "尚无结构化项目注册表。这里仅能修改已有项目。",
                    "json_file_locked" or "json_file_conflict" => "注册表正在使用或已变化。请重新打开后核对。",
                    _ => "项目注册表无法安全读取或保存，请检查文件格式和目录权限。",
                });
            }
            catch (InvalidOperationException e) { ProjectAlert(e.Message); }
            catch { ProjectAlert("未能安全核对配置、目录或 Bridge 状态，请刷新面板后再试。"); }
            finally { _editingProject = false; }
        }));
    }

    private void ProjectAlert(string message) => AddWebActivity("warning", "项目目录与权限", message);

    private FileStream OpenProjectConfig()
    {
        ProjectRegistryEditor.RequirePhysicalPath(_configPath, file: true);
        var stream = new FileStream(_configPath, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (stream.Length <= 4 * 1024 * 1024) return stream;
        stream.Dispose();
        throw new InvalidOperationException("配置文件过大，无法安全核对。");
    }

    internal static ProjectRegistryEditor ReadProjectEditor(string home, string codex, string[] lines)
    {
        string Value(string key, string fallback = "")
        {
            var value = ReadModelSetting(lines, key);
            return string.IsNullOrWhiteSpace(value) ? fallback : value;
        }
        static string[] Roots(string text) => text.Split([',', ';', '|', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var registry = Value("CTI_PROJECT_REGISTRY_PATH", Path.Combine(home, "project-registry.json"));
        var personal = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex");
        return new ProjectRegistryEditor(registry,
            [home, codex, personal, Value("CODEX_HOME", codex), @"E:\cli-md", Value("CTI_MEMORY_REPO_DIR", @"E:\cli-md"),
                Value("CTI_UPLOAD_CACHE_DIR", Path.Combine(home, "runtime", "uploads")), .. Roots(Value("CTI_PROJECT_DENIED_ROOTS"))],
            [.. Roots(Value("CTI_ALLOWED_WORKSPACE_ROOTS")), Value("CTI_DEFAULT_WORKDIR", Path.Combine(home, "workspace"))]);
    }

    internal static bool ProjectBridgeStopped(int exitCode, string output, string errors, string home)
    {
        if (exitCode != 0 || !string.IsNullOrWhiteSpace(errors)) return false;
        var lines = output.Split(['\r','\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var index = lines.Length > 0 && lines[0].StartsWith("Windows Service '", StringComparison.Ordinal)
            && lines[0].EndsWith("': Stopped", StringComparison.Ordinal) ? 1 : 0;
        if (lines.Length <= index || lines[index] != "Bridge is not running") return false;
        var runtime = Path.Combine(home, "runtime");
        foreach (var name in new[] { "bridge.pid", "bridge-supervisor.pid" })
        {
            try { File.GetAttributes(Path.Combine(runtime, name)); return false; }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
        // A stale status.json can survive a normal Windows stop. An extant PID
        // must not be assumed to be stale just because the pid file disappeared.
        try
        {
            var statusPath = Path.Combine(runtime, "status.json");
            ProjectRegistryEditor.RequirePhysicalPath(statusPath, file: true);
            if (new FileInfo(statusPath).Length > 1024 * 1024) return false;
            using var status = JsonDocument.Parse(File.ReadAllBytes(statusPath));
            var root = status.RootElement;
            if (!root.TryGetProperty("pid", out var pid)) return root.GetProperty("running").ValueKind == JsonValueKind.False;
            if (!pid.TryGetInt32(out var number) || number < 1) return false;
            try { using var process = Process.GetProcessById(number); return process.HasExited; }
            catch (ArgumentException) { return true; }
        }
        catch (FileNotFoundException) { return true; }
        catch (DirectoryNotFoundException) { return true; }
    }

    private async Task EditRegisteredProjectAsync()
    {
        ProjectRegistryEditor editor;
        byte[] hash;
        using (var stream = OpenProjectConfig())
        {
            hash = SHA256.HashData(stream);
            stream.Position = 0;
            using var reader = new StreamReader(stream, new UTF8Encoding(false, true), detectEncodingFromByteOrderMarks: false);
            var lines = reader.ReadToEnd().TrimStart('\uFEFF').Split('\n');
            var codex = Environment.GetEnvironmentVariable("CODEX_HOME")
                ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex");
            editor = ReadProjectEditor(_ctiHome, codex, lines);
        }
        var approved = await ShowProjectSelectionAsync(editor);
        if (approved is null) return;
        var result = await RunBridgeLifecycleCommandAsync("status", 15000);
        using (var stream = OpenProjectConfig())
        {
            if (!hash.AsSpan().SequenceEqual(SHA256.HashData(stream)))
                throw new InvalidOperationException("路径设置已变化，请重新打开项目管理。");
            if (!ProjectBridgeStopped(result.ExitCode, result.Stdout, result.Stderr, _ctiHome))
                throw new InvalidOperationException("尚未确认 Bridge 和守护进程都已停止。请先停止服务，再保存项目。");
            editor.Save(approved);
        }
        AddWebActivity("info", "项目目录与权限", "项目已保存。请手动启动 Bridge，已有会话没有切换。");
        await PushWebStateAsync();
    }

    private async Task<RegisteredProjectContract?> ShowProjectSelectionAsync(ProjectRegistryEditor editor)
    {
        var projects = editor.Projects.Where(p => p.Enabled).ToArray();
        if (projects.Length == 0) throw new InvalidOperationException("当前没有已启用的注册项目。");
        using var dialog = new Form { Text = "项目目录与权限", Font = Font, StartPosition = FormStartPosition.CenterParent,
            FormBorderStyle = FormBorderStyle.FixedDialog, MaximizeBox = false, MinimizeBox = false,
            AutoScaleMode = AutoScaleMode.Font, ClientSize = new Size(620, 342), ShowInTaskbar = false };
        void LabelAt(string text, int y) => dialog.Controls.Add(new Label { Text = text, AutoSize = true, Left = 22, Top = y });
        LabelAt("选择已注册项目", 18);
        var list = new ComboBox { Left = 22, Top = 44, Width = 575, DropDownStyle = ComboBoxStyle.DropDownList };
        list.Items.AddRange(projects.Select(p => $"{p.DisplayName}  ·  {p.Id}").ToArray());
        LabelAt("项目根目录", 84);
        var path = new TextBox { Left = 22, Top = 109, Width = 420, ReadOnly = true };
        var choose = new Button { Text = "重新选择目录…", Left = 452, Top = 106, Width = 145, Height = 32 };
        var note = new Label { Left = 22, Top = 144, Width = 575, Height = 38, AutoEllipsis = true, UseMnemonic = false };
        LabelAt("访问权限", 192);
        var mode = new ComboBox { Left = 110, Top = 189, Width = 132, DropDownStyle = ComboBoxStyle.DropDownList };
        mode.Items.AddRange(["只读", "读写"]);
        LabelAt("请先停止 Bridge，保存后手动启动。不会移动文件或切换已有会话。", 239);
        var cancel = new Button { Text = "取消", Left = 330, Top = 282, Width = 108, Height = 36, DialogResult = DialogResult.Cancel };
        var save = new Button { Text = "核对并保存…", Left = 452, Top = 282, Width = 145, Height = 36, Enabled = false };
        dialog.Controls.AddRange([list, path, choose, note, mode, cancel, save]);
        dialog.CancelButton = cancel;
        choose.Enabled = mode.Enabled = false;
        list.SelectedIndexChanged += (_, _) =>
        {
            var p = projects[list.SelectedIndex];
            path.Text = p.WorkspaceRoot;
            mode.SelectedIndex = p.AccessMode == "read_only" ? 0 : 1;
            note.Text = p.UnityProjectRoot == null ? "选择新目录后，请核对项目内容和权限。" :
                "Unity 相对目录：" + Path.GetRelativePath(p.WorkspaceRoot, p.UnityProjectRoot) + "（保持不变）";
            choose.Enabled = mode.Enabled = save.Enabled = true;
        };
        choose.Click += (_, _) =>
        {
            using var picker = new FolderBrowserDialog { Description = "选择项目根目录", UseDescriptionForTitle = true,
                ShowNewFolderButton = false, Multiselect = false };
            if (picker.ShowDialog(dialog) == DialogResult.OK) path.Text = picker.SelectedPath;
        };
        dialog.AcceptButton = save;
        RegisteredProjectContract? selected = null;
        string? reviewed = null;
        void ResetReview()
        {
            reviewed = null;
            save.Text = "核对并保存…";
        }
        list.SelectedIndexChanged += (_, _) => ResetReview();
        mode.SelectedIndexChanged += (_, _) => ResetReview();
        path.TextChanged += (_, _) => ResetReview();
        save.Click += (_, _) =>
        {
            try
            {
                var p = projects[list.SelectedIndex];
                var next = editor.Preview(p.Id, path.Text, mode.SelectedIndex == 1 ? "read_write" : "read_only");
                var summary = $"项目 ID：{p.Id}\n\n原目录：{p.WorkspaceRoot}\n新目录：{next.WorkspaceRoot}\n" +
                    (next.UnityProjectRoot != null ? $"Unity 工程：{next.UnityProjectRoot}\n" : "") +
                    $"\n访问权限：{(p.AccessMode == "read_write" ? "读写" : "只读")} → {mode.Text}\n\n确认保存此项目？";
                if (reviewed != summary)
                {
                    reviewed = summary;
                    save.Text = "确认保存";
                    LocalEditorError(dialog, summary);
                    return;
                }
                selected = next;
                CompleteLocalEditor(dialog);
            }
            catch (Exception e) { ResetReview(); LocalEditorError(dialog, e is InvalidOperationException ? e.Message : "无法核对目录，请重新选择可访问的本机项目。"); }
        };
        return await ShowEditorAsync(dialog) == DialogResult.OK ? selected : null;
    }
}
