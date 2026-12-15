using System.Text.Json;

namespace ClaudeToImControlPanel;

internal sealed record ModelApiProbeRequest(string Kind, string BaseUrl, string Model, string ApiKeyAction, string ApiKey, int TimeoutMs);
internal sealed record ModelApiProbeResult(string Protocol, string Action, bool Ok, string State, string RecommendedMode,
    string Message, string Kind, string BaseUrl, string Model, int ToolCallCount, string[] ToolNames, bool Persisted);
internal sealed record ModelApiReplyStyleRequest(string Text);
internal sealed record ModelApiReplyStyleResult(string Protocol, string Status, string Draft);

/// <summary>Model URL resolution, HTTP requests and capability decisions belong to Runtime.</summary>
internal sealed class ModelApiGateway
{
    private const string Protocol = "cti-model-api-probe/v2";
    private const string CliName = "model-api-control-cli.mjs";
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);
    private readonly SuiteTargetResolver.PanelRuntimeTarget? _target;
    private readonly string _ctiHome;
    private readonly Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>> _executor;

    internal ModelApiGateway(SuiteTargetResolver.PanelRuntimeTarget? target, string ctiHome,
        Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>>? executor = null)
    {
        _target = target;
        _ctiHome = Path.GetFullPath(ctiHome);
        _executor = executor ?? RuntimeCliProcess.ExecuteAsync;
    }

    internal async Task<ModelApiProbeResult> ProbeAsync(string action, ModelApiProbeRequest input, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (action is not ("health" or "inference" or "inference-stream" or "tools")) throw new InvalidOperationException("model_api_probe_invalid_action");
        if (input.Kind is not ("ollama" or "lmstudio" or "custom" or "openai-compatible" or "vllm")
            || input.BaseUrl.Length is < 1 or > 4096 || input.Model.Length > 256 || input.ApiKey.Length > 8192
            || input.ApiKeyAction is not ("keep" or "set" or "clear")
            || (input.ApiKeyAction == "set" ? string.IsNullOrWhiteSpace(input.ApiKey) || input.ApiKey.Any(char.IsControl) : input.ApiKey.Length != 0))
            throw new InvalidOperationException("model_api_probe_invalid_request");
        var request = input with { TimeoutMs = Math.Clamp(input.TimeoutMs, 1000, 120000) };
        var cli = SuiteTargetResolver.RequirePanelRuntimeCli(_target, CliName, "模型 API 检查");
        var output = await ExecuteAsync(cli, action, "CTI_MODEL_API_PROBE_REQUEST", request, request.TimeoutMs + 5000, cancellationToken);
        if (output.ExitCode != 0) throw new InvalidOperationException("model_api_probe_runtime_failed");
        try
        {
            using var document = JsonDocument.Parse(output.Stdout);
            RequireExactFields(document.RootElement, ["protocol", "action", "ok", "state", "recommendedMode", "message", "kind", "baseUrl", "model", "toolCallCount", "toolNames", "persisted"]);
            var result = document.Deserialize<ModelApiProbeResult>(JsonOptions) ?? throw new JsonException();
            if (result.Protocol != Protocol || result.Action != action || result.Kind != input.Kind || result.Model != input.Model
                || result.State is not ("ready" or "passed" or "text_only" or "failed")
                || result.RecommendedMode is not ("text_only" or "agent_verified") || result.Message is null || result.Message.Length > 512
                || result.BaseUrl is null || result.BaseUrl.Length > 4096 || result.ToolCallCount < 0 || result.ToolNames is null
                || result.ToolNames.Length > 1 || result.ToolNames.Any(item => item != "cti_probe_echo")
                || (result.State == "passed" ? result.ToolCallCount != 1 || result.ToolNames.Length != 1 : result.ToolNames.Length != 0)
                || result.Ok != (action == "tools" ? result.State == "passed" : result.State == "ready")
                || (action != "tools" && (result.State is not ("ready" or "failed") || result.ToolCallCount != 0 || result.ToolNames.Length != 0 || result.Persisted))
                || (action == "tools" && result.State == "ready")
                || result.RecommendedMode != (result.State == "passed" ? "agent_verified" : "text_only")) throw new JsonException();
            return result;
        }
        catch { throw new InvalidOperationException("model_api_probe_invalid_response"); }
    }

    internal async Task<string> DraftReplyStyleAsync(string text, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (text.Length > 2000 || string.IsNullOrWhiteSpace(text) || text.Contains('\0'))
            throw new InvalidOperationException("请输入 1 至 2000 字的回复风格要求。");

        var cli = SuiteTargetResolver.RequirePanelRuntimeCli(_target, CliName, "模型回复风格整理");
        RuntimeCliExecutionResult output;
        try
        {
            output = await ExecuteAsync(cli, "reply-style", "CTI_MODEL_API_REPLY_STYLE_REQUEST", new ModelApiReplyStyleRequest(text), 35_000, cancellationToken);
        }
        catch (OperationCanceledException) { throw; }
        catch (TimeoutException) { throw new InvalidOperationException("回复风格整理超时，请重试。"); }
        catch { throw new InvalidOperationException("无法启动本地模型整理，请检查 Runtime 构建或部署状态。"); }
        if (output.ExitCode != 0) throw new InvalidOperationException("本地模型整理失败，请检查已保存的模型配置。");

        ModelApiReplyStyleResult result;
        try
        {
            using var document = JsonDocument.Parse(output.Stdout);
            RequireExactFields(document.RootElement, ["protocol", "status", "draft"]);
            result = document.Deserialize<ModelApiReplyStyleResult>(JsonOptions) ?? throw new JsonException();
            if (result.Protocol != "cti-model-api-reply-style/v1" || result.Draft is null
                || (result.Status == "ready" ? result.Draft.Length is < 4 or > 120
                    || !result.Draft.StartsWith("回复时", StringComparison.Ordinal)
                    || result.Draft.Any(ch => char.IsControl(ch) || ch is '\u2028' or '\u2029' or '`' or '<' or '>')
                    : result.Draft.Length != 0 || result.Status is not ("timeout" or "invalid_draft" or "request_failed")))
                throw new JsonException();
        }
        catch { throw new InvalidOperationException("本地模型整理返回了无效结果。"); }

        return result.Status switch
        {
            "ready" => result.Draft,
            "timeout" => throw new InvalidOperationException("回复风格整理超时，请重试。"),
            "invalid_draft" => throw new InvalidOperationException("模型没有返回有效的单行回复风格草稿，请重试。"),
            _ => throw new InvalidOperationException("模型请求失败，请检查已保存的本地 API 地址、模型和密钥。"),
        };
    }

    private Task<RuntimeCliExecutionResult> ExecuteAsync<T>(string cli, string action, string inputKey, T request, int timeoutMs,
        CancellationToken cancellationToken)
        => _executor(new RuntimeCliInvocation("node", [cli, action, "--json"], Path.GetDirectoryName(cli)!,
            new Dictionary<string, string?> {
                [inputKey] = JsonSerializer.Serialize(request, JsonOptions),
                ["CTI_HOME"] = _ctiHome,
                ["NODE_OPTIONS"] = null, ["NODE_PATH"] = null,
                ["PYTHONUTF8"] = "1", ["PYTHONIOENCODING"] = "utf-8",
            }, timeoutMs, CancellationToken: cancellationToken));

    private static void RequireExactFields(JsonElement element, string[] expected)
    {
        var properties = element.EnumerateObject().Select(item => item.Name).OrderBy(item => item, StringComparer.Ordinal);
        if (!properties.SequenceEqual(expected.OrderBy(item => item, StringComparer.Ordinal))) throw new JsonException();
    }
}
