using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

internal sealed record ScheduledTaskCliExecutionResult(int ExitCode, string Stdout, string Stderr);
internal sealed record ScheduledTaskCliInvocation(string FileName, IReadOnlyList<string> Arguments, string WorkingDirectory, IReadOnlyDictionary<string, string?> Environment, int TimeoutMs, bool UseShellExecute = false);
internal sealed record ScheduledTaskPanelSnapshot(bool Available, string Error, JsonElement Status, IReadOnlyList<JsonElement> Items);
internal delegate Task<ScheduledTaskCliExecutionResult> ScheduledTaskCliCommandExecutor(ScheduledTaskCliInvocation invocation);

internal static class ScheduledTaskCommandPolicy
{
    public static string? GetRequiredRole(string command) => command switch
    {
        "scheduledTasks.list" or "scheduledTasks.get" or "scheduledTasks.pause" or "scheduledTasks.resume" or "scheduledTasks.runNow" or "scheduledTasks.history" or "scheduledTasks.status" => "operator",
        "scheduledTasks.cancelRun" or "scheduledTasks.delete" or "scheduledTasks.retryDelivery" => "owner",
        _ => null,
    };
}

/// <summary>控制面板只调用 runtime CLI，不直接读写计划任务 Store。</summary>
internal sealed class ScheduledTaskGateway
{
    private const long MaxSafeVersion = 9_007_199_254_740_991;
    private const string Unconfirmed = "Runtime 未确认受理请求。请刷新列表，核对任务当前状态后再操作。";
    private static readonly HashSet<string> Allowed = new(StringComparer.Ordinal)
    { "list", "get", "pause", "resume", "run-now", "cancel-run", "delete", "history", "retry-delivery", "status" };
    private readonly SuiteTargetResolver.PanelRuntimeTarget? _target;
    private readonly string _ctiHome;
    private readonly Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>> _executor;
    private readonly string _nodeExecutable;

    public ScheduledTaskGateway(SuiteTargetResolver.PanelRuntimeTarget? target, string ctiHome,
        Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>>? executor = null, string nodeExecutable = "node")
    {
        _target = target;
        _ctiHome = Path.GetFullPath(ctiHome);
        _executor = executor ?? RuntimeCliProcess.ExecuteAsync;
        _nodeExecutable = string.IsNullOrWhiteSpace(nodeExecutable) ? "node" : nodeExecutable.Trim();
    }

    public async Task<JsonDocument> RunAsync(string command, JsonElement payload = default, CancellationToken cancellationToken = default)
    {
        if (!Allowed.Contains(command)) throw new InvalidOperationException($"未知计划任务命令：{command}");
        cancellationToken.ThrowIfCancellationRequested();
        var manualControl = command is "run-now" or "cancel-run";
        var cli = SuiteTargetResolver.RequirePanelRuntimeCli(_target, "scheduled-task-cli.mjs", "计划任务");
        var arguments = new List<string> { cli, command };
        var taskId = "";
        if (command is not ("list" or "status"))
        {
            taskId = ReadString(payload, "taskId");
            if (!Regex.IsMatch(taskId, @"\A[a-zA-Z0-9][a-zA-Z0-9_-]{5,80}\z"))
                throw new InvalidOperationException("计划任务 ID 无效，请刷新列表。");
            arguments.Add(taskId);
        }
        long expectedVersion = 0;
        if (command is "run-now" or "pause" or "resume" or "delete")
        {
            if (!payload.TryGetProperty("expectedVersion", out var version) || version.ValueKind != JsonValueKind.Number
                || !version.TryGetInt64(out expectedVersion) || expectedVersion < 1 || expectedVersion > MaxSafeVersion)
                throw new InvalidOperationException("计划任务版本无效，请刷新列表。");
            arguments.AddRange(["--expected-version", expectedVersion.ToString(CultureInfo.InvariantCulture)]);
        }
        var runId = "";
        if (command is "cancel-run" or "retry-delivery")
        {
            runId = ReadString(payload, "runId");
            if (!IsRunId(runId)) throw new InvalidOperationException("计划任务运行实例 ID 无效，请刷新列表。");
            arguments.AddRange(["--run-id", runId]);
        }
        arguments.Add("--json");
        var invocation = new RuntimeCliInvocation(_nodeExecutable, arguments, Path.GetDirectoryName(cli)!,
            new Dictionary<string, string?> { ["CTI_HOME"] = _ctiHome, ["NODE_OPTIONS"] = null, ["NODE_PATH"] = null },
            manualControl ? 20_000 : 120_000, CancellationToken: cancellationToken, StrictUtf8: true);
        try
        {
            var result = await _executor(invocation);
            cancellationToken.ThrowIfCancellationRequested();
            if (result.ExitCode != 0)
                throw new InvalidOperationException($"计划任务 CLI 退出码 {result.ExitCode}：{(string.IsNullOrWhiteSpace(result.Stderr) ? result.Stdout : result.Stderr).Trim()}");
            if (manualControl && result.Stderr.Length != 0) throw new InvalidOperationException(Unconfirmed);
            var document = JsonDocument.Parse(result.Stdout);
            if (command is "pause" or "resume" && !IsToggleReceipt(document.RootElement, taskId, expectedVersion, command == "resume"))
            {
                document.Dispose();
                throw new InvalidOperationException("未确认计划任务的新版本。请刷新核对启用状态。");
            }
            if (!manualControl || IsAccepted(document.RootElement, command, taskId, runId)) return document;
            document.Dispose();
            throw new InvalidOperationException(Unconfirmed);
        }
        catch (Exception error) when (manualControl && error is not OperationCanceledException)
        {
            throw new InvalidOperationException(Unconfirmed);
        }
        catch (JsonException error)
        {
            throw new InvalidOperationException($"计划任务 CLI 未返回合法 JSON：{error.Message}");
        }
    }

    public async Task<ScheduledTaskPanelSnapshot> ReadPanelStateAsync(CancellationToken cancellationToken = default)
    {
        try
        {
            using var statusDocument = await RunAsync("status", cancellationToken: cancellationToken);
            using var listDocument = await RunAsync("list", cancellationToken: cancellationToken);
            var items = listDocument.RootElement.TryGetProperty("items", out var itemsElement)
                && itemsElement.ValueKind == JsonValueKind.Array
                ? itemsElement.EnumerateArray().Select(item => item.Clone()).ToArray()
                : Array.Empty<JsonElement>();
            return new ScheduledTaskPanelSnapshot(true, "", statusDocument.RootElement.Clone(), items);
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            return new ScheduledTaskPanelSnapshot(false, error.Message, JsonSerializer.SerializeToElement(new { }), Array.Empty<JsonElement>());
        }
    }

    private static bool IsToggleReceipt(JsonElement receipt, string taskId, long previous, bool enabled)
        => receipt.ValueKind == JsonValueKind.Object
            && receipt.EnumerateObject().Count(field => field.Name is "id" or "enabled" or "version") == 3
            && ReadString(receipt, "id") == taskId
            && receipt.TryGetProperty("enabled", out var status) && status.ValueKind == (enabled ? JsonValueKind.True : JsonValueKind.False)
            && receipt.TryGetProperty("version", out var version) && version.ValueKind == JsonValueKind.Number
            && version.TryGetInt64(out var next) && next == previous + 1 && next <= MaxSafeVersion;

    private static bool IsAccepted(JsonElement receipt, string command, string taskId, string runId)
    {
        if (receipt.ValueKind != JsonValueKind.Object || receipt.EnumerateObject().Count() != 4
            || !receipt.TryGetProperty("ok", out var ok) || ok.ValueKind != JsonValueKind.True
            || ReadString(receipt, "command") != command || ReadString(receipt, "taskId") != taskId)
            return false;
        var acceptedRunId = ReadString(receipt, "runId");
        return IsRunId(acceptedRunId) && (command == "run-now" || acceptedRunId == runId);
    }

    private static bool IsRunId(string value) => Regex.IsMatch(value, @"\A[a-zA-Z0-9][a-zA-Z0-9._:-]{0,179}\z");
    private static string ReadString(JsonElement payload, string name) => payload.ValueKind == JsonValueKind.Object && payload.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() ?? "" : "";

}
