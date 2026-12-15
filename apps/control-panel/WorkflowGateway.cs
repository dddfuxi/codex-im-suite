using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

/// <summary>Only the running Runtime can accept and persist Workflow retry commands.</summary>
internal sealed class WorkflowGateway(
    SuiteTargetResolver.PanelRuntimeTarget? target, string ctiHome,
    Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>>? executor = null, string nodeExecutable = "node")
{
    private const string Failure = "Runtime 未确认接受重试；请刷新运行历程，核对任务当前状态。";

    public async Task<JsonDocument> RetryAsync(string runId, string action, string resultHash = "", string deliveryStatus = "",
        CancellationToken cancellationToken = default)
    {
        if (!Regex.IsMatch(runId, @"\A[a-zA-Z0-9._:-]{1,180}\z")) throw new InvalidOperationException("runId 无效");
        var delivery = action is "retry_delivery" or "deliver_partial";
        if (delivery
            ? !Regex.IsMatch(resultHash, @"\A[a-f0-9]{64}\z")
                || deliveryStatus is not ("pending" or "sending" or "succeeded" or "failed" or "unknown")
            : action != "retry_execution" || resultHash.Length != 0 || deliveryStatus.Length != 0)
            throw new InvalidOperationException("重试操作无效，请刷新运行历程。");
        var cli = SuiteTargetResolver.RequirePanelRuntimeCli(target, "workflow-control-cli.mjs", "运行历程控制");
        try
        {
            string[] arguments = delivery
                ? [cli, action, runId, resultHash, deliveryStatus, "--json"]
                : [cli, action, runId, "--json"];
            var result = await (executor ?? RuntimeCliProcess.ExecuteAsync)(new RuntimeCliInvocation(
                nodeExecutable, arguments, Path.GetDirectoryName(cli)!,
                new Dictionary<string, string?> { ["CTI_HOME"] = Path.GetFullPath(ctiHome), ["NODE_OPTIONS"] = null, ["NODE_PATH"] = null },
                20_000, CancellationToken: cancellationToken));
            if (result.ExitCode != 0 || result.Stderr.Length != 0) throw new JsonException();
            var document = JsonDocument.Parse(result.Stdout);
            if (IsAccepted(document.RootElement, runId, action, resultHash, deliveryStatus)) return document;
            document.Dispose();
            throw new JsonException();
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new InvalidOperationException(Failure);
        }
    }

    private static bool IsAccepted(JsonElement result, string runId, string action, string resultHash, string deliveryStatus)
    {
        static bool HasUniqueNames(JsonElement element) => element.ValueKind == JsonValueKind.Object
            && element.EnumerateObject().Select(property => property.Name).Distinct(StringComparer.Ordinal).Count() == element.EnumerateObject().Count();
        static string? StringField(JsonElement element, string name) =>
            element.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;

        if (!(HasUniqueNames(result) && StringField(result, "protocol") == "cti-workflow-control/v2"
            && Guid.TryParseExact(StringField(result, "requestId"), "D", out _)
            && result.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True
            && StringField(result, "disposition") == "accepted"
            && result.TryGetProperty("run", out var run) && HasUniqueNames(run)
            && StringField(run, "id") == runId && StringField(run, "status") is "retry_pending" or "retrying"
            && run.TryGetProperty("retry", out var retry) && HasUniqueNames(retry))) return false;
        var hasDelivery = run.TryGetProperty("delivery", out var delivery);
        if (action == "retry_execution") return !hasDelivery && StringField(retry, "mode") is null or "execution";
        return hasDelivery && HasUniqueNames(delivery) && StringField(retry, "mode") == "delivery"
            && StringField(delivery, "resultHash") == resultHash
            && StringField(delivery, "status") == deliveryStatus
            && (action == "deliver_partial" ? StringField(delivery, "kind") == "partial_artifacts" : !delivery.TryGetProperty("kind", out _));
    }
}
