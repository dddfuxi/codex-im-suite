using System.Text.Json;

namespace ClaudeToImControlPanel;

// The allow-list belongs to the current bot. Absence preserves legacy routing;
// explicitly clearing it must never opt a managed bot back into automatic routing.
internal static class ExecutorSettings
{
    internal const string EnabledKey = "CTI_ENABLED_EXECUTOR_IDS";
    internal const string ModelKey = "CTI_DSH_MODEL";
    internal static bool Supported(string id) => id is "codex" or "claude-cli" or "mavis-agent" or "deepseek-harness";

    internal static string[] ParseEnabled(string value)
    {
        var ids = value.Split(',');
        if (ids.Length > 4 || ids.Any(id => !Supported(id)) || ids.Distinct().Count() != ids.Length)
            throw new InvalidOperationException("请至少启用一个执行器。列表只能包含受支持的执行器，且不能重复。");
        return ids;
    }

    internal static void Apply(BotFleet.Profile bot, SettingsSnapshot settings, JsonElement values, bool local)
    {
        if (values.ValueKind != JsonValueKind.Object) return;
        var changeList = values.TryGetProperty("enabledExecutorIds", out var list);
        var changeModel = values.TryGetProperty("dshModel", out var model);
        var changeDefault = values.TryGetProperty("defaultExecutorId", out var executor);
        var changeRuntime = values.TryGetProperty("runtimeBackend", out _);
        if (!changeList && !changeModel && !changeDefault && !changeRuntime) return;
        var current = bot.Get(EnabledKey);
        var next = changeDefault ? settings.DefaultExecutorId : bot.Get("CTI_DEFAULT_EXECUTOR_ID");
        if (!local && (changeList || changeModel || current.Length != 0 || next == "deepseek-harness"))
            throw new InvalidOperationException("请在本机面板设置执行器和 DeepSeek Harness 模型。");
        if (values.EnumerateObject().Where(p => p.Name is "enabledExecutorIds" or "dshModel" or "defaultExecutorId" or "runtimeBackend")
            .GroupBy(p => p.Name).Any(g => g.Count() > 1))
            throw new InvalidOperationException("执行器设置包含重复字段。");
        if ((changeList && list.ValueKind != JsonValueKind.String) || (changeModel && model.ValueKind != JsonValueKind.String)
            || (changeDefault && executor.ValueKind != JsonValueKind.String))
            throw new InvalidOperationException("执行器设置格式无效。");
        if (changeModel && settings.DshModel is not ("" or DeepSeek.Flash or DeepSeek.Pro))
            throw new InvalidOperationException("DeepSeek Harness 只支持默认、Flash 或 V4 Pro。");
        if (bot.Pinned && ((changeDefault && next != bot.Get("CTI_DEFAULT_EXECUTOR_ID"))
            || (changeRuntime && settings.RuntimeBackend != bot.Get("CTI_RUNTIME"))))
            throw new InvalidOperationException("请在主面板的「机器人管理」中更换默认执行器。");
        if (changeDefault && next == "deepseek" && bot.Harness != "deepseek")
            throw new InvalidOperationException("DeepSeek API 不是执行器，请选择 DeepSeek Harness。");
        if (changeList || (current.Length > 0 && (changeDefault || changeRuntime)))
        {
            var enabled = ParseEnabled(changeList ? settings.EnabledExecutorIds : current);
            if (!enabled.Contains(next))
                throw new InvalidOperationException("默认执行器必须在当前机器人的已启用列表中。");
            var engine = changeRuntime ? settings.RuntimeBackend : bot.Get("CTI_RUNTIME");
            if (engine != (next == "claude-cli" ? "claude" : "codex"))
                throw new InvalidOperationException("默认执行器和运行引擎不匹配，请在设置页重新选择默认执行器。");
            if (changeList)
            {
                bot.Set(EnabledKey, settings.EnabledExecutorIds);
                if (enabled.Contains("mavis-agent")) bot.Set("CTI_MAVIS_ENABLED", "true");
            }
        }
        else if (changeDefault && next == "deepseek-harness" && bot.Harness != "deepseek-harness")
            throw new InvalidOperationException("请先在设置页启用 DeepSeek Harness。");
        if (changeModel) bot.Set(ModelKey, settings.DshModel);
        if (changeRuntime) bot.Set("CTI_RUNTIME", settings.RuntimeBackend);
        if (changeDefault) bot.Set("CTI_DEFAULT_EXECUTOR_ID", next);
    }
}
