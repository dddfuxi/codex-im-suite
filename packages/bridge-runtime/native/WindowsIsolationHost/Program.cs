using CodexImSuite.WindowsIsolation;
using System.Diagnostics;

// Private owner protocol only. Never a model-facing tool or unrestricted fallback.
if (args is ["--workspace-writeback"])
    return await WorkspaceProjectionOwner.RunWorkspaceWritebackAsync(Environment.CurrentDirectory, Console.OpenStandardInput(), Console.OpenStandardOutput());
if (args is ["--workspace-writeback-recovery"])
    return await WorkspaceProjectionOwner.RunWorkspaceWritebackRecoveryAsync(Environment.CurrentDirectory, Console.OpenStandardInput(), Console.OpenStandardOutput());
if (args is ["--workspace-writeback-reconcile"])
    return await WorkspaceProjectionOwner.RunWorkspaceWritebackReconciliationAsync(Environment.CurrentDirectory, Console.OpenStandardInput(), Console.OpenStandardOutput());
if (args is ["--workspace-writeback-reversal"])
    return await WorkspaceProjectionOwner.RunWorkspaceWritebackReversalAsync(Environment.CurrentDirectory, Console.OpenStandardInput(), Console.OpenStandardOutput());
if (args is ["--workspace-writeback-triage"])
    return await WorkspaceProjectionOwner.RunWorkspaceWritebackTriageAsync(Environment.CurrentDirectory, Console.OpenStandardInput(), Console.OpenStandardOutput());
if (args is ["--workspace-writeback-manual-closure"])
    return await WorkspaceProjectionOwner.RunWorkspaceWritebackManualClosureAsync(Environment.CurrentDirectory, Console.OpenStandardInput(), Console.OpenStandardOutput());
if (args is ["--workspace-writeback-archive"])
    return await WorkspaceProjectionOwner.RunWorkspaceWritebackArchiveAsync(Environment.CurrentDirectory, Console.OpenStandardInput(), Console.OpenStandardOutput());
if (args.Length == 5 && args[0] == "--reclaim-turn-projection"
    && ulong.TryParse(args[2], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var fileId)
    && ulong.TryParse(args[3], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var leaseId))
    return WorkspaceProjectionOwner.ReclaimTurnProjection(Environment.CurrentDirectory, args[1], fileId, leaseId, args[4]) ? 0 : 1;
if (args is ["--turn-session", var parent] && int.TryParse(parent, System.Globalization.NumberStyles.None,
    System.Globalization.CultureInfo.InvariantCulture, out var runtimePid) && runtimePid > 0 && runtimePid != Environment.ProcessId)
{
    Process runtime;
    try { runtime = Process.GetProcessById(runtimePid); }
    catch (ArgumentException) { return 1; }
    using (runtime)
    {
        // Hold the original process handle rather than polling a reusable PID.
        using var current = Process.GetCurrentProcess();
        try { _ = runtime.SafeHandle; if (runtime.StartTime > current.StartTime) return 1; }
        catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception) { return 1; }
        using var parentExit = new CancellationTokenSource();
        using var stopWatching = new CancellationTokenSource();
        var watcher = WatchRuntimeAsync(runtime, parentExit, stopWatching.Token);
        try
        {
            return await IsolatedHostSession.RunAsync(Console.OpenStandardInput(), Console.OpenStandardOutput(), turnSession: true,
                runtimePid: runtimePid, parentExit: parentExit.Token, runtimeHasExited: () => HasExited(runtime));
        }
        finally { stopWatching.Cancel(); await watcher; }
    }
}
if (args.Length != 0) return 64;
return await IsolatedHostSession.RunAsync(Console.OpenStandardInput(), Console.OpenStandardOutput());

static async Task WatchRuntimeAsync(Process runtime, CancellationTokenSource parentExit, CancellationToken stop)
{
    try { await runtime.WaitForExitAsync(stop); parentExit.Cancel(); }
    catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
}

static bool HasExited(Process runtime)
{
    // If pipe EOF wins the race with the watcher, use the already pinned
    // process handle. A live Runtime can close the pipe for active cancellation.
    try { return runtime.HasExited; }
    catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception) { return false; }
}
