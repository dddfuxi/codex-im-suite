using System.Text;
using System.Text.Json;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class SuiteTargetResolverTests
{
    [Fact]
    public void RuntimeHomeHonorsAnExplicitAbsolutePathAndRejectsRelativeOverrides()
    {
        var profile = Path.Combine(Path.GetTempPath(), "cti-fixture-profile");
        var home = Path.Combine(profile, "separate state");
        Assert.Equal(Path.Combine(profile, ".claude-to-im"), SuiteTargetResolver.ResolveRuntimeHome(null, profile));
        Assert.Equal(home, SuiteTargetResolver.ResolveRuntimeHome(Path.Combine(home, "."), profile));
        Assert.Throws<InvalidOperationException>(() => SuiteTargetResolver.ResolveRuntimeHome("relative-state", profile));
        Assert.Throws<InvalidOperationException>(() => SuiteTargetResolver.ResolveRuntimeHome("\\relative-state", profile));
    }

    [Fact]
    public void PrefersTheCurrentWorktreeOverTheDefaultMainCheckout()
    {
        var root = Path.Combine(Path.GetTempPath(), $"suite-target-resolver-{Guid.NewGuid():N}");
        var worktree = Path.Combine(root, "main", ".worktrees", "feature");
        var defaultMain = Path.Combine(root, "profile", "Documents", "New project", "codex-im-suite");

        try
        {
            CreateSuite(worktree);
            CreateSuite(defaultMain);

            var resolved = SuiteTargetResolver.Resolve(
                explicitRoot: "",
                currentDirectory: worktree,
                appBaseDirectory: Path.Combine(worktree, "apps", "control-panel", "bin", "Release", "net9.0-windows"),
                userProfile: Path.Combine(root, "profile"),
                skillDir: Path.Combine(root, "live-skill"));

            Assert.Equal(Path.GetFullPath(worktree), resolved);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void UsesAnExplicitValidSuiteRootBeforeAutomaticDiscovery()
    {
        var root = Path.Combine(Path.GetTempPath(), $"suite-target-explicit-{Guid.NewGuid():N}");
        var explicitRoot = Path.Combine(root, "explicit");
        var current = Path.Combine(root, "current");

        try
        {
            CreateSuite(explicitRoot);
            CreateSuite(current);

            var resolved = SuiteTargetResolver.Resolve(explicitRoot, current, current, root, Path.Combine(root, "skill"));

            Assert.Equal(Path.GetFullPath(explicitRoot), resolved);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Theory]
    [InlineData(".codex")]
    [InlineData(".claude")]
    public async Task InstalledIsolationCheckRunsItsOwnCliAndDoesNotFallback(string installedHome)
    {
        var root = Path.Combine(Path.GetTempPath(), $"suite-target-installed-{Guid.NewGuid():N}");
        var profile = Path.Combine(root, "profile");
        var skill = Path.Combine(profile, installedHome, "skills", "claude-to-im");
        var panelDirectory = Path.Combine(skill, "dist", "control-panel");
        var development = Path.Combine(root, "development");
        try
        {
            Directory.CreateDirectory(panelDirectory);
            CreateSuite(development);
            var developmentCli = CreateIsolationCli(Path.Combine(development, "packages", "bridge-runtime", "dist"), "passed");
            var installedCli = CreateIsolationCli(Path.Combine(skill, "dist"), "not_configured");
            using var payload = JsonDocument.Parse("{}");
            var result = await LocalIsolationCheckGateway.CheckAsync(LocalIsolationCheckGateway.ModelCommand, panelDirectory,
                profile, development, root, payload.RootElement, CancellationToken.None);
            Assert.Equal("not_configured", Assert.IsType<IsolatedModelCheckResult>(result).Status);
            File.Delete(installedCli);
            var unavailable = await Assert.ThrowsAsync<InvalidOperationException>(() => LocalIsolationCheckGateway.CheckAsync(
                LocalIsolationCheckGateway.ModelCommand, panelDirectory, profile, development, root, payload.RootElement, CancellationToken.None));
            Assert.Contains($"已安装版 · {installedHome}", unavailable.Message);
            Assert.True(File.Exists(developmentCli));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void CopiedInstallationRequiresItsOwnReleaseMarkerEvenWhenADevelopmentRootIsSet()
    {
        var root = Path.Combine(Path.GetTempPath(), $"suite-target-installation-copy-{Guid.NewGuid():N}");
        var profile = Path.Combine(root, "other-profile");
        var skill = Path.Combine(root, "copy", ".codex", "skills", "claude-to-im");
        var dist = Path.Combine(skill, "dist");
        var directory = Path.Combine(dist, "control-panel");
        var development = Path.Combine(root, "development");
        try
        {
            Directory.CreateDirectory(directory);
            CreateSuite(development);
            var marker = Path.Combine(skill, ".suite-release.json");
            Assert.Null(SuiteTargetResolver.ResolvePanelRuntime(directory, profile, development));
            Assert.Null(SuiteTargetResolver.ResolvePanelCatalog(directory, profile, development));
            File.WriteAllText(marker, """{"schema":"codex-im-suite/release-fingerprint/v1","targetName":"installer payload","targetRole":"runtime copy generated from suite","suite":{"name":"codex-im-suite"}}""");
            Assert.Null(SuiteTargetResolver.ResolvePanelRuntime(directory, profile, development));
            File.WriteAllText(marker, """{"schema":"codex-im-suite/release-fingerprint/v1","targetName":"live runtime skill","targetRole":"runtime copy generated from suite","suite":{"name":"codex-im-suite"}}""");
            Assert.Equal(dist, SuiteTargetResolver.ResolvePanelRuntime(directory, profile, development)?.DistributionDirectory);
            Assert.Contains("已安装版", SuiteTargetResolver.DescribePanelLocation(directory, profile));
            var catalog = Assert.IsType<SuiteTargetResolver.PanelCatalogTarget>(
                SuiteTargetResolver.ResolvePanelCatalog(directory, profile, development));
            Assert.Equal(Path.Combine(skill, "mcp.d"), catalog.McpDirectory);
            Assert.Equal(Path.Combine(skill, "config"), catalog.ConfigRoot);
            Assert.Equal(skill, catalog.ResourceRoot(null));
            Assert.Equal(development, catalog.ResourceRoot(development));

            File.WriteAllText(marker, "{" + new string(' ', 262_144));
            Assert.Null(SuiteTargetResolver.ResolvePanelRuntime(directory, profile, development));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void PortableIsolationCheckBindsToThePackagedRootInsideAWorktree()
    {
        var root = Path.Combine(Path.GetTempPath(), $"suite-target-portable-{Guid.NewGuid():N}");
        var portable = Path.Combine(root, "release", "portable");
        try
        {
            CreateSuite(root);
            CreateSuite(portable);
            File.WriteAllText(Path.Combine(portable, "CodexImSuiteControlPanel.exe"), "fixture");
            Assert.Equal("便携版", SuiteTargetResolver.DescribePanelLocation(portable, root));
            var target = SuiteTargetResolver.ResolvePanelRuntime(portable, root, root);
            Assert.NotNull(target);
            Assert.Equal(Path.Combine(portable, "packages", "bridge-runtime", "dist"), target.DistributionDirectory);
            var catalog = Assert.IsType<SuiteTargetResolver.PanelCatalogTarget>(
                SuiteTargetResolver.ResolvePanelCatalog(portable, root, root));
            Assert.Equal(Path.Combine(portable, "config", "mcp.d"), catalog.McpDirectory);
            Assert.Equal(portable, catalog.ResourceRoot(root));
            var runtime = Path.GetDirectoryName(target.DistributionDirectory)!;
            var scripts = Path.Combine(runtime, "scripts");
            Directory.CreateDirectory(target.DistributionDirectory);
            Directory.CreateDirectory(scripts);
            File.WriteAllText(Path.Combine(target.DistributionDirectory, "daemon.mjs"), "fixture");
            File.WriteAllText(Path.Combine(scripts, "daemon.ps1"), "fixture");
            Assert.Throws<InvalidOperationException>(() => SuiteTargetResolver.RequirePanelBridgeLauncher(target));
            File.WriteAllText(Path.Combine(scripts, "supervisor-windows.ps1"), "fixture");
            File.WriteAllText(Path.Combine(scripts, "workflow-drain.ps1"), "fixture");
            Assert.Equal(Path.Combine(scripts, "daemon.ps1"), SuiteTargetResolver.RequirePanelBridgeLauncher(target));
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    [Fact]
    public void DevelopmentIsolationCheckUsesItsWorktreeAndStandaloneNeedsAnExplicitRoot()
    {
        var root = Path.Combine(Path.GetTempPath(), $"suite-target-isolated-dev-{Guid.NewGuid():N}");
        var worktree = Path.Combine(root, "worktree");
        var snapshot = Path.Combine(root, "unbound-snapshot");
        var profile = Path.Combine(root, "profile");
        try
        {
            CreateSuite(worktree);
            CreateSuite(Path.Combine(profile, "Documents", "New project", "codex-im-suite"));
            var candidate = Path.Combine(worktree, "packages", "bridge-runtime", "dist");
            Assert.Equal(candidate, SuiteTargetResolver.ResolvePanelRuntime(Path.Combine(worktree, "tmp", "panel"), profile, "")?.DistributionDirectory);
            Assert.Null(SuiteTargetResolver.ResolvePanelRuntime(snapshot, profile, ""));
            Assert.Equal(candidate, SuiteTargetResolver.ResolvePanelRuntime(snapshot, profile, worktree)?.DistributionDirectory);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }

    private static string CreateIsolationCli(string dir, string status)
    {
        Directory.CreateDirectory(dir);
        var file = Path.Combine(dir, "local-isolation-check-cli.mjs");
        var output = JsonSerializer.Serialize(new { protocol = "cti-isolated-model-check/v1", status });
        File.WriteAllText(file, $"process.stdout.write({JsonSerializer.Serialize(output)});", new UTF8Encoding(false));
        return file;
    }

    private static void CreateSuite(string root)
    {
        Directory.CreateDirectory(Path.Combine(root, "scripts"));
        File.WriteAllText(Path.Combine(root, "suite.manifest.json"), "{}", new UTF8Encoding(false));
        File.WriteAllText(Path.Combine(root, "scripts", "publish-backup.ps1"), "# fixture", new UTF8Encoding(false));
    }
}
