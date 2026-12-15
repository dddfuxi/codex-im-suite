using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

internal sealed partial class PermissionSnapshotFile
{
    // Use the same validator, version hash and writer lock as the native panel. Preserve
    // candidate records, field casing and additional metadata instead of rebuilding the roster.
    internal static object Members(string dataDir, string command, JsonElement payload, HashSet<string> protectedOwners)
    {
        var file = new VersionedJsonFile<JsonObject>(Path.Combine(dataDir, "permissions.json"), new(), Validate);
        var current = file.Read(() => throw new InvalidDataException());
        var subjects = (current["subjects"] ?? current["Subjects"])!.AsArray();
        if (subjects.Count > 4096) throw new InvalidDataException();
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var members = new Dictionary<string, (string Role, JsonObject Subject)>(StringComparer.Ordinal);
        var displayFor = command == "permissions.members.get" && OwnerPanelStdio.Exact(payload, "displayFor")
            ? payload.GetProperty("displayFor").GetString() : null;
        JsonObject? self = null;
        foreach (var item in subjects)
        {
            var subject = item!.AsObject();
            var channel = Field(subject, "channelType", "ChannelType").Trim().ToLowerInvariant();
            if (channel is not ("feishu" or "lark")) continue;
            var userId = Field(subject, "userId", "UserId").Trim();
            if (!seen.Add(userId)) throw new InvalidDataException();
            var role = Field(subject, "role", "Role").Trim().ToLowerInvariant();
            if (channel == "feishu" && role == "owner" && userId == displayFor) self = subject;
            if (channel == "feishu" && role is ("operator" or "viewer") && !protectedOwners.Contains(userId)
                && Regex.IsMatch(userId, @"\Aou_[A-Za-z0-9_-]{1,120}\z", RegexOptions.CultureInvariant))
                members.Add(userId, (role, subject));
        }
        if (command == "permissions.members.get" && OwnerPanelStdio.Exact(payload))
            return new { revision = file.ObservedRevision, members = members.Select(m => new { userId = m.Key, role = m.Value.Role }) };
        // Optional read-only projection for the requesting Owner. Never include
        // other Owners, candidates or history records in the native response.
        if (self != null && displayFor != null && Regex.IsMatch(displayFor, @"\Aou_[A-Za-z0-9_-]{1,120}\z"))
        {
            var directory = FeishuPermissionDirectory.Read(dataDir);
            string Label(string id, JsonObject row) => directory.Name(id, (row["displayName"] ?? row["DisplayName"])?.GetValue<string>());
            return new { revision = file.ObservedRevision, selfName = Label(displayFor, self),
                members = members.Select(m => new { userId = m.Key, role = m.Value.Role, displayName = Label(m.Key, m.Value.Subject) }) };
        }
        if (command != "permissions.members.set" || !OwnerPanelStdio.Exact(payload, "expectedRevision", "userId", "role")
            || payload.GetProperty("expectedRevision").GetString() != file.ObservedRevision
            || payload.GetProperty("userId").GetString() is not { } id || !members.TryGetValue(id, out var member)
            || payload.GetProperty("role").GetString() is not { } next || next is not ("viewer" or "operator")
            || member.Role == next) throw new InvalidDataException();

        var at = DateTime.UtcNow.ToString("O");
        member.Subject[member.Subject.ContainsKey("role") ? "role" : "Role"] = next;
        SetTime(member.Subject, at);
        SetTime(current, at);
        // Operator and Viewer have identical env membership. Owner and the legacy allow-list stay untouched.
        file.Write(current);
        return new { revision = file.ObservedRevision, userId = id, role = next };
    }

    private static string Field(JsonObject item, string camel, string pascal)
        => (item[camel] ?? item[pascal])?.GetValue<string>() ?? throw new InvalidDataException();

    private static void SetTime(JsonObject item, string at)
    {
        var key = item.Select(pair => pair.Key).FirstOrDefault(key => key.Equals("updatedAt", StringComparison.OrdinalIgnoreCase));
        item[key ?? (item.ContainsKey("Role") || item.ContainsKey("Subjects") ? "UpdatedAt" : "updatedAt")] = at;
    }
}
