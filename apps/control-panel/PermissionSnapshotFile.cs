using System.Text.Json;

namespace ClaudeToImControlPanel;

internal sealed partial class PermissionSnapshotFile(string path)
{
    private readonly VersionedJsonFile<PermissionSnapshot> _file = new(path,
        new JsonSerializerOptions { PropertyNameCaseInsensitive = true }, Validate);

    internal PermissionSnapshot Read() => _file.Read(() => new PermissionSnapshot());
    internal void Write(PermissionSnapshot snapshot) => _file.Write(snapshot);

    private static bool ObjectFields(JsonElement value, out Dictionary<string, JsonElement> fields)
    {
        fields = new(StringComparer.OrdinalIgnoreCase);
        if (value.ValueKind != JsonValueKind.Object) return false;
        foreach (var property in value.EnumerateObject())
            if (!fields.TryAdd(property.Name, property.Value)) return false;
        return true;
    }

    private static bool Text(Dictionary<string, JsonElement> fields, string key, bool required = false)
        => fields.TryGetValue(key, out var value)
            ? value.ValueKind == JsonValueKind.String && (!required || !string.IsNullOrWhiteSpace(value.GetString()))
            : !required;

    private static bool Validate(JsonElement value)
    {
        if (!ObjectFields(value, out var root)
            || !Text(root, "Protocol", true) || root["Protocol"].GetString() != "cti-permissions/v1"
            || !Text(root, "UpdatedAt")
            || !root.TryGetValue("Subjects", out var subjects) || subjects.ValueKind != JsonValueKind.Array) return false;
        foreach (var subject in subjects.EnumerateArray())
        {
            if (!ObjectFields(subject, out var item)
                || !Text(item, "ChannelType", true) || !Text(item, "UserId", true) || !Text(item, "Role", true)
                || !Text(item, "DisplayName") || !Text(item, "Source") || !Text(item, "FirstSeenAt")
                || !Text(item, "LastSeenAt") || !Text(item, "UpdatedAt")) return false;
            if (item["Role"].GetString()?.Trim().ToLowerInvariant() is not ("owner" or "operator" or "viewer")) return false;
            if (item["ChannelType"].GetString()?.Trim().ToLowerInvariant()
                is not ("telegram" or "tg" or "discord" or "feishu" or "lark" or "qq" or "weixin" or "wechat")) return false;
        }
        if (root.TryGetValue("Candidates", out var candidates))
        {
            if (candidates.ValueKind != JsonValueKind.Array) return false;
            foreach (var candidate in candidates.EnumerateArray())
            {
                if (!ObjectFields(candidate, out var item) || !Text(item, "ChannelType", true) || !Text(item, "UserId", true)
                    || !Text(item, "DisplayName") || !Text(item, "Source")) return false;
                if (item.TryGetValue("MessageCount", out var count) && (!count.TryGetInt32(out var number) || number < 0)) return false;
            }
        }
        return true;
    }
}
