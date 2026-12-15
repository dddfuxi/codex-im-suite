namespace ClaudeToImControlPanel;

internal static class CodexModelSettingsSupport
{
    internal static bool ShouldPassModel(string? model)
        => !string.IsNullOrWhiteSpace(model);

    internal static string BuildLoadedSummary(string source, string model, string effort, string runtimeBackend = "codex")
    {
        if (runtimeBackend == "claude")
            return "已选择 Claude 作为 Bridge 运行引擎。保存的 Codex 模型设置不控制默认回合。";
        if (runtimeBackend == "auto")
            return "Bridge 运行引擎设为自动：Claude 可用时优先使用 Claude，回退到 Codex 时才读取对应模型设置。实际执行器请查看运行历程。";
        var normalizedSource = string.IsNullOrWhiteSpace(source) ? "official" : source.Trim();
        var modelText = string.IsNullOrWhiteSpace(model) ? "来源默认模型" : model.Trim();
        var normalizedEffort = string.IsNullOrWhiteSpace(effort) ? "low" : effort.Trim();
        return $"Bridge 已加载 Codex 配置：来源={normalizedSource}，模型={modelText}，普通任务推理强度={normalizedEffort}。实际任务参数请查看 Workflow。";
    }
}
