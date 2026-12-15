using System.Text.Json;

namespace ClaudeToImControlPanel;

internal static class AIBridgePanelGateway
{
    internal const string UnitId = "tool.aibridge";
    internal const int MaxProjects = 8;

    internal sealed record Target(string Id, string Root, string Cli);

    internal static Target[] SelectTargets(ProjectRegistrySnapshotContract registry)
    {
        if (!registry.Exists || !string.IsNullOrEmpty(registry.Error)) return [];
        return registry.Projects.Where(project => project.Enabled &&
                string.Equals(project.Type, "unity", StringComparison.OrdinalIgnoreCase))
            .Select(project =>
            {
                try
                {
                    if (!Path.IsPathFullyQualified(project.UnityProjectRoot ?? "") || !Path.IsPathFullyQualified(project.WorkspaceRoot))
                        return new Target(project.Id, "", "");
                    var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(project.UnityProjectRoot!));
                    var workspace = Path.GetFullPath(project.WorkspaceRoot);
                    var relative = Path.GetRelativePath(workspace, root);
                    if (root.StartsWith(@"\\", StringComparison.Ordinal) || Path.IsPathRooted(relative) ||
                        relative.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)[0] == "..")
                        return new Target(project.Id, "", "");
                    return new Target(project.Id, root, Path.Combine(root, ".aibridge", "cli", "AIBridgeCLI.exe"));
                }
                catch (ArgumentException) { return new Target(project.Id, "", ""); }
            }).ToArray();
    }

    internal static bool IsAvailable(Target target)
    {
        if (string.IsNullOrEmpty(target.Cli) || !File.Exists(target.Cli) ||
            !File.Exists(Path.Combine(target.Root, "ProjectSettings", "ProjectSettings.asset"))) return false;
        try
        {
            // The working directory and executable must stay in the registered project. Never discover a CLI through PATH.
            if (File.GetAttributes(target.Cli).HasFlag(FileAttributes.ReparsePoint)) return false;
            for (var directory = new FileInfo(target.Cli).Directory; directory is not null; directory = directory.Parent)
                if (directory.Attributes.HasFlag(FileAttributes.ReparsePoint)) return false;
            foreach (var name in new[] { "commands", "results" })
            {
                var path = Path.Combine(target.Root, ".aibridge", name);
                if (!Directory.Exists(path) || File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) return false;
            }
            return true;
        }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }

    private static IReadOnlyDictionary<string, string?> ChildEnvironment(string root)
    {
        var environment = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase)
        {
            ["UNITY_PROJECT_ROOT"] = root,
        };
        foreach (var key in new[] { "SystemRoot", "windir", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "TEMP", "TMP", "ProgramFiles" })
        {
            var value = Environment.GetEnvironmentVariable(key);
            if (!string.IsNullOrEmpty(value)) environment[key] = value;
        }
        return environment;
    }

    internal static async Task<(bool Connected, string Detail)> CheckAsync(Target target, CancellationToken cancellationToken,
        Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>>? execute = null)
    {
        if (!IsAvailable(target)) return (false, "CLI 不可用：请核对项目根目录及项目内安装");
        try
        {
            var invocation = new RuntimeCliInvocation(target.Cli, ["editor", "get_state", "--timeout", "5000", "--raw"],
                target.Root, ChildEnvironment(target.Root), 12_000, CancellationToken: cancellationToken,
                InheritEnvironment: false, StrictUtf8: true);
            return Interpret(await (execute ?? RuntimeCliProcess.ExecuteAsync)(invocation));
        }
        catch (TimeoutException) { return (false, "CLI 超时，未确认编辑器回包"); }
        catch (OperationCanceledException) { throw; }
        catch (Exception ex) when (ex is InvalidOperationException or IOException or System.Text.DecoderFallbackException)
        {
            return (false, "CLI 启动或输出失败，未确认编辑器回包");
        }
    }

    internal static (bool Connected, string Detail) Interpret(RuntimeCliExecutionResult execution)
    {
        if (execution.ExitCode == unchecked((int)0xC0000142)) return (false, "CLI 启动失败：Windows DLL 初始化失败（0xC0000142）");
        try
        {
            using var doc = JsonDocument.Parse(execution.Stdout, new JsonDocumentOptions { MaxDepth = 12 });
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object || !HasUniqueKeys(root) || !root.TryGetProperty("success", out var success))
                return (false, "CLI 未返回有效状态");
            if (success.ValueKind == JsonValueKind.False && root.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String)
            {
                var message = error.GetString() ?? "";
                if (message.StartsWith("Timeout waiting for result", StringComparison.Ordinal)) return (false, "编辑器未在 5 秒内回包");
                if (message == "Unity is blocked by a modal dialog.") return (false, "Unity 有模态弹窗，请在编辑器处理");
            }
            if (execution.ExitCode == 0 && success.ValueKind == JsonValueKind.True &&
                root.TryGetProperty("data", out var data) && data.ValueKind == JsonValueKind.Object && HasUniqueKeys(data) &&
                TryReadFlag(data, "isPlaying", out var playing) && TryReadFlag(data, "isCompiling", out var compiling) &&
                TryReadFlag(data, "isUpdating", out var updating))
                return (true, $"已回包 · {(playing ? "运行模式" : "编辑模式")} · {(compiling ? "正在编译" : updating ? "正在刷新" : "空闲")}");
        }
        catch (JsonException) { }
        return (false, execution.ExitCode == 0 ? "CLI 未返回有效状态" : $"CLI 执行失败（退出码 0x{execution.ExitCode:X8}）");
    }

    private static bool HasUniqueKeys(JsonElement obj)
    {
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return obj.EnumerateObject().All(property => names.Add(property.Name));
    }

    private static bool TryReadFlag(JsonElement obj, string name, out bool flag)
    {
        flag = false;
        if (!obj.TryGetProperty(name, out var value) || value.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false;
        flag = value.GetBoolean();
        return true;
    }
}
