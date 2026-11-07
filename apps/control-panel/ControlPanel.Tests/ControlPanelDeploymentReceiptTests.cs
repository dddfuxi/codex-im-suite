using ClaudeToImControlPanel;
using System.Text.Json;
using Xunit;

namespace ControlPanel.Tests;

public sealed class ControlPanelDeploymentReceiptTests
{
    [Theory]
    [InlineData("", "")]
    [InlineData("live", "当前 live 文件不一致")]
    [InlineData("published", "当前发布目录不一致")]
    public void ReceiptIsVerifiedAgainstActualPublishedAndLiveFiles(string tamperedTarget, string expectedError)
    {
        var root = Path.Combine(Path.GetTempPath(), "cti-receipt-" + Guid.NewGuid().ToString("N"));
        var published = Path.Combine(root, "published");
        var live = Path.Combine(root, "live");
        Directory.CreateDirectory(published);
        Directory.CreateDirectory(live);
        try
        {
            File.WriteAllText(Path.Combine(published, "CodexImSuiteControlPanel.exe"), "one");
            File.WriteAllText(Path.Combine(live, "CodexImSuiteControlPanel.exe"), "one");
            var actualHash = ControlPanelDeploymentReceipt.ComputeHash(published);
            // Independently calculated with the PowerShell deployment algorithm.
            Assert.Equal("faa8bc42983b42308cc9ce01b9f7ec30454214119d7642d3b137fea5936d8ae2", actualHash);
            File.WriteAllText(Path.Combine(live, ControlPanelDeploymentReceipt.FileName), JsonSerializer.Serialize(new
            {
                schema = "codex-im-suite/control-panel-deployment/v1", mode = "control-panel-only",
                generatedAt = "2026-11-03 17:52:28", sourceHash = actualHash, deployedHash = actualHash
            }));
            if (tamperedTarget.Length > 0)
                File.WriteAllText(Path.Combine(root, tamperedTarget, "CodexImSuiteControlPanel.exe"), "changed");
            var inspection = ControlPanelDeploymentReceipt.Inspect(published, live);
            Assert.True(inspection.HasReceipt);
            Assert.Equal("2026-11-03 17:52:28", inspection.GeneratedAt);
            if (expectedError.Length == 0)
            {
                Assert.Equal("", inspection.Error);
                Assert.Equal("current", ControlPanelDeploymentReceipt.ResolveStatus(false, false, inspection));
            }
            else
            {
                Assert.Contains(expectedError, inspection.Error);
                Assert.Equal("error", ControlPanelDeploymentReceipt.ResolveStatus(false, false, inspection));
            }
        }
        finally { Directory.Delete(root, true); }
    }

    [Fact]
    public void HashExcludesReceiptAndWebViewDataButChangesForPayload()
    {
        var root = Path.Combine(Path.GetTempPath(), "cti-receipt-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(Path.Combine(root, "wwwroot"));
        try
        {
            File.WriteAllText(Path.Combine(root, "wwwroot", "index.html"), "one");
            var first = ControlPanelDeploymentReceipt.ComputeHash(root);
            File.WriteAllText(Path.Combine(root, ControlPanelDeploymentReceipt.FileName), "noise");
            Directory.CreateDirectory(Path.Combine(root, "CodexImSuiteControlPanel.exe.WebView2"));
            File.WriteAllText(Path.Combine(root, "CodexImSuiteControlPanel.exe.WebView2", "cache"), "noise");
            Assert.Equal(first, ControlPanelDeploymentReceipt.ComputeHash(root));
            File.WriteAllText(Path.Combine(root, "wwwroot", "index.html"), "two");
            Assert.NotEqual(first, ControlPanelDeploymentReceipt.ComputeHash(root));
        }
        finally { Directory.Delete(root, true); }
    }

    [Fact]
    public void StatusKeepsBridgeDivergedWhenPanelMatches()
    {
        var inspection = new ControlPanelDeploymentInspection(true, "2026-11-03 17:52:28", "");
        Assert.Equal("diverged", ControlPanelDeploymentReceipt.ResolveStatus(false, true, inspection));
        Assert.Equal("outdated", ControlPanelDeploymentReceipt.ResolveStatus(true, true, inspection));
    }
}
