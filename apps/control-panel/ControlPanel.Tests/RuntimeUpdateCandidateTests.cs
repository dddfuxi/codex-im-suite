using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class RuntimeUpdateCandidateTests : IDisposable
{
    private readonly DirectoryInfo _fixture = Directory.CreateTempSubdirectory("panel-update-");
    private string Root => _fixture.FullName;
    private int _applied;
    public void Dispose() => _fixture.Delete(recursive: true);

    private Task Apply(ResolvedUpdatePlan plan, CancellationToken cancellation)
    {
        cancellation.ThrowIfCancellationRequested();
        Assert.True(plan.CanUpdate);
        _applied++;
        return Task.CompletedTask;
    }

    private RuntimeUpdateCandidate Npm(string name = "@openai/codex", bool child = false)
    {
        var npm = Path.Combine(Root, "npm");
        var package = Directory.CreateDirectory(Path.Combine(npm, "node_modules", "@openai", "codex"));
        File.WriteAllText(Path.Combine(package.FullName, "package.json"), """{"version":"1.2.3"}""");
        File.WriteAllText(Path.Combine(npm, "codex.ps1"), "# fixture");
        return RuntimeUpdateCandidate.Resolve(new(true, ["service"], "npm_global_package", name, [], ""),
            new("service.codex", "Codex CLI", npm, npm, "", "", Root, Root), child);
    }

    [Theory]
    [InlineData("1.2.3", 0, "已是最新")]
    [InlineData("1.2.2", 0, "未降级")]
    [InlineData("1.2.4", 1, "已完成")]
    public async Task ListEligibilityDoesNotClaimAnUpdateAndActionChecksExactlyOnce(string remote, int count, string message)
    {
        var candidate = Npm();
        Assert.True(candidate.CanUpdate);
        Assert.Contains("确认后检查", candidate.Reason);
        var calls = new List<RuntimeCliInvocation>();
        var result = await candidate.CheckAndApplyAsync(Apply, CancellationToken.None, invocation =>
        {
            calls.Add(invocation);
            return Task.FromResult(new RuntimeCliExecutionResult(0, remote + "\n", ""));
        });
        var command = Assert.Single(calls);
        Assert.True(command.StrictUtf8);
        Assert.False(command.UseShellExecute);
        Assert.InRange(command.TimeoutMs, 1, 15_000);
        Assert.EndsWith("node.exe", command.FileName, StringComparison.OrdinalIgnoreCase);
        Assert.EndsWith("npm-cli.js", command.Arguments[0]);
        Assert.Equal(["view", "@openai/codex", "version"], command.Arguments.Skip(1));
        Assert.Equal(count, _applied);
        Assert.Contains(message, result);
    }

    [Fact]
    public async Task UpdateRestrictionDoesNotMakeAnInstalledToolUnhealthy()
    {
        var commandPath = Path.Combine(Root, "lark-cli.cmd");
        var candidate = Npm(child: true);
        Assert.False(candidate.CanUpdate);
        Assert.Equal(MainForm.SharedActionReason, candidate.Reason);
        Assert.Equal("warning", MainForm.ManagedToolStatus("tool.larkCli", Root, Root, commandPath));
        File.WriteAllText(commandPath, "fixture");
        Assert.Equal("ok", MainForm.ManagedToolStatus("tool.larkCli", Root, Root, commandPath));
        await Assert.ThrowsAsync<InvalidOperationException>(() => candidate.CheckAndApplyAsync(Apply, CancellationToken.None,
            _ => throw new Xunit.Sdk.XunitException("child attempted a probe")));
        Assert.Equal(0, _applied);
    }

    [Fact]
    public async Task CancelledProbeDoesNotApplyEvenIfTheExecutorReturnsALateVersion()
    {
        var candidate = Npm();
        using var cancellation = new CancellationTokenSource();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var reply = new TaskCompletionSource<RuntimeCliExecutionResult>(TaskCreationOptions.RunContinuationsAsynchronously);
        var operation = candidate.CheckAndApplyAsync(Apply, cancellation.Token, invocation =>
        {
            Assert.Equal(cancellation.Token, invocation.CancellationToken);
            started.SetResult();
            return reply.Task;
        });
        await started.Task.WaitAsync(TimeSpan.FromSeconds(3));
        Assert.False(operation.IsCompleted);
        cancellation.Cancel();
        reply.SetResult(new(0, "1.2.4", ""));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => operation);
        Assert.Equal(0, _applied);
    }

    [Theory]
    [InlineData(1, "2.0.0")]
    [InlineData(0, "2.0.0\nextra")]
    [InlineData(0, "")]
    [InlineData(0, "1.0.3-beta")]
    public async Task InvalidOrFailedProbeNeverUpdatesAndDoesNotExposeDiagnostics(int exit, string stdout)
    {
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            Npm().CheckAndApplyAsync(Apply, CancellationToken.None,
                _ => Task.FromResult(new RuntimeCliExecutionResult(exit, stdout, "private-diagnostic"))));
        Assert.DoesNotContain("private-diagnostic", error.Message);
        Assert.Equal(0, _applied);
    }

    [Fact]
    public async Task TimeoutDoesNotDispatchAndUnsafePackagesAreRejectedBeforeExecution()
    {
        Assert.False(Npm("@openai/codex & echo text").CanUpdate);
        Assert.False(Npm("../codex").CanUpdate);
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            Npm().CheckAndApplyAsync(Apply, CancellationToken.None, _ => throw new TimeoutException("private detail")));
        Assert.Contains("超时", error.Message);
        Assert.DoesNotContain("private detail", error.Message);
        Assert.Equal(0, _applied);
    }

    [Fact]
    public async Task GitUsesExactBranchAndFullCommitWithoutAssumingShortHashesAreUnique()
    {
        Directory.CreateDirectory(Path.Combine(Root, ".git"));
        var candidate = RuntimeUpdateCandidate.Resolve(new(true, ["extension"], "skill_git_repo", "", [], ""),
            new("extension.example", "Example", Root, Root, "", "", Root, Root), false);
        const string branch = "task/dev&tools";
        var replies = new Queue<string>([branch, "origin/" + branch, new string('a', 40),
            new string('a', 39) + "b\trefs/heads/" + branch]);
        var calls = new List<RuntimeCliInvocation>();
        await candidate.CheckAndApplyAsync(Apply, CancellationToken.None, invocation =>
        {
            calls.Add(invocation);
            return Task.FromResult(new RuntimeCliExecutionResult(0, replies.Dequeue(), ""));
        });
        Assert.Equal(4, calls.Count);
        Assert.Equal(["ls-remote", "--exit-code", "--heads", "origin", "refs/heads/" + branch], calls[^1].Arguments);
        Assert.All(calls, command => Assert.Equal("git.exe", command.FileName));
        Assert.Equal(1, _applied);
    }

    [Fact]
    public void PanelCannotDispatchLegacyFullSuiteSyncThroughAnExtension()
    {
        var live = Directory.CreateDirectory(Path.Combine(Root, ".codex", "skills", "claude-to-im"));
        var scripts = Directory.CreateDirectory(Path.Combine(Root, "scripts"));
        File.WriteAllText(Path.Combine(scripts.FullName, "sync-live-skill.ps1"), "# fixture");
        var candidate = RuntimeUpdateCandidate.Resolve(new(true, ["extension"], "skill_git_repo", "", [], ""),
            new("extension.example", "Example", live.FullName, live.FullName, Root, "", Root, Root), false);
        Assert.False(candidate.CanUpdate);
        Assert.Contains("更新中心", candidate.Reason);
    }
}
