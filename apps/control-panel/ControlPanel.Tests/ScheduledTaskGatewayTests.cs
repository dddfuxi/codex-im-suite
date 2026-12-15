using System.Text.Json;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class ScheduledTaskGatewayTests
{
    [Theory]
    [InlineData("scheduledTasks.list", "operator")]
    [InlineData("scheduledTasks.get", "operator")]
    [InlineData("scheduledTasks.pause", "operator")]
    [InlineData("scheduledTasks.resume", "operator")]
    [InlineData("scheduledTasks.runNow", "operator")]
    [InlineData("scheduledTasks.history", "operator")]
    [InlineData("scheduledTasks.cancelRun", "owner")]
    [InlineData("scheduledTasks.delete", "owner")]
    [InlineData("scheduledTasks.retryDelivery", "owner")]
    public void Policy_UsesExplicitScheduledTaskRoles(string command, string expected)
        => Assert.Equal(expected, ScheduledTaskCommandPolicy.GetRequiredRole(command));

    [Fact]
    public async Task RunAsync_InvokesOfficialBundleWithUtf8Arguments()
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        RuntimeCliInvocation? captured = null;
        var gateway = fixture.CreateGateway(invocation =>
        {
            captured = invocation;
            return Task.FromResult(new RuntimeCliExecutionResult(0, "{\"tasks\":[]}", ""));
        });

        using var result = await gateway.RunAsync("list");

        Assert.Equal(0, result.RootElement.GetProperty("tasks").GetArrayLength());
        Assert.NotNull(captured);
        Assert.Equal(fixture.DevelopmentCliPath, captured.Arguments[0]);
        Assert.Equal("list", captured.Arguments[1]);
        Assert.Equal("--json", captured.Arguments[^1]);
        Assert.Equal(fixture.CtiHome, captured.Environment["CTI_HOME"]);
        Assert.Equal(Path.GetDirectoryName(fixture.DevelopmentCliPath), captured.WorkingDirectory);
        Assert.True(captured.StrictUtf8);
        Assert.False(captured.UseShellExecute);
    }

    [Fact]
    public async Task ReadPanelStateAsync_CombinesStatusAndTaskItems()
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        var gateway = fixture.CreateGateway(invocation =>
        {
            var command = invocation.Arguments[1];
            var stdout = command == "status"
                ? "{\"counts\":{\"total\":1},\"capabilities\":{\"runNow\":false}}"
                : "{\"items\":[{\"task\":{\"id\":\"task_001\"},\"state\":{\"taskId\":\"task_001\"}}]}";
            return Task.FromResult(new RuntimeCliExecutionResult(0, stdout, ""));
        });

        var snapshot = await gateway.ReadPanelStateAsync();

        Assert.True(snapshot.Available);
        Assert.Equal(1, snapshot.Status.GetProperty("counts").GetProperty("total").GetInt32());
        Assert.Equal("task_001", snapshot.Items[0].GetProperty("task").GetProperty("id").GetString());
    }

    [Fact]
    public async Task ReadPanelStateAsync_FailsClosedWithoutInventingCapabilities()
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        var gateway = fixture.CreateGateway(_ => Task.FromResult(new RuntimeCliExecutionResult(1, "", "store unavailable")));

        var snapshot = await gateway.ReadPanelStateAsync();

        Assert.False(snapshot.Available);
        Assert.Contains("store unavailable", snapshot.Error);
        Assert.Empty(snapshot.Items);
    }

    [Theory]
    [InlineData("pause", false)]
    [InlineData("resume", true)]
    public async Task ToggleRequiresTheRequestedTaskAndNewVersion(string command, bool enabled)
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        var payload = JsonSerializer.SerializeToElement(new { taskId = "task_001", expectedVersion = 9 });
        var gateway = fixture.CreateGateway(invocation =>
        {
            Assert.Equal(new[] { fixture.DevelopmentCliPath, command, "task_001", "--expected-version", "9", "--json" }, invocation.Arguments);
            return Task.FromResult(new RuntimeCliExecutionResult(0,
                JsonSerializer.Serialize(new { id = "task_001", enabled, version = 10, name = "fixture" }), ""));
        });
        using var result = await gateway.RunAsync(command, payload);
        Assert.Equal(enabled, result.RootElement.GetProperty("enabled").GetBoolean());
    }

    [Theory]
    [InlineData("""{"id":"task_001","version":9,"enabled":true}""")]
    [InlineData("""{"id":"task_002","version":10,"enabled":true}""")]
    [InlineData("""{"id":"task_001","version":10,"enabled":false}""")]
    [InlineData("""{"id":"task_001","version":9,"version":10,"enabled":true}""")]
    public async Task ResumeDoesNotReplayOnUnmatchedReceipt(string receipt)
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        var payload = JsonSerializer.SerializeToElement(new { taskId = "task_001", expectedVersion = 9 });
        var calls = 0;
        var gateway = fixture.CreateGateway(_ => { calls++; return Task.FromResult(new RuntimeCliExecutionResult(0, receipt, "")); });
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RunAsync("resume", payload));
        Assert.Contains("未确认", error.Message);
        Assert.Equal(1, calls);
    }

    [Theory]
    [InlineData("run-now", "--expected-version", "2147483648")]
    [InlineData("cancel-run", "--run-id", "task_001:2026-11-24T03:00:00.000Z:1")]
    public async Task RunAsync_ManualControlsSubmitOnlyBoundArgumentsAndAcceptRuntimeReceipt(string command, string option, string value)
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        using var cancellation = new CancellationTokenSource();
        const string runId = "task_001:2026-11-24T03:00:00.000Z:1";
        var input = JsonSerializer.SerializeToElement(new { taskId = "task_001", expectedVersion = 2147483648L, runId });
        var gateway = fixture.CreateGateway(invocation =>
        {
            Assert.Equal(new[] { fixture.DevelopmentCliPath, command, "task_001", option, value, "--json" }, invocation.Arguments);
            Assert.Equal(cancellation.Token, invocation.CancellationToken);
            Assert.Null(invocation.Environment["NODE_OPTIONS"]);
            return Task.FromResult(new RuntimeCliExecutionResult(0,
                JsonSerializer.Serialize(new { ok = true, command, taskId = "task_001", runId }), ""));
        });

        using var result = await gateway.RunAsync(command, input, cancellation.Token);

        Assert.Equal(runId, result.RootElement.GetProperty("runId").GetString());
    }

    [Theory]
    [InlineData("{\"ok\":true,\"command\":\"run-now\",\"taskId\":\"task_001\",\"runId\":\"run_123\"}")]
    [InlineData("{\"ok\":true,\"command\":\"cancel-run\",\"taskId\":\"task_002\",\"runId\":\"run_123\"}")]
    [InlineData("{\"ok\":true,\"command\":\"cancel-run\",\"taskId\":\"task_001\",\"runId\":\"run_456\"}")]
    [InlineData("{\"ok\":true,\"command\":\"cancel-run\",\"taskId\":\"task_001\",\"runId\":\"run_456\",\"runId\":\"run_123\"}")]
    [InlineData("{\"ok\":false,\"command\":\"cancel-run\",\"taskId\":\"task_001\",\"runId\":\"run_123\"}")]
    public async Task RunAsync_CancelRequiresMatchingUniqueReceipt(string stdout)
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        var input = JsonSerializer.SerializeToElement(new { taskId = "task_001", runId = "run_123" });
        var gateway = fixture.CreateGateway(_ => Task.FromResult(new RuntimeCliExecutionResult(0, stdout, "")));

        var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RunAsync("cancel-run", input));
        Assert.Contains("未确认受理", error.Message);
    }

    [Theory]
    [InlineData("{\"taskId\":\"task_001\"}")]
    [InlineData("{\"taskId\":\"task_001\",\"expectedVersion\":9007199254740992}")]
    [InlineData("{\"taskId\":\"--json\",\"expectedVersion\":1}")]
    public async Task RunAsync_InvalidManualRequestDoesNotInvokeRuntime(string payload)
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        using var input = JsonDocument.Parse(payload);
        var gateway = fixture.CreateGateway(_ => throw new Xunit.Sdk.XunitException("无效请求不能派发。"));

        await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.RunAsync("run-now", input.RootElement));
    }

    [Fact]
    public async Task ReadPanelStateAsync_MissingSelectedRuntimeDoesNotFallbackToDevelopment()
    {
        using var fixture = new ScheduledTaskGatewayFixture();
        var otherTarget = new SuiteTargetResolver.PanelRuntimeTarget(fixture.SkillRoot, "便携版");
        var gateway = new ScheduledTaskGateway(otherTarget, fixture.CtiHome,
            _ => throw new Xunit.Sdk.XunitException("不能使用其他版本的 CLI。"));

        Assert.True(File.Exists(fixture.DevelopmentCliPath));
        var snapshot = await gateway.ReadPanelStateAsync();

        Assert.False(snapshot.Available);
        Assert.Contains("便携版缺少计划任务 Runtime", snapshot.Error);
    }

    private sealed class ScheduledTaskGatewayFixture : IDisposable
    {
        public ScheduledTaskGatewayFixture()
        {
            Root = Path.Combine(Path.GetTempPath(), $"scheduled-task-gateway-{Guid.NewGuid():N}");
            SuiteRoot = Path.Combine(Root, "suite");
            SkillRoot = Path.Combine(Root, "live-skill");
            CtiHome = Path.Combine(Root, "cti-home");
            DevelopmentCliPath = Path.Combine(SuiteRoot, "packages", "bridge-runtime", "dist", "scheduled-task-cli.mjs");
            Directory.CreateDirectory(Path.GetDirectoryName(DevelopmentCliPath)!);
            File.WriteAllText(DevelopmentCliPath, "// fixture");
        }

        public string Root { get; }
        public string SuiteRoot { get; }
        public string SkillRoot { get; }
        public string CtiHome { get; }
        public string DevelopmentCliPath { get; }

        public ScheduledTaskGateway CreateGateway(Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>> executor)
            => new(new(Path.GetDirectoryName(DevelopmentCliPath)!, "开发版"), CtiHome, executor, "node");

        public void Dispose()
        {
            if (Directory.Exists(Root)) Directory.Delete(Root, true);
        }
    }
}
