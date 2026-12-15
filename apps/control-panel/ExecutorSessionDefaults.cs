using System.Text.Json;
using System.Text.Json.Nodes;

namespace ClaudeToImControlPanel;

internal static class ExecutorSessionDefaults
{
    private static VersionedJsonFile<Dictionary<string, string>> Store(BotFleet.Profile bot)
    {
        var explicitList = bot.Get(ExecutorSettings.EnabledKey).Length > 0;
        var file = explicitList ? "executor-session-defaults-v2.json" : "executor-session-defaults.json";
        var path = Path.Combine(bot.Home, "runtime", file);
        if (explicitList) _ = BotFleet.Bytes(path); // Match Runtime's 1 MiB and single-link read boundary.
        return new(path, new JsonSerializerOptions(), root =>
        {
            var ids = new HashSet<string>(StringComparer.Ordinal);
            return root.ValueKind == JsonValueKind.Object &&
                (!explicitList || System.Text.Encoding.UTF8.GetByteCount(root.GetRawText()) <= 1024 * 1024) &&
                root.EnumerateObject().All(item =>
                ids.Add(item.Name) && item.Value.ValueKind == JsonValueKind.String &&
                (!explicitList || (ValidSessionId(item.Name) && ExecutorSettings.Supported(item.Value.GetString()!))));
        });
    }

    private static bool ValidSessionId(string id) =>
        !string.IsNullOrWhiteSpace(id) && id.Length <= 256 && !id.Any(char.IsControl);

    private static JsonObject Display(Dictionary<string, string> defaults)
    {
        var result = new JsonObject();
        // A disabled executor still owns its explicit selection until the user clears it.
        foreach (var (id, executor) in defaults) result[id] = executor;
        return result;
    }

    internal static JsonObject? ReadForDisplay(BotFleet fleet)
    {
        try
        {
            var bot = fleet.Read(fleet.CurrentId);
            var list = bot.Get(ExecutorSettings.EnabledKey);
            if (list.Length == 0 && bot.Pinned) return [];
            if (list.Length > 0) ExecutorSettings.ParseEnabled(list);
            return Display(Store(bot).Read(() => []));
        }
        catch { return null; } // Unknown is not equivalent to inheriting the default.
    }

    internal static object Change(BotFleet fleet, JsonElement payload, bool local)
    {
        if (!local || payload.ValueKind != JsonValueKind.Object || payload.EnumerateObject().Count() != 2 ||
            !payload.TryGetProperty("sessionId", out var session) || session.ValueKind != JsonValueKind.String ||
            !payload.TryGetProperty("executorId", out var executor) || executor.ValueKind != JsonValueKind.String)
            throw new InvalidOperationException("仅可在本机面板选择当前机器人的会话和执行器。");
        var sessionId = session.GetString()!;
        var executorId = executor.GetString()!;
        if (!ValidSessionId(sessionId))
            throw new InvalidOperationException("会话标识无效。");
        return fleet.Exclusive(() =>
        {
            var bot = fleet.Read(fleet.CurrentId);
            var enabled = ExecutorSettings.ParseEnabled(bot.Get(ExecutorSettings.EnabledKey));
            if (executorId.Length > 0 && (enabled.Length < 2 || !enabled.Contains(executorId)))
                throw new InvalidOperationException("请先在此机器人的设置页启用所需执行器。");
            var bytes = BotFleet.Bytes(Path.Combine(bot.Home, "data", "sessions.json"), 16 * 1024 * 1024);
            if (bytes == null || !HasSession(bytes, sessionId))
                throw new InvalidOperationException("当前机器人没有此会话，请刷新后重新选择。");
            var file = Store(bot);
            var defaults = file.Read(() => []);
            if (executorId.Length == 0) defaults.Remove(sessionId);
            else defaults[sessionId] = executorId;
            file.Write(defaults);
            return new { ok = true, sessionId, executorId, sessionDefaults = Display(defaults) };
        });
    }

    private static bool HasSession(byte[] bytes, string sessionId)
    {
        try
        {
            using var doc = JsonDocument.Parse(bytes);
            var root = doc.RootElement;
            return root.ValueKind == JsonValueKind.Object && root.EnumerateObject().Count(p => p.Name == sessionId) == 1
                && root.TryGetProperty(sessionId, out var item) && item.ValueKind == JsonValueKind.Object
                && item.EnumerateObject().Count(p => p.Name == "id") == 1
                && item.GetProperty("id").ValueKind == JsonValueKind.String && item.GetProperty("id").ValueEquals(sessionId);
        }
        catch (JsonException) { return false; }
    }
}
