using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class SuiteUpdateLauncherTests
{
    [Fact]
    public void OnlyTheInstalledDesktopCanOpenTheDefaultRuntimeUpdater()
    {
        var user = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var target = Path.Combine(user, ".codex", "skills", "claude-to-im");
        var panel = Path.Combine(target, "dist", "control-panel");
        var state = Path.Combine(user, ".claude-to-im");
        Assert.True(SuiteUpdateLauncher.IsTarget(panel, target, state));
        Assert.False(SuiteUpdateLauncher.IsTarget(panel, target, state + "-other"));
        Assert.False(SuiteUpdateLauncher.IsTarget(panel + "-portable", target, state));
        Assert.False(SuiteUpdateLauncher.IsTarget(panel, target + "-dev", state));
    }

    [Fact]
    public void EmbeddedUpdaterIsCompleteAndTamperingBlocksRelaunch()
    {
        var test = Directory.CreateTempSubdirectory("suite-window-");
        try
        {
            var dir = SuiteUpdateLauncher.Stage(test.FullName);
            Assert.Equal(5, Directory.GetFiles(dir, "*.ps1").Length);
            Assert.Equal(dir, SuiteUpdateLauncher.Stage(test.FullName));
            var target = Path.Combine(dir, "suite-update-engine.ps1");
            var bytes = File.ReadAllBytes(target);
            bytes[^2] ^= 1;
            File.WriteAllBytes(target, bytes);
            Assert.Throws<IOException>(() => SuiteUpdateLauncher.Stage(test.FullName));
        }
        finally { test.Delete(true); }
    }
}
