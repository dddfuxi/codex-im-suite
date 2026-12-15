using System.Text;
using System.Text.Json;
using System.Security.Cryptography;

namespace CodexImSuite.WindowsIsolation;

/// <summary>
/// Private, one-command owner transport. The trusted Runtime supplies mounts
/// from its admitted turn plan. The native owner copies and ACLs independent
/// files; no source ACLs or project write-back are permitted.
/// </summary>
public static class IsolatedHostSession
{
    public const string Protocol = "cti-windows-isolation-host/v2";
    private const int MaxFrameBytes = 8 * 1024 * 1024;
    private static readonly UTF8Encoding Utf8 = new(false, true);

    public const string TurnProtocol = "cti-windows-isolation-turn/v2";

    public static async Task<int> RunAsync(Stream input, Stream output, CancellationToken cancellationToken = default, bool turnSession = false,
        int? runtimePid = null, CancellationToken parentExit = default, Func<bool>? runtimeHasExited = null)
    {
        var protocol = turnSession ? TurnProtocol : Protocol;
        var reader = new Frames(input);
        string? requestId = null, lease = null, profileName = null;
        AppContainerProcess? process = null;
        IsolatedCommandResult? result = null;
        Task<IsolatedCommandResult>? runningCommand = null;
        Task<WorkspaceProjectionOwner>? preparingProjection = null;
        WorkspaceProjectionOwner? workspaceOwner = null;
        JsonDocument? execution = null;
        string? failure = null;
        bool created = false, deleted = false, reviewRequested = false, projectionSent = false;
        bool ownsProjection = false, preparationCancelledSafely = false;
        var sequence = 0;
        var dispatchedSequence = 0;
        var settledSequence = 0;
        string? ledgerHash = null, reviewSha256 = null;
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken, parentExit);
        if (turnSession) lifetime.CancelAfter(TimeSpan.FromMinutes(30));
        try
        {
            using var opening = await reader.ReadAsync(lifetime.Token).WaitAsync(TimeSpan.FromSeconds(15), lifetime.Token);
            var open = Object(opening, "protocol", "type", "requestId", "leaseDirectory", "maxActiveProcesses", "maxCommittedBytes");
            ValidateHeader(open, "open", protocol: protocol);
            requestId = Text(open, "requestId");
            if (!Guid.TryParseExact(requestId, "N", out _) || requestId != requestId.ToLowerInvariant()) Invalid();
            lease = LocalDirectory(Text(open, "leaseDirectory"));
            if (Directory.EnumerateFileSystemEntries(lease).Any()) Invalid();
            var limits = new AppContainerResourceLimits(open.GetProperty("maxActiveProcesses").GetUInt32(),
                open.GetProperty("maxCommittedBytes").GetUInt64());
            profileName = "CodexImSuite.Execution." + requestId;
            // Planned creation alone is not ownership proof. Recovery must never
            // delete an existing profile from a planned/create-failed record.
            ledgerHash = SaveLedger(lease, requestId, profileName, "planned", false, false, createNew: true);
            process = AppContainerProcess.Create(profileName, limits);
            created = true;
            var projection = Path.Combine(lease, "projection");
            if (turnSession)
            {
                WorkspaceProjectionOwner.CreateEmptyTurnProjection(projection);
                ownsProjection = true;
            }
            else Directory.CreateDirectory(projection);
            ledgerHash = SaveLedger(lease, requestId, profileName, "prepared", true, false, expectedHash: ledgerHash);
            await WriteAsync(output, new
            {
                protocol,
                type = "ready",
                requestId,
                packageSid = process.PackageSid.Value,
                projectionDirectory = projection,
                maxActiveProcesses = process.AppliedResourceLimits.MaxActiveProcesses,
                maxCommittedBytes = process.AppliedResourceLimits.MaxCommittedBytes
            }, lifetime.Token);

            using var request = await reader.ReadAsync(lifetime.Token).WaitAsync(TimeSpan.FromSeconds(30), lifetime.Token);
            if (request == null) throw new WindowsIsolationException("parent_disconnected");
            if (request.RootElement.TryGetProperty("type", out var requestType) && requestType.GetString() == "project")
            {
                var project = Object(request, "protocol", "type", "requestId", "mounts", "deniedRoots", "toolFiles", "toolDirectories", "limits");
                ValidateHeader(project, "project", requestId, protocol);
                var mounts = BoundedArray(project.GetProperty("mounts"), 1, 17).Select(item =>
                {
                    var mount = Object(item, "sourceDirectory", "readOnly");
                    return new ProjectionMount(Text(mount, "sourceDirectory"), mount.GetProperty("readOnly").GetBoolean());
                }).ToArray();
                var denied = BoundedArray(project.GetProperty("deniedRoots"), 0, 256).Select(StringValue).ToArray();
                var tools = BoundedArray(project.GetProperty("toolFiles"), 0, 16384).Select(item =>
                {
                    var tool = Object(item, "sourcePath", "relativePath", "expectedSha256");
                    return new ProjectionToolFile(Text(tool, "sourcePath"), Text(tool, "relativePath"), Text(tool, "expectedSha256"));
                }).ToArray();
                var toolDirectories = BoundedArray(project.GetProperty("toolDirectories"), 0, 16384).Select(item =>
                {
                    var directory = Object(item, "sourcePath", "relativePath", "expectedEntriesSha256");
                    return new ProjectionToolDirectory(Text(directory, "sourcePath"), Text(directory, "relativePath"), Text(directory, "expectedEntriesSha256"));
                }).ToArray();
                var budget = Object(project.GetProperty("limits"), "maxEntries", "maxBytes", "maxFileBytes", "maxDepth");
                var projectionLimits = new ProjectionLimits(budget.GetProperty("maxEntries").GetInt32(), budget.GetProperty("maxBytes").GetInt64(),
                    budget.GetProperty("maxFileBytes").GetInt64(), budget.GetProperty("maxDepth").GetInt32());
                // Keep watching EOF/cancel while native copying is active. There
                // must be only one reader; retain it for the subsequent run frame.
                var nextFrame = reader.ReadAsync(lifetime.Token);
                _ = nextFrame.ContinueWith(task => { _ = task.Exception; }, CancellationToken.None,
                    TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
                preparingProjection = Task.Run(() =>
                {
                    var owner = WorkspaceProjectionOwner.Prepare(projection, mounts, denied, tools, projectionLimits, lifetime.Token, toolDirectories);
                    try { owner.GrantAccess(process.PackageSid); return owner; }
                    catch { owner.Dispose(); throw; }
                });
                if (await Task.WhenAny(preparingProjection, nextFrame) == nextFrame || nextFrame.IsCompleted)
                {
                    using var early = await nextFrame;
                    if (early == null) throw new WindowsIsolationException("parent_disconnected");
                    ValidateHeader(Object(early, "protocol", "type", "requestId"), "cancel", requestId, protocol);
                    throw new WindowsIsolationException("cancelled");
                }
                workspaceOwner = await preparingProjection;
                ledgerHash = SaveLedger(lease, requestId, profileName, "projected", true, false, expectedHash: ledgerHash);
                await WriteAsync(output, new { protocol, type = "projected", requestId, snapshot = workspaceOwner.Snapshot }, lifetime.Token, 8 * 1024 * 1024)
                    .WaitAsync(TimeSpan.FromSeconds(5), lifetime.Token);
                projectionSent = true;
                execution = await nextFrame.WaitAsync(TimeSpan.FromSeconds(30), lifetime.Token);
            }
            else
            {
                if (turnSession) Invalid(); // A turn always owns one native projection.
                execution = JsonDocument.Parse(request.RootElement.GetRawText());
            }
            long turnOutputBytes = 0;
            while (true)
            {
            if (execution == null) throw new WindowsIsolationException("parent_disconnected");
            if (turnSession && execution.RootElement.TryGetProperty("type", out var closeType)
                && closeType.GetString() is "close" or "close_with_review")
            {
                var closeKind = closeType.GetString()!;
                ValidateHeader(Object(execution, "protocol", "type", "requestId"), closeKind, requestId, protocol);
                reviewRequested = closeKind == "close_with_review";
                result = new(0, "", "", null, true);
                break;
            }
            if (execution.RootElement.ValueKind == JsonValueKind.Object
                && execution.RootElement.TryGetProperty("type", out var kind) && kind.ValueKind == JsonValueKind.String && kind.GetString() == "cancel")
            {
                ValidateHeader(Object(execution, "protocol", "type", "requestId"), "cancel", requestId, protocol);
                throw new WindowsIsolationException("cancelled");
            }
            var run = turnSession
                ? Object(execution, "protocol", "type", "requestId", "sequence", "executable", "arguments", "workingDirectory", "environment", "timeoutMs", "maxOutputBytes")
                : Object(execution, "protocol", "type", "requestId", "executable", "arguments", "workingDirectory", "environment", "timeoutMs", "maxOutputBytes");
            ValidateHeader(run, "run", requestId, protocol);
            if (turnSession && (run.GetProperty("sequence").GetInt32() != ++sequence || sequence > 256)) Invalid();
            // Re-check after the owner finishes its projection. This is not an
            // authorization of sources, hardlinks, mounts or project write-back.
            LocalDirectory(lease);
            var executable = ProjectionPath(projection, Text(run, "executable"), directory: false);
            var workingDirectory = ProjectionPath(projection, Text(run, "workingDirectory"), directory: true);
            if (workspaceOwner != null && (!workspaceOwner.Snapshot.Files.Any(file =>
                Path.GetFullPath(Path.Combine(projection, file.RelativePath)).Equals(executable, StringComparison.OrdinalIgnoreCase)
                && file.RelativePath.StartsWith("bin" + Path.DirectorySeparatorChar, StringComparison.Ordinal))
                || !workspaceOwner.Snapshot.Mounts.Any(mount => workingDirectory.Equals(mount.ProjectionDirectory, StringComparison.OrdinalIgnoreCase)
                    || workingDirectory.StartsWith(mount.ProjectionDirectory + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)))) Invalid();
            if (run.GetProperty("arguments").ValueKind != JsonValueKind.Array) Invalid();
            var arguments = run.GetProperty("arguments").EnumerateArray().Select(StringValue).ToArray();
            if (arguments.Length > 1024) Invalid();
            var environment = Object(run.GetProperty("environment"));
            var variables = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in environment.EnumerateObject())
                if (!variables.TryAdd(item.Name, StringValue(item.Value))) Invalid();
            ledgerHash = SaveLedger(lease, requestId, profileName, "running", true, false, expectedHash: ledgerHash);
            dispatchedSequence = sequence;
            runningCommand = RedirectedProcessRunner.RunAsync(process, executable, arguments, workingDirectory, variables,
                run.GetProperty("timeoutMs").GetInt32(), run.GetProperty("maxOutputBytes").GetInt32(), lifetime.Token);
            var control = reader.ReadAsync(lifetime.Token);
            _ = control.ContinueWith(task => { _ = task.Exception; }, CancellationToken.None,
                TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
            if (await Task.WhenAny(runningCommand, control) == control)
            {
                try
                {
                    using var message = await control;
                    if (message == null) failure = "parent_disconnected";
                    else
                    {
                        var cancel = Object(message, "protocol", "type", "requestId");
                        ValidateHeader(cancel, "cancel", requestId, protocol);
                        failure = "cancelled";
                    }
                }
                catch (Exception ex) when (IsProtocolFailure(ex)) { failure = "invalid_control"; }
                catch (IOException) { failure = "control_io_failed"; }
                lifetime.Cancel();
            }
            result = await runningCommand;
            if (!turnSession || failure != null || result.FailureCode != null || !result.CleanupConfirmed) break;
            turnOutputBytes += Encoding.UTF8.GetByteCount(result.Stdout) + Encoding.UTF8.GetByteCount(result.Stderr);
            if (turnOutputBytes > 32L * 1024 * 1024) throw new WindowsIsolationException("turn_output_limit");
            // Every descendant must be gone before another command can see the
            // projection. Preserve the one pending reader; never race two reads.
            process.PrepareNextCommand();
            ledgerHash = SaveLedger(lease, requestId, profileName, "idle", true, false, expectedHash: ledgerHash);
            settledSequence = sequence;
            await WriteAsync(output, new { protocol, type = "command_result", requestId, sequence,
                result.ExitCode, result.Stdout, result.Stderr, result.CleanupConfirmed }, lifetime.Token)
                .WaitAsync(TimeSpan.FromSeconds(5), lifetime.Token);
            execution.Dispose(); execution = null;
            result = null; runningCommand = null;
            execution = await control.WaitAsync(lifetime.Token);
            }
        }
        catch (WindowsIsolationException ex)
        { failure = ex.Code == "projection_cancelled" && parentExit.IsCancellationRequested ? "parent_disconnected" : ex.Code; }
        catch (OperationCanceledException) { failure = parentExit.IsCancellationRequested ? "parent_disconnected" : "cancelled"; }
        catch (TimeoutException) { failure = "handshake_timeout"; }
        catch (Exception ex) when (IsProtocolFailure(ex)) { failure = "invalid_request"; }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { failure = "host_io_failed"; }
        catch (Exception) { failure = "host_failed"; }
        finally
        {
            lifetime.Cancel();
            execution?.Dispose();
            if (preparingProjection != null && workspaceOwner == null)
            {
                try { workspaceOwner = await preparingProjection; }
                catch (WindowsIsolationException ex) when (ex.Code == "projection_cancelled")
                {
                    // The copy has released its handles, and GrantAccess only
                    // reports cancellation after confirming any ACL rollback.
                    preparationCancelledSafely = true;
                }
                catch (WindowsIsolationException ex) when (ex.Code == "projection_acl_cleanup_failed") { failure = ex.Code; }
                catch (Exception) { /* Unknown preparation outcomes do not authorize startup reclamation. */ }
            }
            workspaceOwner?.Dispose();
            // A parent token or control-stream exception must not race disposal
            // against the runner's actual Job/pipe cleanup.
            if (runningCommand != null && result == null)
            {
                try { result = await runningCommand; }
                catch (Exception) { failure ??= "host_failed"; }
            }
            process?.Dispose();
            deleted = created && process?.ProfileDeleteHresult == 0;
        }
        result ??= new(null, "", "", failure ?? "host_failed", failure != "projection_acl_cleanup_failed" && (process == null || process.ProcessId == 0));
        if (failure != null) result = new(null, "", "", result.CleanupConfirmed ? failure : "cleanup_failed", result.CleanupConfirmed, result.NativeErrorCode);
        if (created && !deleted) result = new(null, "", "", "profile_cleanup_failed", false);
        if (reviewRequested && result.FailureCode == null)
        {
            try
            {
                using var reviewBudget = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
                reviewBudget.CancelAfter(TimeSpan.FromSeconds(30));
                reviewSha256 = workspaceOwner!.SaveChangeReview(lease!, requestId!, reviewBudget.Token);
            }
            catch (Exception ex)
            {
                var code = ex is WindowsIsolationException isolation && isolation.Code.StartsWith("change_review_", StringComparison.Ordinal)
                    ? isolation.Code : "change_review_failed";
                result = new(null, "", "", code, result.CleanupConfirmed);
            }
        }
        if (lease != null && profileName != null && ledgerHash != null)
        {
            try
            {
                var disconnected = ownsProjection && !reviewRequested && created && deleted
                    && result.CleanupConfirmed && result.FailureCode == "parent_disconnected";
                var abandoned = disconnected && sequence == 0
                    && (preparingProjection == null || workspaceOwner != null || preparationCancelledSafely);
                // A post-dispatch marker can settle the interrupted ledger, but
                // never authorizes disk removal, command replay or promotion.
                var interrupted = disconnected && projectionSent && dispatchedSequence > 0 && runtimePid is int
                    && (parentExit.IsCancellationRequested || runtimeHasExited?.Invoke() == true)
                    ? new { runtimePid = runtimePid.Value, lastDispatchedSequence = dispatchedSequence, lastSettledSequence = settledSequence }
                    : null;
                var reviewCompletion = reviewRequested && ownsProjection && projectionSent && created && deleted
                    && result.CleanupConfirmed && result.FailureCode == null && reviewSha256 != null && runtimePid is int parent
                    && sequence > 0 && sequence == dispatchedSequence && sequence == settledSequence
                    ? new { runtimePid = parent, sequence, reviewSha256 }
                    : null;
                SaveLedger(lease, requestId!, profileName, "terminal", created, deleted, expectedHash: ledgerHash,
                    abandonedBeforeDispatch: abandoned ? runtimePid : null, abandonedDuringPreparation: !projectionSent,
                    interruptedAfterDispatch: interrupted, reviewCompletion: reviewCompletion);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidDataException)
            { result = new(null, "", "", "ledger_write_failed", result.CleanupConfirmed && (!created || deleted)); }
        }
        try
        {
            // Do not use the cancelled command token for its terminal receipt.
            using var receiptTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            if (result.FailureCode == null && reviewSha256 != null)
                await WriteAsync(output, new { protocol, type = "reviewed", requestId, reviewSha256 }, receiptTimeout.Token)
                    .WaitAsync(TimeSpan.FromSeconds(5));
            await WriteAsync(output, new
            {
                protocol,
                type = "result",
                requestId,
                result.ExitCode,
                result.Stdout,
                result.Stderr,
                result.FailureCode,
                result.CleanupConfirmed,
                result.NativeErrorCode,
                profileCreated = created,
                profileDeleted = deleted
            }, receiptTimeout.Token).WaitAsync(TimeSpan.FromSeconds(5));
        }
        catch (IOException) { return 2; }
        catch (OperationCanceledException) { return 2; }
        catch (TimeoutException) { return 2; }
        return result.FailureCode == null ? 0 : 1;
    }

    private static bool IsProtocolFailure(Exception ex) => ex is JsonException or InvalidDataException
        or InvalidOperationException or FormatException or OverflowException or ArgumentException or KeyNotFoundException;

    private static void Invalid() => throw new InvalidDataException("invalid_host_request");
    private static IEnumerable<JsonElement> BoundedArray(JsonElement value, int min, int max)
    {
        if (value.ValueKind != JsonValueKind.Array || value.GetArrayLength() < min || value.GetArrayLength() > max) Invalid();
        return value.EnumerateArray();
    }
    private static string StringValue(JsonElement value)
    {
        if (value.ValueKind != JsonValueKind.String) { Invalid(); }
        var text = value.GetString()!;
        if (text.Contains('\0')) Invalid();
        return text;
    }
    private static string Text(JsonElement value, string name) => StringValue(value.GetProperty(name));
    private static JsonElement Object(JsonDocument? document, params string[] fields)
    { if (document == null) Invalid(); return Object(document!.RootElement, fields); }
    private static JsonElement Object(JsonElement value, params string[] fields)
    {
        if (value.ValueKind != JsonValueKind.Object) Invalid();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in value.EnumerateObject())
            if (!seen.Add(property.Name) || (fields.Length > 0 && !fields.Contains(property.Name, StringComparer.Ordinal))) Invalid();
        if (fields.Length > 0 && fields.Any(field => !seen.Contains(field))) Invalid();
        return value;
    }
    private static void ValidateHeader(JsonElement value, string type, string? id = null, string protocol = Protocol)
    {
        if (Text(value, "protocol") != protocol || Text(value, "type") != type
            || (id != null && Text(value, "requestId") != id)) Invalid();
    }

    private static string LocalDirectory(string value)
    {
        var full = LocalPath(value);
        for (var directory = new DirectoryInfo(full); directory != null; directory = directory.Parent)
            if (!directory.Exists || (directory.Attributes & FileAttributes.ReparsePoint) != 0) Invalid();
        return full;
    }
    private static string LocalPath(string value)
    {
        if (!Path.IsPathFullyQualified(value) || value.StartsWith("\\\\", StringComparison.Ordinal)
            || value.Length < 3 || value[1] != ':' || value.AsSpan(2).Contains(':')) Invalid();
        return Path.TrimEndingDirectorySeparator(Path.GetFullPath(value));
    }
    private static string ProjectionPath(string root, string value, bool directory)
    {
        var full = LocalPath(value);
        if (!full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) Invalid();
        if (directory) return LocalDirectory(full);
        LocalDirectory(Path.GetDirectoryName(full)!);
        if (!File.Exists(full) || (File.GetAttributes(full) & FileAttributes.ReparsePoint) != 0) Invalid();
        return full;
    }

    private static string SaveLedger(string root, string id, string profile, string phase, bool created, bool deleted,
        bool createNew = false, string? expectedHash = null, int? abandonedBeforeDispatch = null, bool abandonedDuringPreparation = false,
        object? interruptedAfterDispatch = null, object? reviewCompletion = null)
    {
        LocalDirectory(root);
        var target = Path.Combine(root, "profile-owner.json");
        if (File.Exists(target) && (File.GetAttributes(target) & FileAttributes.ReparsePoint) != 0) Invalid();
        if (!createNew && (expectedHash == null || !File.Exists(target)
            || Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(target))) != expectedHash)) Invalid();
        using var owner = System.Diagnostics.Process.GetCurrentProcess();
        var record = new System.Collections.Generic.Dictionary<string, object>
        {
            ["protocol"] = Protocol, ["requestId"] = id, ["profileName"] = profile,
            ["ownerPid"] = Environment.ProcessId, ["ownerStartedAt"] = owner.StartTime.ToUniversalTime(),
            ["phase"] = phase, ["profileCreated"] = created, ["profileDeleted"] = deleted
        };
        if (abandonedBeforeDispatch is int deadParent)
        {
            record.Add("abandonedBeforeDispatch", deadParent);
            if (abandonedDuringPreparation) record.Add("abandonedDuringPreparation", true);
        }
        if (interruptedAfterDispatch != null) record.Add("interruptedAfterDispatch", interruptedAfterDispatch);
        if (reviewCompletion != null) record.Add("reviewCompletion", reviewCompletion);
        var bytes = JsonSerializer.SerializeToUtf8Bytes(record);
        // The owner directory must stay private and ungranted to the child.
        var temporary = createNew ? target : Path.Combine(root, ".profile-owner-" + Guid.NewGuid().ToString("N"));
        using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        { file.Write(bytes); file.Flush(flushToDisk: true); }
        if (!createNew) File.Move(temporary, target, overwrite: true);
        return Convert.ToHexString(SHA256.HashData(bytes));
    }

    private static async Task WriteAsync(Stream output, object message, CancellationToken token, int maxBytes = 0)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(message, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
        if (maxBytes > 0 && bytes.Length > maxBytes)
            throw new WindowsIsolationException("projection_limit");
        await output.WriteAsync(bytes, token);
        await output.WriteAsync(new byte[] { 10 }, token);
        await output.FlushAsync(token);
    }

    private sealed class Frames(Stream input)
    {
        private readonly byte[] buffer = new byte[4096];
        private int start, end;
        public async Task<JsonDocument?> ReadAsync(CancellationToken token)
        {
            using var frame = new MemoryStream();
            while (true)
            {
                if (start == end)
                {
                    end = await input.ReadAsync(buffer, token); start = 0;
                    if (end == 0) { if (frame.Length != 0) Invalid(); return null; }
                }
                var newline = Array.IndexOf(buffer, (byte)10, start, end - start);
                var count = (newline < 0 ? end : newline) - start;
                if (frame.Length + count > MaxFrameBytes) Invalid();
                frame.Write(buffer, start, count); start += count;
                if (newline < 0) continue;
                start++;
                var text = Utf8.GetString(frame.ToArray());
                return JsonDocument.Parse(text, new JsonDocumentOptions { MaxDepth = 16 });
            }
        }
    }
}
