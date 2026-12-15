using System.Text.Json;

namespace ClaudeToImControlPanel;

/// <summary>
/// 统一解析控制面板当前对应的 suite 源码根目录。
/// 允许显式覆盖，但默认优先当前 worktree/运行程序集祖先，避免外部路径抢占当前开发入口。
/// </summary>
internal static class SuiteTargetResolver
{
    private enum PanelOriginKind { Installed, UnverifiedInstallation, Portable, Development }
    private sealed record PanelOrigin(string Root, PanelOriginKind Kind, string? InstalledHome = null);
    internal sealed record PanelRuntimeTarget(string DistributionDirectory, string Label);
    internal sealed record PanelCatalogTarget(string Root, string ManifestRoot, string ConfigRoot, bool Installed)
    {
        internal string McpDirectory => Path.Combine(ManifestRoot, "mcp.d");
        internal string ResourceRoot(string? configuredCompanion)
        {
            var companion = configuredCompanion?.Trim();
            return Installed && Path.IsPathFullyQualified(companion ?? "")
                && File.Exists(Path.Combine(companion!, "suite.manifest.json"))
                ? Path.GetFullPath(companion!) : Root;
        }
    }

    internal static string ResolveRuntimeHome(string? explicitHome, string userProfile)
    {
        var home = string.IsNullOrWhiteSpace(explicitHome)
            ? Path.Combine(userProfile, ".claude-to-im")
            : explicitHome.Trim();
        if (!Path.IsPathFullyQualified(home))
            throw new InvalidOperationException("CTI_HOME 必须是完整的绝对路径。");
        return Path.TrimEndingDirectorySeparator(Path.GetFullPath(home));
    }

    public static string DescribePanelLocation(string appBaseDirectory, string userProfile)
    {
        var directory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(appBaseDirectory));
        return FindPanelOrigin(directory, userProfile) switch
        {
            { Kind: PanelOriginKind.Installed } origin => $"已安装版 · {origin.InstalledHome}",
            { Kind: PanelOriginKind.UnverifiedInstallation } => "安装副本 · 发布标记未核实",
            { Kind: PanelOriginKind.Portable } => "便携版",
            { Kind: PanelOriginKind.Development } => $"开发版 · {Path.GetFileName(directory)}",
            _ => $"独立副本 · {Path.GetFileName(directory)}",
        };
    }

    internal static PanelRuntimeTarget? ResolvePanelRuntime(string appBaseDirectory, string userProfile, string explicitSuiteRoot)
        => ResolvePanelTarget(appBaseDirectory, userProfile, explicitSuiteRoot)?.Runtime;

    internal static PanelCatalogTarget? ResolvePanelCatalog(string appBaseDirectory, string userProfile, string explicitSuiteRoot)
        => ResolvePanelTarget(appBaseDirectory, userProfile, explicitSuiteRoot)?.Catalog;

    private static (PanelRuntimeTarget Runtime, PanelCatalogTarget Catalog)? ResolvePanelTarget(
        string appBaseDirectory, string userProfile, string explicitSuiteRoot)
    {
        var directory = Path.TrimEndingDirectorySeparator(Path.GetFullPath(appBaseDirectory));
        var origin = FindPanelOrigin(directory, userProfile);
        if (origin is { Kind: PanelOriginKind.Installed })
            return (new(Path.Combine(origin.Root, "dist"), $"已安装版 · {origin.InstalledHome}"),
                new(origin.Root, origin.Root, Path.Combine(origin.Root, "config"), Installed: true));
        if (origin is { Kind: PanelOriginKind.UnverifiedInstallation }) return null;
        if (origin is { Kind: PanelOriginKind.Portable }) return FromSuite(origin.Root, "便携版");

        var explicitCandidates = new List<string>();
        AddCandidate(explicitCandidates, explicitSuiteRoot);
        var root = explicitCandidates.FirstOrDefault(candidate => IsSuiteRoot(candidate) && !IsPortableRoot(candidate)) ?? origin?.Root;
        return root is null ? null : FromSuite(root, "开发版");

        static (PanelRuntimeTarget, PanelCatalogTarget) FromSuite(string root, string label)
        {
            var config = Path.Combine(root, "config");
            return (new(Path.Combine(root, "packages", "bridge-runtime", "dist"), label),
                new(root, config, config, Installed: false));
        }
    }

    internal static string RequirePanelRuntimeCli(PanelRuntimeTarget? target, string cliFileName, string feature)
    {
        if (target is null) throw new InvalidOperationException($"当前窗口未关联{feature} Runtime。请打开对应版本的面板。");
        var cli = Path.Combine(target.DistributionDirectory, cliFileName);
        if (!Path.IsPathFullyQualified(cli) || !File.Exists(cli))
            throw new InvalidOperationException($"{target.Label}缺少{feature} Runtime。请构建或更新这一版本。");
        return cli;
    }

    internal static string RequirePanelBridgeLauncher(PanelRuntimeTarget? target)
    {
        RequirePanelRuntimeCli(target, "daemon.mjs", "Bridge");
        var scripts = Path.Combine(Path.GetDirectoryName(target!.DistributionDirectory)!, "scripts");
        foreach (var name in new[] { "daemon.ps1", "supervisor-windows.ps1", "workflow-drain.ps1" })
            if (!File.Exists(Path.Combine(scripts, name)))
                throw new InvalidOperationException($"{target.Label}缺少配套的 Bridge 启动脚本，请更新这一版本。");
        return Path.Combine(scripts, "daemon.ps1");
    }

    private static PanelOrigin? FindPanelOrigin(string directory, string userProfile)
    {
        if (!string.IsNullOrWhiteSpace(userProfile))
        {
            foreach (var homeName in new[] { ".codex", ".claude" })
            {
                var root = Path.Combine(userProfile, homeName, "skills", "claude-to-im");
                var installed = Path.Combine(root, "dist", "control-panel");
                if (string.Equals(directory, installed, StringComparison.OrdinalIgnoreCase))
                    return new(root, PanelOriginKind.Installed, homeName);
            }
        }

        // A deployed copy can run under a different Windows account. The
        // relative layout and shipped identity then bind it to its own Runtime.
        var installation = FindMarkedInstallation(directory);
        if (installation is not null) return installation;

        var ancestors = new List<string>();
        AddAncestors(ancestors, directory);
        foreach (var candidate in ancestors)
        {
            // Portable packages have their own suite marker, including inside the development tree.
            if (IsPortableRoot(candidate)) return new(candidate, PanelOriginKind.Portable);
            if (IsSuiteRoot(candidate)) return new(candidate, PanelOriginKind.Development);
        }

        return null;
    }

    private static PanelOrigin? FindMarkedInstallation(string directory)
    {
        var panel = new DirectoryInfo(directory);
        var distribution = panel.Parent;
        var skill = distribution?.Parent;
        var skills = skill?.Parent;
        var tool = skills?.Parent;
        if (!string.Equals(panel.Name, "control-panel", StringComparison.OrdinalIgnoreCase)
            || !string.Equals(distribution?.Name, "dist", StringComparison.OrdinalIgnoreCase)
            || !string.Equals(skill?.Name, "claude-to-im", StringComparison.OrdinalIgnoreCase)
            || !string.Equals(skills?.Name, "skills", StringComparison.OrdinalIgnoreCase)
            || !(string.Equals(tool?.Name, ".codex", StringComparison.OrdinalIgnoreCase)
                || string.Equals(tool?.Name, ".claude", StringComparison.OrdinalIgnoreCase))) return null;

        var unverified = new PanelOrigin(skill!.FullName, PanelOriginKind.UnverifiedInstallation);
        try
        {
            var marker = Path.Combine(skill.FullName, ".suite-release.json");
            if ((File.GetAttributes(marker) & FileAttributes.ReparsePoint) != 0) return unverified;
            using var stream = File.Open(marker, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (stream.Length is < 2 or > 262_144) return unverified;
            using var json = JsonDocument.Parse(stream, new JsonDocumentOptions { MaxDepth = 16 });
            var root = json.RootElement;
            if (root.GetProperty("schema").GetString() != "codex-im-suite/release-fingerprint/v1"
                || root.GetProperty("targetName").GetString() != "live runtime skill"
                || root.GetProperty("targetRole").GetString() != "runtime copy generated from suite"
                || root.GetProperty("suite").GetProperty("name").GetString() != "codex-im-suite") return unverified;
            return new(skill.FullName, PanelOriginKind.Installed, tool!.Name);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException
            or JsonException or InvalidOperationException or KeyNotFoundException)
        {
            return unverified;
        }
    }

    public static string Resolve(
        string explicitRoot,
        string currentDirectory,
        string appBaseDirectory,
        string userProfile,
        string skillDir)
    {
        var candidates = new List<string>();
        AddCandidate(candidates, explicitRoot);
        AddAncestors(candidates, currentDirectory);
        AddAncestors(candidates, appBaseDirectory);
        AddCandidate(candidates, Path.Combine(currentDirectory, "codex-im-suite"));
        AddCandidate(candidates, Path.Combine(userProfile, "Documents", "New project", "codex-im-suite"));
        AddCandidate(candidates, Path.Combine(skillDir, "codex-im-suite"));

        foreach (var candidate in candidates.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (IsSuiteRoot(candidate)) return Path.GetFullPath(candidate);
        }
        return "";
    }

    private static void AddAncestors(List<string> candidates, string startPath)
    {
        if (string.IsNullOrWhiteSpace(startPath)) return;
        DirectoryInfo? current;
        try { current = new DirectoryInfo(Path.GetFullPath(startPath)); }
        catch { return; }
        for (var depth = 0; current is not null && depth < 12; depth += 1, current = current.Parent)
        {
            AddCandidate(candidates, current.FullName);
        }
    }

    private static void AddCandidate(List<string> candidates, string value)
    {
        if (string.IsNullOrWhiteSpace(value)) return;
        try { candidates.Add(Path.GetFullPath(value.Trim())); }
        catch { }
    }

    private static bool IsSuiteRoot(string candidate)
        => File.Exists(Path.Combine(candidate, "suite.manifest.json"))
           && File.Exists(Path.Combine(candidate, "scripts", "publish-backup.ps1"));

    private static bool IsPortableRoot(string candidate)
        => File.Exists(Path.Combine(candidate, "suite.manifest.json"))
           && File.Exists(Path.Combine(candidate, "CodexImSuiteControlPanel.exe"));
}
