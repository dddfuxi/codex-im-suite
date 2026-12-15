using System.Diagnostics;
using System.Text;

namespace ClaudeToImControlPanel;

internal sealed record RuntimeCliInvocation(string FileName, IReadOnlyList<string> Arguments, string WorkingDirectory,
    IReadOnlyDictionary<string, string?> Environment, int TimeoutMs, bool UseShellExecute = false,
    CancellationToken CancellationToken = default, bool InheritEnvironment = true, bool StrictUtf8 = false);
internal sealed record RuntimeCliExecutionResult(int ExitCode, string Stdout, string Stderr);

/// <summary>Shared process lifetime; callers still own their command allowlists.</summary>
internal static class RuntimeCliProcess
{
    private const int OutputLimit = 1024 * 1024;

    internal static async Task<ScheduledTaskCliExecutionResult> ExecuteAsync(ScheduledTaskCliInvocation invocation)
    {
        var result = await ExecuteAsync(new RuntimeCliInvocation(invocation.FileName, invocation.Arguments,
            invocation.WorkingDirectory, invocation.Environment, invocation.TimeoutMs, invocation.UseShellExecute));
        return new(result.ExitCode, result.Stdout, result.Stderr);
    }

    internal static async Task<RuntimeCliExecutionResult> ExecuteAsync(RuntimeCliInvocation invocation)
    {
        invocation.CancellationToken.ThrowIfCancellationRequested();
        if (invocation.UseShellExecute) throw new InvalidOperationException("runtime_cli_shell_not_allowed");
        using var process = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = invocation.FileName,
                WorkingDirectory = invocation.WorkingDirectory,
                UseShellExecute = false,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = new UTF8Encoding(false, invocation.StrictUtf8),
                StandardErrorEncoding = new UTF8Encoding(false, invocation.StrictUtf8),
                CreateNoWindow = true,
            },
        };
        if (!invocation.InheritEnvironment) process.StartInfo.Environment.Clear();
        else if (invocation.Environment.TryGetValue("CTI_HOME", out var home) && BotFleet.IsChildHome(home))
            BotFleet.ApplyChildEnvironment(process.StartInfo.Environment, home!);
        foreach (var argument in invocation.Arguments) process.StartInfo.ArgumentList.Add(argument);
        foreach (var (key, value) in invocation.Environment)
        {
            if (value is null) process.StartInfo.Environment.Remove(key);
            else process.StartInfo.Environment[key] = value;
        }
        try
        {
            if (!process.Start()) throw new InvalidOperationException();
        }
        catch { throw new InvalidOperationException("runtime_cli_start_failed"); }
        process.StandardInput.Close();
        using var timeout = new CancellationTokenSource(Math.Max(1, invocation.TimeoutMs));
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(timeout.Token, invocation.CancellationToken);
        var outputBytes = 0;
        var outputExceeded = 0;
        void KillTree() { try { if (!process.HasExited) process.Kill(entireProcessTree: true); } catch { } }
        async Task<string> ReadBoundedAsync(StreamReader reader)
        {
            var text = new StringBuilder();
            var buffer = new char[4096];
            while (true)
            {
                var count = await reader.ReadAsync(buffer.AsMemory(), cancellation.Token);
                if (count == 0) return text.ToString();
                if (Interlocked.Add(ref outputBytes, Encoding.UTF8.GetByteCount(buffer, 0, count)) > OutputLimit)
                {
                    Interlocked.Exchange(ref outputExceeded, 1);
                    KillTree();
                    cancellation.Cancel();
                    throw new InvalidOperationException("runtime_cli_output_limit");
                }
                text.Append(buffer, 0, count);
            }
        }
        var stdout = ReadBoundedAsync(process.StandardOutput);
        var stderr = ReadBoundedAsync(process.StandardError);
        try
        {
            await Task.WhenAll(process.WaitForExitAsync(cancellation.Token), stdout, stderr).WaitAsync(cancellation.Token);
            return new RuntimeCliExecutionResult(process.ExitCode, await stdout, await stderr);
        }
        catch (OperationCanceledException)
        {
            KillTree();
            if (Volatile.Read(ref outputExceeded) != 0) throw new InvalidOperationException("runtime_cli_output_limit");
            invocation.CancellationToken.ThrowIfCancellationRequested();
            throw new TimeoutException("runtime_cli_timeout");
        }
        finally
        {
            KillTree();
            var exited = false;
            try { await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); exited = true; } catch { }
            if (!exited)
            {
                try { process.StandardOutput.Close(); } catch { }
                try { process.StandardError.Close(); } catch { }
            }
            try { await Task.WhenAll(stdout, stderr).WaitAsync(TimeSpan.FromSeconds(5)); } catch { }
            if (!exited) throw new InvalidOperationException("runtime_cli_cleanup_failed");
        }
    }
}
