using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace ClaudeToImControlPanel;

internal sealed record AgentHomeRequest(string Id);
internal sealed record AgentHomePreview(string Id, string Text);
internal sealed record AgentHomeEntry(string Id, string Name, string Path, bool Exists, string Health);

/// <summary>The five document IDs are the only input. Content never belongs to a state snapshot.</summary>
internal static class AgentHomeDocuments
{
    internal const string Preview = "memory.previewAgentHome";
    internal const string Open = "memory.openAgentHome";
    internal const int MaxBytes = 1024 * 1024;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    internal static readonly IReadOnlyDictionary<string, string> Names = new Dictionary<string, string>(StringComparer.Ordinal)
    {
        ["identity"] = "机器人身份.md",
        ["safety"] = "行为与安全规则.md",
        ["tools"] = "工具与环境.md",
        ["index"] = "记忆总索引.md",
        ["guide"] = "记忆库说明.md",
    };

    internal static AgentHomeEntry[] Inspect(string root) => Names.Select(pair =>
    {
        var path = Path.Combine(root, pair.Value);
        var health = Read(path, out _);
        return new AgentHomeEntry(pair.Key, pair.Value, path, health != "missing", health);
    }).ToArray();

    internal static AgentHomePreview? Execute(string command, JsonElement payload, bool localWebView,
        BotFleet fleet, string defaultRoot, string displayedRoot, Action<string> open)
    {
        if (!localWebView || command is not (Preview or Open))
            throw new InvalidOperationException("请在本机桌面面板查看记忆文档。");
        if (payload.ValueKind != JsonValueKind.Object || payload.EnumerateObject().Count() != 1
            || !payload.TryGetProperty("id", out var id) || id.ValueKind != JsonValueKind.String
            || id.GetString() is not { } key || !Names.TryGetValue(key, out var name))
            throw new InvalidOperationException("请选择固定的记忆文档。");
        var request = new AgentHomeRequest(key);
        try
        {
            // Revalidate the current instance and saved root instead of trusting the UI's path.
            var configured = fleet.Read(fleet.CurrentId).Get("CTI_MEMORY_REPO_DIR");
            var root = string.IsNullOrWhiteSpace(configured) ? defaultRoot : configured;
            if (!Path.IsPathFullyQualified(root) || !Path.IsPathFullyQualified(displayedRoot)
                || !StringComparer.OrdinalIgnoreCase.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)),
                    Path.TrimEndingDirectorySeparator(Path.GetFullPath(displayedRoot))))
                throw new InvalidOperationException();
            var path = Path.Combine(Path.GetFullPath(root), name);
            var health = Read(path, out var text);
            if (command == Preview && health is "utf8" or "suspect")
                return new AgentHomePreview(request.Id, text);
            if (command == Open && health is "utf8" or "suspect" or "empty" or "invalid_utf8" or "replacement" or "nul" or "too_large")
            {
                open(path);
                return null;
            }
        }
        catch (Exception e) when (e is IOException or InvalidOperationException or UnauthorizedAccessException
            or ArgumentException or NotSupportedException or System.ComponentModel.Win32Exception)
        {
            // No filesystem or shell details in the response, logs or activity feed.
        }
        throw new InvalidOperationException("无法安全打开此文档，请刷新后检查当前机器人的记忆目录和文件状态。");
    }

    private static string Read(string path, out string text)
    {
        text = "";
        try
        {
            if (!Path.IsPathFullyQualified(path) || Path.GetPathRoot(path)?.Length != 3
                || path.IndexOf(':', 2) >= 0) return "redirected";
            OwnerPanelStdio.NoLinks(Path.GetDirectoryName(path)!);
            OwnerPanelStdio.NoLinks(path);
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            if (!SingleLinkFile.Check(stream.SafeFileHandle) || !SameFile(stream.SafeFileHandle, path)) return "redirected";
            if (stream.Length > MaxBytes) return "too_large";
            var bytes = new byte[(int)stream.Length];
            stream.ReadExactly(bytes);
            if (stream.ReadByte() != -1) return "unreadable";
            var content = StrictUtf8.GetString(bytes);
            if (content.StartsWith('\uFEFF')) content = content[1..];
            if (string.IsNullOrWhiteSpace(content)) return "empty";
            if (content.Contains('\0')) return "nul";
            if (content.Contains('\uFFFD')) return "replacement";
            text = content;
            // A valid UTF-8 string can still contain text already damaged by earlier transcoding.
            // This is a warning, never permission to rewrite or reinterpret the bytes.
            const string damagedSequences = "\u951F\u65A4\u62F7|\u00EF\u00BF\u00BD|\u00C3\u00A4\u00C2|\u00E6\u0153\u00BA\u00E5\u2122\u00A8";
            return Regex.IsMatch(content, @"\?{5,}|[\uE000-\uF8FF].{0,32}[\uE000-\uF8FF]|(?:" + damagedSequences + ")")
                ? "suspect" : "utf8";
        }
        catch (FileNotFoundException) { return "missing"; }
        catch (DirectoryNotFoundException) { return "missing"; }
        catch (DecoderFallbackException) { return "invalid_utf8"; }
        catch (InvalidOperationException) { return "redirected"; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        { return "unreadable"; }
    }

    // Verify the file actually opened, not just the path inspected before opening it.
    private static bool SameFile(SafeFileHandle handle, string path)
    {
        var expected = @"\\?\" + Path.GetFullPath(path);
        var buffer = new char[expected.Length + 1];
        var length = GetFinalPathNameByHandleW(handle, buffer, (uint)buffer.Length, 0);
        return length == expected.Length && expected.AsSpan().Equals(buffer.AsSpan(0, expected.Length), StringComparison.OrdinalIgnoreCase);
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, [Out] char[] buffer, uint length, uint flags);
}
