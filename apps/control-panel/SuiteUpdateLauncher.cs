using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

// The update window must outlive the panel it can replace. Never dispatch an
// update command, an executable path or a URL from a web request.
internal static class SuiteUpdateLauncher
{
    private static readonly string User = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    private static readonly string Root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodexImSuite", "updates");
    private static readonly string[] Files = ["suite-update.ps1", "suite-update-center.ps1", "suite-update-engine.ps1",
        "suite-update-lifecycle.ps1", "live-reviewed-deployment.ps1"];

    internal static bool IsTarget(string panel, string runtime, string state)
    {
        var expected = Path.Combine(User, ".codex", "skills", "claude-to-im");
        static bool Same(string left, string right) => Path.IsPathFullyQualified(left)
            && string.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(left)), right, StringComparison.OrdinalIgnoreCase);
        return Same(panel, Path.Combine(expected, "dist", "control-panel")) && Same(runtime, expected)
            && Same(state, Path.Combine(User, ".claude-to-im"));
    }

    internal static string? Shell() => new[] {
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "PowerShell", "7", "pwsh.exe"),
        Path.Combine(User, ".cache", "codex-runtimes", "codex-primary-runtime", "dependencies", "native", "powershell", "pwsh.exe")
    }.FirstOrDefault(File.Exists);

    private static void CheckDirectory(string path)
    {
        for (var d = new DirectoryInfo(path); d is not null; d = d.Parent)
            if (d.LinkTarget is not null || (d.Exists && d.Attributes.HasFlag(FileAttributes.ReparsePoint)))
                throw new IOException("更新工具目录包含重定向。");
    }

    internal static string Stage(string root)
    {
        var assembly = typeof(SuiteUpdateLauncher).Assembly;
        var bytes = Files.Select(file => {
            using var stream = assembly.GetManifestResourceStream("SuiteUpdates." + file)
                ?? throw new InvalidDataException("安装版缺少更新工具。");
            using var buffer = new MemoryStream();
            stream.CopyTo(buffer);
            return buffer.ToArray();
        }).ToArray();
        var key = Convert.ToHexString(SHA256.HashData(bytes.SelectMany(b => SHA256.HashData(b)).ToArray()));
        var dir = Path.Combine(root, "agents", key);
        CheckDirectory(dir);
        Directory.CreateDirectory(dir);
        for (var i = 0; i < Files.Length; i++)
        {
            var file = Path.Combine(dir, Files[i]);
            if (!File.Exists(file))
            {
                using var output = new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                output.Write(bytes[i]);
            }
            var info = new FileInfo(file);
            if (info.LinkTarget is not null || info.Attributes.HasFlag(FileAttributes.ReparsePoint)
                || info.Length != bytes[i].Length || !bytes[i].AsSpan().SequenceEqual(File.ReadAllBytes(file)))
                throw new IOException("更新工具文件与面板发行包不一致。");
        }
        return dir;
    }

    internal static async Task LaunchAsync(bool open, string panel, string runtime, string state)
    {
        if (!IsTarget(panel, runtime, state)) throw new InvalidOperationException("请在本机默认安装版打开更新中心。");
        if (!open && !File.Exists(Path.Combine(Root, "catalog.dpapi"))) return;
        var shell = Shell() ?? throw new InvalidOperationException("缺少 PowerShell 7.2 或更高版本。");
        var dir = Stage(Root);
        var start = new ProcessStartInfo(shell) { UseShellExecute = false, CreateNoWindow = true,
            // SW_HIDE also suppresses the first WinForms window. CreateNoWindow
            // suppresses only the console; background queue checks stay hidden.
            WindowStyle = open ? ProcessWindowStyle.Normal : ProcessWindowStyle.Hidden, WorkingDirectory = dir };
        foreach (var arg in new[] { "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-File",
                     Path.Combine(dir, open ? "suite-update-center.ps1" : "suite-update.ps1") }) start.ArgumentList.Add(arg);
        if (!open) { start.ArgumentList.Add("-Action"); start.ArgumentList.Add("Kick"); }
        start.Environment["CTI_HOME"] = state;
        using var child = Process.Start(start) ?? throw new InvalidOperationException("未能启动版本检查。");
        if (!open) return;
        var elapsed = Stopwatch.StartNew();
        while (elapsed.Elapsed < TimeSpan.FromSeconds(15))
        {
            child.Refresh();
            if (child.HasExited) break;
            if (child.MainWindowHandle != IntPtr.Zero && child.MainWindowTitle == "Codex IM Suite · 更新中心") return;
            await Task.Delay(180);
        }
        throw new InvalidOperationException("未确认更新中心窗口已显示。请先检查已打开的窗口。");
    }

    // A non-authoritative display projection. Operations read the DPAPI catalog and recheck bytes.
    internal static WebLiveSyncStatus GetSummary(string commit)
    {
        var file = Path.Combine(Root, "display.json");
        var shell = Shell() is not null;
        WebLiveSyncStatus Show(string status, string text) => new(status, "", commit, "", text, false,
            shell ? "更新中心会重新核对安装包、服务和回退记录。" : "需要 PowerShell 7.2 或以上版本。",
            CanOpenUpdateCenter: shell);
        if (!shell) return Show("unavailable", "更新中心需要 PowerShell 7.2 或以上版本");
        if (!File.Exists(file)) return Show("missing", "尚未登记运行版");
        try
        {
            CheckDirectory(Root);
            if (new FileInfo(file) is { Length: > 4096 } or { LinkTarget: not null }) throw new InvalidDataException();
            using var doc = JsonDocument.Parse(File.ReadAllBytes(file));
            var data = doc.RootElement;
            string Version(string key) => data.GetProperty(key).GetString() is { } v
                && Regex.IsMatch(v, @"\A[0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9}\z") ? v : "";
            var current = Version("current");
            var next = Version("available");
            if (data.GetProperty("interrupted").GetBoolean()) return Show("error", "更新中 · 请在更新中心核对进度");
            if (data.GetProperty("pending").GetBoolean()) return Show("outdated", $"等待空闲更新至 {next}");
            if (next.Length > 0) return Show("outdated", $"可更新至 {next}");
            return current.Length > 0 ? Show("current", $"运行版 {current} · 上次验收通过") : Show("missing", "暂无已验证版本");
        }
        catch { return Show("error", "请在更新中心重新检查版本"); }
    }
}
