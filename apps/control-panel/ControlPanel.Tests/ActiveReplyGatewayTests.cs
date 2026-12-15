using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class ActiveReplyGatewayTests
{
    [Fact]
    public void Policy_RequiresOperator()
        => Assert.Equal("operator", ActiveReplyCommandPolicy.GetRequiredRole("workflow.cancelActiveReply"));

    [Theory]
    [InlineData("other", "accepted")]
    [InlineData("run-123", "queued")]
    [InlineData("run-123", "accepted\",\"ok\":true,\"disposition\":\"accepted")]
    public async Task CancelAsync_RejectsMismatchedOrAmbiguousReceipt(string runId, string disposition)
    {
        var root = Directory.CreateTempSubdirectory("cancel-receipt-");
        try
        {
            File.WriteAllText(Path.Combine(root.FullName, "active-reply-control-cli.mjs"), "// fixture");
            var response = $$"""{"ok":true,"protocol":"cti-active-reply-control/v1","workflowRunId":"{{runId}}","requestId":"98765421-1234-1234-1234-123456789012","disposition":"{{disposition}}"}""";
            var gateway = new ActiveReplyGateway(new(root.FullName, "开发版"), root.FullName,
                _ => Task.FromResult(new RuntimeCliExecutionResult(0, response, "")));
            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.CancelAsync("run-123"));
            Assert.Contains("未确认终止请求", error.Message);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task CancelAsync_InvokesRuntimeCliWithControlledRunId()
    {
        var root = Path.Combine(Path.GetTempPath(), $"active-reply-gateway-{Guid.NewGuid():N}");
        var suiteRoot = Path.Combine(root, "suite");
        var skillRoot = Path.Combine(root, "live");
        var ctiHome = Path.Combine(root, "cti");
        var cliPath = Path.Combine(suiteRoot, "packages", "bridge-runtime", "dist", "active-reply-control-cli.mjs");
        Directory.CreateDirectory(Path.GetDirectoryName(cliPath)!);
        File.WriteAllText(cliPath, "// fixture");
        try
        {
            RuntimeCliInvocation? captured = null;
            var gateway = new ActiveReplyGateway(new SuiteTargetResolver.PanelRuntimeTarget(Path.GetDirectoryName(cliPath)!, "开发版"), ctiHome, invocation =>
            {
                captured = invocation;
                return Task.FromResult(new RuntimeCliExecutionResult(0, """{"ok":true,"protocol":"cti-active-reply-control/v1","workflowRunId":"run-123","requestId":"98765421-1234-1234-1234-123456789012","disposition":"accepted"}""", ""));
            });
            using var result = await gateway.CancelAsync("run-123");
            Assert.True(result.RootElement.GetProperty("ok").GetBoolean());
            Assert.NotNull(captured);
            Assert.Equal(new[] { cliPath, "cancel", "run-123", "--json" }, captured.Arguments);
            Assert.Equal(ctiHome, captured.Environment["CTI_HOME"]);
        }
        finally
        {
            if (Directory.Exists(root)) Directory.Delete(root, true);
        }
    }
}
