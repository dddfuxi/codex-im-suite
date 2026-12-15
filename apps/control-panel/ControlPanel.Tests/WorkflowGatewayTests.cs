using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class WorkflowGatewayTests
{
    [Theory]
    [InlineData(".codex")]
    [InlineData(".claude")]
    public async Task InstalledRetryDoesNotUseTheDevelopmentCli(string home)
    {
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var dev = root.CreateSubdirectory("development");
            File.WriteAllText(Path.Combine(dev.FullName, "suite.manifest.json"), "{}");
            File.WriteAllText(Path.Combine(dev.CreateSubdirectory("scripts").FullName, "publish-backup.ps1"), "");
            var skill = root.CreateSubdirectory(Path.Combine(home, "skills", "claude-to-im"));
            var panel = skill.CreateSubdirectory(Path.Combine("dist", "control-panel"));
            var installed = Path.Combine(skill.CreateSubdirectory("dist").FullName, "workflow-control-cli.mjs");
            var development = Path.Combine(dev.CreateSubdirectory(Path.Combine("packages", "bridge-runtime", "dist")).FullName, "workflow-control-cli.mjs");
            File.WriteAllText(development, "process.exitCode = 2; process.stdout.write('{}');");
            File.WriteAllText(installed, "process.stdout.write(JSON.stringify({ protocol: 'cti-workflow-control/v2', requestId: '98765421-1234-1234-1234-123456789012', ok: true, disposition: 'accepted', run: { id: process.argv[3], status: 'retry_pending', retry: { mode: 'execution' } } }));");
            var target = SuiteTargetResolver.ResolvePanelRuntime(panel.FullName, root.FullName, dev.FullName);
            var gateway = new WorkflowGateway(target, root.FullName);
            using var result = await gateway.RetryAsync("run-123", "retry_execution");
            Assert.Equal("run-123", result.RootElement.GetProperty("run").GetProperty("id").GetString());
            File.Delete(installed);
            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RetryAsync("run-123", "retry_execution"));
            Assert.Contains($"已安装版 · {home}", error.Message);
            Assert.True(File.Exists(development));
        }
        finally { root.Delete(recursive: true); }
    }

    [Fact]
    public async Task Retry_UsesRuntimeCommand_AndNeverWritesWorkflowState()
    {
        var root = Path.Combine(Path.GetTempPath(), $"workflow-gateway-{Guid.NewGuid():N}");
        var cli = Path.Combine(root, "packages", "bridge-runtime", "dist", "workflow-control-cli.mjs");
        Directory.CreateDirectory(Path.GetDirectoryName(cli)!);
        File.WriteAllText(cli, "// fixture");
        try
        {
            RuntimeCliInvocation? captured = null;
            using var cancellation = new CancellationTokenSource();
            var hash = new string('a', 64);
            var receipt = "{\"protocol\":\"cti-workflow-control/v2\",\"requestId\":\"98765421-1234-1234-1234-123456789012\",\"ok\":true,\"disposition\":\"accepted\",\"run\":{\"id\":\"run-123\",\"status\":\"retry_pending\",\"retry\":{\"mode\":\"delivery\"},\"delivery\":{\"kind\":\"partial_artifacts\",\"status\":\"unknown\",\"resultHash\":\"" + hash + "\"}}}";
            var gateway = new WorkflowGateway(new(Path.GetDirectoryName(cli)!, "开发版"), root, invocation =>
            {
                captured = invocation;
                return Task.FromResult(new RuntimeCliExecutionResult(0, receipt, ""));
            });
            using var result = await gateway.RetryAsync("run-123", "deliver_partial", hash, "unknown", cancellation.Token);
            Assert.True(result.RootElement.GetProperty("ok").GetBoolean());
            Assert.Equal(new[] { cli, "deliver_partial", "run-123", hash, "unknown", "--json" }, captured!.Arguments);
            Assert.Equal(Path.GetFullPath(root), captured.Environment["CTI_HOME"]);
            Assert.Equal(Path.GetDirectoryName(cli), captured.WorkingDirectory);
            Assert.Equal(cancellation.Token, captured.CancellationToken);
            Assert.Null(captured.Environment["NODE_OPTIONS"]);
            Assert.Null(captured.Environment["NODE_PATH"]);
            Assert.False(File.Exists(Path.Combine(root, "runtime", "workflow-runs.json")));
            await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RetryAsync("../escape", "retry_execution"));
            await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RetryAsync("run-123", "retry"));
            await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RetryAsync("run-123", "retry_execution"));
            await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RetryAsync("run-123", "deliver_partial", new string('b', 64), "unknown"));
            receipt = receipt.Replace("run-123", "private-other-run");
            var unmatched = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RetryAsync("run-123", "deliver_partial", hash, "unknown"));
            Assert.DoesNotContain("private-other-run", unmatched.Message);
        }
        finally { Directory.Delete(root, true); }
    }
}
