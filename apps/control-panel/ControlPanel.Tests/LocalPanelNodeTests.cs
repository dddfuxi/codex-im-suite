using ClaudeToImControlPanel;
using Xunit;

namespace ControlPanel.Tests;

public sealed class LocalPanelNodeTests
{
    [Fact]
    public void OnlyLocalNodeIsReportedAndOptionalComponentsCannotTakeItOffline()
    {
        var snapshot = LocalPanelNode.Create("1.0", [
            new("bridge", "", "ok", "", "disconnected"), new("localLlm", "", "error", "离线"),
            new("codex", "", "error", "缺少工具")], [], (2, 1, 1, 1), true, true, DateTimeOffset.UtcNow);
        var node = Assert.Single(snapshot.Nodes);
        Assert.Equal(snapshot.ActiveNodeId, node.NodeId);
        Assert.True(node.IsLocal);
        Assert.Equal("online", node.Status);
        Assert.Contains(node.Capabilities, row => row.Id == "feishu.ws" && row.Status == "offline");
        Assert.Contains(node.Capabilities, row => row.Id == "extension.inventory" && row.Status == "degraded");
        Assert.DoesNotContain(node.Capabilities, row => row.Id != "bridge" && row.Status == "online");
    }

    [Fact]
    public void AStoppedBridgeInvalidatesConnectionAndDoesNotAdvertiseAControlApiOrFilePaths()
    {
        var snapshot = LocalPanelNode.Create("1.0", [new("bridge", "", "warning", @"C:\private", "connected")],
            [], default, true, false, DateTimeOffset.UtcNow);
        var node = Assert.Single(snapshot.Nodes);
        Assert.Empty(node.Host);
        Assert.Contains(node.Capabilities, row => row.Id == "bridge" && row.Status == "offline");
        Assert.Contains(node.Capabilities, row => row.Id == "feishu.ws" && row.Status == "unknown");
        Assert.DoesNotContain(node.Capabilities, row => row.Detail.Contains("private"));
    }
}
