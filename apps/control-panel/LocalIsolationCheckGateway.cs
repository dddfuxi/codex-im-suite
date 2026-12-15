using System.Text.Json;

namespace ClaudeToImControlPanel;

internal sealed record LocalIsolationCheckResult(string Protocol, string Status);
internal sealed record IsolatedModelCheckResult(string Protocol, string Status);

internal static class LocalIsolationCheckGateway
{
    internal const string Command = "runtime.checkLocalIsolation";
    internal const string ModelCommand = "runtime.checkIsolatedModel";
    private static readonly SemaphoreSlim Gate = new(1, 1);
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    internal static async Task<object> CheckAsync(string command, string appBaseDirectory, string userProfile, string explicitSuiteRoot, string ctiHome,
        JsonElement payload, CancellationToken cancellationToken)
    {
        var withModel = command switch { ModelCommand => true, Command => false, _ => throw new InvalidOperationException() };
        if (payload.ValueKind != JsonValueKind.Object || payload.EnumerateObject().Any())
            throw new InvalidOperationException("隔离自检不接受参数。");
        if (!await Gate.WaitAsync(0, cancellationToken)) throw new InvalidOperationException("已有隔离自检正在运行。");
        try
        {
            var target = SuiteTargetResolver.ResolvePanelRuntime(appBaseDirectory, userProfile, explicitSuiteRoot);
            var cli = SuiteTargetResolver.RequirePanelRuntimeCli(target, "local-isolation-check-cli.mjs", "隔离自检");
            try
            {
                var result = await RuntimeCliProcess.ExecuteAsync(new RuntimeCliInvocation("node", [cli, withModel ? "check-model" : "check", "--json"],
                    Path.GetDirectoryName(cli)!, new Dictionary<string, string?> {
                        ["CTI_HOME"] = Path.GetFullPath(ctiHome), ["NODE_OPTIONS"] = null, ["NODE_PATH"] = null,
                    }, withModel ? 118_000 : 72_000, CancellationToken: cancellationToken));
                if (result.ExitCode != 0 || result.Stderr.Length != 0) throw new JsonException();
                return withModel ? ParseModelResult(result.Stdout) : ParseResult(result.Stdout);
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw new InvalidOperationException("隔离自检超时，未确认通过。"); }
            catch { throw new InvalidOperationException("隔离自检未返回有效结果，请检查 Runtime 和 .NET 9。"); }
        }
        finally { Gate.Release(); }
    }

    private static T ReadResult<T>(string json)
    {
        using var document = JsonDocument.Parse(json);
        if (document.RootElement.ValueKind != JsonValueKind.Object
            || !document.RootElement.EnumerateObject().Select(item => item.Name).OrderBy(name => name, StringComparer.Ordinal)
                .SequenceEqual(new[] { "protocol", "status" })) throw new JsonException();
        return document.Deserialize<T>(JsonOptions) ?? throw new JsonException();
    }

    internal static LocalIsolationCheckResult ParseResult(string json)
    {
        var result = ReadResult<LocalIsolationCheckResult>(json);
        return result is { Protocol: "cti-local-isolation-check/v1", Status: "passed" or "unavailable" or "failed" or "cleanup_unconfirmed" }
            ? result : throw new JsonException();
    }

    internal static IsolatedModelCheckResult ParseModelResult(string json)
    {
        var result = ReadResult<IsolatedModelCheckResult>(json);
        return result is { Protocol: "cti-isolated-model-check/v1", Status: "passed" or "not_configured" or "request_failed" or "plan_rejected"
            or "isolation_unavailable" or "isolation_failed" or "cleanup_unconfirmed" or "answer_failed" or "answer_rejected" }
            ? result : throw new JsonException();
    }
}
