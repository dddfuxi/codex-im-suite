using System.Diagnostics;
using System.Text.Json;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class RuntimeCliProcessTests
{
    private static ScheduledTaskCliInvocation Invocation(string script, int timeout = 10_000, params string[] args)
        => new("node", new[] { "-e", script }.Concat(args).ToArray(), Path.GetTempPath(),
            new Dictionary<string, string?> { ["CTI_TEST_TEXT"] = "中文与符号 ✓", ["CTI_TEST_REMOVED"] = null }, timeout);

    [Fact]
    public async Task PreservesUtf8AndLiteralArguments_AndClosesStdin()
    {
        var invocation = Invocation(
            "process.stdin.resume();process.stdin.on('end',()=>{process.stdout.write(JSON.stringify({text:process.env.CTI_TEST_TEXT,args:process.argv.slice(1),removed:process.env.CTI_TEST_REMOVED??null}));process.stderr.write('stderr中文')})",
            10_000, "name with spaces", "$(literal); & untouched");
        var result = await RuntimeCliProcess.ExecuteAsync(invocation);
        Assert.Equal(0, result.ExitCode);
        Assert.Equal("stderr中文", result.Stderr);
        using var document = JsonDocument.Parse(result.Stdout);
        Assert.Equal("中文与符号 ✓", document.RootElement.GetProperty("text").GetString());
        Assert.Equal(JsonValueKind.Null, document.RootElement.GetProperty("removed").ValueKind);
        Assert.Equal("$(literal); & untouched", document.RootElement.GetProperty("args")[1].GetString());
    }

    [Fact]
    public async Task TimeoutTerminatesTheRunningProcess()
    {
        var pidFile = Path.Combine(Path.GetTempPath(), $"cti-cli-process-{Guid.NewGuid():N}.pid");
        try
        {
            await Assert.ThrowsAsync<TimeoutException>(() => RuntimeCliProcess.ExecuteAsync(Invocation(
                "require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)", 1500, pidFile)));
            Assert.True(File.Exists(pidFile));
            var pid = int.Parse(File.ReadAllText(pidFile));
            try { using var process = Process.GetProcessById(pid); Assert.True(process.HasExited); }
            catch (ArgumentException) { /* PID already reaped. */ }
        }
        finally { File.Delete(pidFile); }
    }

    [Fact]
    public async Task RejectsOutputFloodsAndShellExecution()
    {
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => RuntimeCliProcess.ExecuteAsync(
            Invocation("process.stdout.write('x'.repeat(2*1024*1024));setInterval(()=>{},1000)")));
        Assert.Equal("runtime_cli_output_limit", failure.Message);
        await Assert.ThrowsAsync<InvalidOperationException>(() => RuntimeCliProcess.ExecuteAsync(
            Invocation("throw new Error('must not start')") with { UseShellExecute = true }));
    }

    [Fact]
    public async Task EnforcesOneUtf8ByteBudgetAcrossBothOutputStreams()
    {
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => RuntimeCliProcess.ExecuteAsync(
            Invocation("process.stdout.write('中'.repeat(200000));process.stderr.write('文'.repeat(200000));setInterval(()=>{},1000)")));
        Assert.Equal("runtime_cli_output_limit", failure.Message);
    }

    [Fact]
    public async Task ParentCancellationStopsTheProcessAndPreCancelledCallsNeverStart()
    {
        var pidFile = Path.Combine(Path.GetTempPath(), $"cti-cli-cancel-{Guid.NewGuid():N}.pid");
        try
        {
            using var parent = new CancellationTokenSource();
            var invocation = new RuntimeCliInvocation("node",
                ["-e", "require('fs').writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)", pidFile],
                Path.GetTempPath(), new Dictionary<string, string?>(), 30_000, CancellationToken: parent.Token);
            var running = RuntimeCliProcess.ExecuteAsync(invocation);
            var deadline = Stopwatch.StartNew();
            while (!File.Exists(pidFile) && deadline.Elapsed < TimeSpan.FromSeconds(5)) await Task.Delay(25);
            Assert.True(File.Exists(pidFile));
            var pid = int.Parse(File.ReadAllText(pidFile));
            parent.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => running);
            try { using var process = Process.GetProcessById(pid); Assert.True(process.HasExited); }
            catch (ArgumentException) { }
            File.Delete(pidFile);
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => RuntimeCliProcess.ExecuteAsync(invocation));
            Assert.False(File.Exists(pidFile));
        }
        finally { File.Delete(pidFile); }
    }

    [Fact]
    public async Task StartFailureHasFixedDiagnosticsWithoutAnAbsolutePath()
    {
        var invocation = new RuntimeCliInvocation(Path.Combine(Path.GetTempPath(), Guid.NewGuid() + ".exe"), [],
            Path.GetTempPath(), new Dictionary<string, string?>(), 1_000);
        var failure = await Assert.ThrowsAsync<InvalidOperationException>(() => RuntimeCliProcess.ExecuteAsync(invocation));
        Assert.Equal("runtime_cli_start_failed", failure.Message);
    }
}
