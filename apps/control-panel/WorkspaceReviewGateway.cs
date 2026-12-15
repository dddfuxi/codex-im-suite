using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

internal sealed record WorkspaceReviewPanelRequest(string SessionId, string TurnId, string? RequestId, int Offset);
internal sealed record WorkspaceReviewPanelChange(int Index, int MountIndex, string RelativePath, string? Before, string? After);
internal sealed record WorkspaceReviewPanelPage(string RequestId, string ReviewSha256, int Offset, int Total, WorkspaceReviewPanelChange[] Changes);
internal sealed record WorkspaceReviewPanelResult(string Protocol, string[] RequestIds, WorkspaceReviewPanelPage? Review);

internal sealed class WorkspaceReviewGateway(SuiteTargetResolver.PanelRuntimeTarget? target, string ctiHome,
    Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>>? executor = null)
{
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private const string Id = @"\A[A-Za-z0-9._:-]{1,180}\z";
    private const string RequestId = @"\A[a-f0-9]{32}\z";
    private const string Failure = "无法核验隔离审阅，请检查 Runtime 版本或稍后刷新。";

    internal static WorkspaceReviewPanelRequest ParseRequest(JsonElement payload)
    {
        try
        {
            var names = payload.EnumerateObject().Select(x => x.Name).OrderBy(x => x, StringComparer.Ordinal);
            if (!names.SequenceEqual(new[] { "offset", "requestId", "sessionId", "turnId" })) throw new JsonException();
            var input = payload.Deserialize<WorkspaceReviewPanelRequest>(JsonOptions) ?? throw new JsonException();
            if (input.SessionId is null || !Regex.IsMatch(input.SessionId, Id) || input.TurnId is null || !Regex.IsMatch(input.TurnId, Id)
                || (input.RequestId is not null && !Regex.IsMatch(input.RequestId, RequestId))
                || input.Offset is < 0 or >= 2048 || (input.RequestId is null && input.Offset != 0)) throw new JsonException();
            return input;
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            throw new InvalidOperationException("隔离审阅查询参数无效。");
        }
    }

    internal async Task<WorkspaceReviewPanelResult> InspectAsync(JsonElement payload, CancellationToken cancellationToken = default)
    {
        var input = ParseRequest(payload);
        var cli = SuiteTargetResolver.RequirePanelRuntimeCli(target, "workspace-review-panel-cli.mjs", "隔离审阅查询");
        try
        {
            var output = await (executor ?? RuntimeCliProcess.ExecuteAsync)(new RuntimeCliInvocation(
                "node", [cli, "inspect", "--json"], Path.GetDirectoryName(cli)!,
                new Dictionary<string, string?> {
                    ["CTI_HOME"] = Path.GetFullPath(ctiHome),
                    ["CTI_WORKSPACE_REVIEW_QUERY"] = JsonSerializer.Serialize(input, JsonOptions),
                    ["NODE_OPTIONS"] = null, ["NODE_PATH"] = null,
                }, 20000, CancellationToken: cancellationToken));
            if (output.ExitCode != 0 || output.Stderr.Length != 0) throw new JsonException();
            return ParseResponse(output.Stdout, input);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            throw new InvalidOperationException(Failure);
        }
    }

    private static WorkspaceReviewPanelResult ParseResponse(string json, WorkspaceReviewPanelRequest input)
    {
        using var document = JsonDocument.Parse(json);
        var root = document.RootElement;
        static bool Has(JsonElement value, params string[] keys) => value.EnumerateObject().Select(x => x.Name)
            .OrderBy(x => x, StringComparer.Ordinal).SequenceEqual(keys.OrderBy(x => x, StringComparer.Ordinal));
        if (!Has(root, "protocol", "requestIds", "review")) throw new JsonException();
        var page = root.GetProperty("review");
        var result = root.Deserialize<WorkspaceReviewPanelResult>(JsonOptions) ?? throw new JsonException();
        if (result.Protocol != "cti-workspace-review-panel/v1" || result.RequestIds is null || result.RequestIds.Length > 32
            || result.RequestIds.Any(id => id is null || !Regex.IsMatch(id, RequestId))
            || result.RequestIds.Distinct(StringComparer.Ordinal).Count() != result.RequestIds.Length) throw new JsonException();
        if (result.Review is not { } review)
        {
            if (input.RequestId is not null || result.RequestIds.Length == 1) throw new JsonException();
            return result;
        }
        if (!Has(page, "requestId", "reviewSha256", "offset", "total", "changes")
            || !result.RequestIds.Contains(review.RequestId) || review.RequestId != (input.RequestId ?? result.RequestIds.Single())
            || review.ReviewSha256 is null || !Regex.IsMatch(review.ReviewSha256, @"\A[a-f0-9]{64}\z")
            || review.Offset != input.Offset || review.Total < review.Offset || review.Total > 2048 || review.Changes is null
            || review.Changes.Length != Math.Min(32, review.Total - review.Offset)) throw new JsonException();
        foreach (var (row, i) in page.GetProperty("changes").EnumerateArray().Select((row, i) => (row, i)))
        {
            var item = review.Changes[i];
            if (!Has(row, "index", "mountIndex", "relativePath", "before", "after") || item.Index != review.Offset + i + 1
                || item.MountIndex is < 0 or > 16 || item.RelativePath is null || item.RelativePath.Length is < 1 or > 1024
                || item.RelativePath.Split('/').Any(part => part is "" or "." or ".." || part.Contains(':') || part.Contains('\\') || part.Any(char.IsControl))
                || item.Before is not (null or "file" or "directory") || item.After is not (null or "file" or "directory")
                || (item.Before is null && item.After is null)) throw new JsonException();
        }
        return result;
    }
}
