using System.Text.Json;

namespace ClaudeToImControlPanel;

internal static class ActiveReplyCommandPolicy
{
    public static string? GetRequiredRole(string command)
        => string.Equals(command, "workflow.cancelActiveReply", StringComparison.Ordinal) ? "operator" : null;
}

/// <summary>
/// 面板通过 Runtime 自带 CLI 把终止请求交给仍在运行的 Bridge；这里不直接
/// 改 Workflow 状态文件，也不通过停止服务伪造取消。
/// </summary>
internal sealed class ActiveReplyGateway(
    SuiteTargetResolver.PanelRuntimeTarget? target, string ctiHome,
    Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>>? executor = null, string nodeExecutable = "node")
{
    public async Task<JsonDocument> CancelAsync(string runId, CancellationToken cancellation = default)
    {
        if (!System.Text.RegularExpressions.Regex.IsMatch(runId, @"\A[a-zA-Z0-9._:-]{1,180}\z"))
            throw new InvalidOperationException("任务编号无效。");
        var cli = SuiteTargetResolver.RequirePanelRuntimeCli(target, "active-reply-control-cli.mjs", "终止回复");
        try
        {
            var result = await (executor ?? RuntimeCliProcess.ExecuteAsync)(new RuntimeCliInvocation(
                nodeExecutable, [cli, "cancel", runId, "--json"], Path.GetDirectoryName(cli)!,
                new Dictionary<string,string?> { ["CTI_HOME"] = Path.GetFullPath(ctiHome), ["NODE_OPTIONS"] = null, ["NODE_PATH"] = null },
                20_000, CancellationToken: cancellation, StrictUtf8: true));
            if (result.ExitCode != 0 || result.Stderr.Length != 0) throw new JsonException();
            var doc = JsonDocument.Parse(result.Stdout);
            try
            {
                var obj = doc.RootElement;
                if (obj.ValueKind == JsonValueKind.Object &&
                    obj.EnumerateObject().DistinctBy(p => p.Name).Count() == obj.EnumerateObject().Count() &&
                    obj.GetProperty("protocol").GetString() == "cti-active-reply-control/v1" &&
                    Guid.TryParseExact(obj.GetProperty("requestId").GetString(), "D", out _) &&
                    obj.GetProperty("workflowRunId").GetString() == runId &&
                    obj.GetProperty("ok").ValueKind == JsonValueKind.True &&
                    obj.GetProperty("disposition").GetString() is "accepted" or "already_terminal") return doc;
                throw new JsonException();
            }
            catch { doc.Dispose(); throw; }
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new InvalidOperationException("未确认终止请求，请刷新任务状态。");
        }
    }
}
