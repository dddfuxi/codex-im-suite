using ClaudeToImControlPanel;
using Xunit;

namespace ControlPanel.Tests;

public sealed class AIBridgePanelGatewayTests
{
    [Fact]
    public async Task UsesOnlyLocalRegisteredProjectAndFixedQuery()
    {
        using var sandbox = new TemporaryDirectory();
        var root = Path.Combine(sandbox.Path, "Game With Spaces");
        var cli = Path.Combine(root, ".aibridge", "cli", "AIBridgeCLI.exe");
        Directory.CreateDirectory(Path.GetDirectoryName(cli)!);
        Directory.CreateDirectory(Path.Combine(root, ".aibridge", "commands"));
        Directory.CreateDirectory(Path.Combine(root, ".aibridge", "results"));
        Directory.CreateDirectory(Path.Combine(root, "ProjectSettings"));
        File.WriteAllText(cli, "fixture");
        File.WriteAllText(Path.Combine(root, "ProjectSettings", "ProjectSettings.asset"), "fixture");
        var registry = new ProjectRegistrySnapshotContract("fixture", "", "", true,
        [
            new("st4", "ST4", "unity", sandbox.Path, "read_only", true, root),
            new("other", "Other", "unity", root, "read_only", true, sandbox.Path),
            new("relative", "Relative", "unity", sandbox.Path, "read_only", true, "Game"),
            new("disabled", "Disabled", "unity", sandbox.Path, "read_only", false, root),
            new("node", "Node", "node", sandbox.Path, "read_only", true, root),
        ], "");
        var targets = AIBridgePanelGateway.SelectTargets(registry);
        Assert.Equal(new[] { "st4", "other", "relative" }, targets.Select(target => target.Id));
        var target = Assert.Single(targets, AIBridgePanelGateway.IsAvailable);
        var result = await AIBridgePanelGateway.CheckAsync(target, CancellationToken.None, invocation =>
        {
            Assert.Equal(cli, invocation.FileName);
            Assert.Equal(root, invocation.WorkingDirectory);
            Assert.Equal(root, invocation.Environment["UNITY_PROJECT_ROOT"]);
            Assert.False(invocation.InheritEnvironment);
            Assert.True(invocation.StrictUtf8);
            Assert.Equal(new[] { "editor", "get_state", "--timeout", "5000", "--raw" }, invocation.Arguments);
            return Task.FromResult(new RuntimeCliExecutionResult(0, """
                {"success":true,"data":{"isPlaying":false,"isCompiling":false,"isUpdating":false,"applicationPath":"private"}}
                """, ""));
        });
        Assert.True(result.Connected);
        Assert.Contains("编辑模式", result.Detail);
        Assert.DoesNotContain("private", result.Detail);
    }

    [Theory]
    [InlineData(0, "{\"success\":true,\"data\":{}}", "未返回有效状态")]
    [InlineData(0, "{\"success\":false,\"success\":true,\"data\":{\"isPlaying\":false,\"isCompiling\":false,\"isUpdating\":false}}", "未返回有效状态")]
    [InlineData(1, "{\"success\":true,\"data\":{\"isPlaying\":false,\"isCompiling\":false,\"isUpdating\":false}}", "退出码")]
    [InlineData(-1073741502, "", "DLL 初始化失败")]
    [InlineData(1, "{\"success\":false,\"error\":\"Timeout waiting for result after 5000ms.\"}", "未在 5 秒内回包")]
    public void DoesNotConfirmConnectionWithoutEditorEvidence(int exitCode, string stdout, string detail)
    {
        var result = AIBridgePanelGateway.Interpret(new(exitCode, stdout, "private stderr"));
        Assert.False(result.Connected);
        Assert.Contains(detail, result.Detail);
        Assert.DoesNotContain("private", result.Detail);
    }

    private sealed class TemporaryDirectory : IDisposable
    {
        internal string Path { get; } = Directory.CreateTempSubdirectory("cti-aibridge-tests-").FullName;
        public void Dispose() => Directory.Delete(Path, recursive: true);
    }
}
