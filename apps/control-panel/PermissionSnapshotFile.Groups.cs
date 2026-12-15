using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

internal sealed record GroupPermissionSnapshot(string Protocol, GroupLimits[] Groups);
internal sealed record GroupLimits(string ChatId, string[] Denied, GroupMemberLimits[] Members);
internal sealed record GroupMemberLimits(string UserId, string[] Denied);
internal sealed record GroupPermissionRead(string Revision, GroupPermissionSnapshot Snapshot);
internal sealed record GroupPermissionSave(string ExpectedRevision, GroupPermissionSnapshot Snapshot);

internal sealed partial class PermissionSnapshotFile
{
    // Deliberately not part of permissions.json: legacy role writers cannot erase member limits.
    internal static class Groups
    {
        internal const string Protocol = "cti-feishu-group-permissions/v1";
        internal static readonly string[] Features = ["ask", "documents", "tools", "attachments", "cancel", "redeliver"];
        private static readonly JsonSerializerOptions Options = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

        internal static GroupPermissionRead Execute(string dataDir, string command, JsonElement payload)
        {
            var file = new VersionedJsonFile<GroupPermissionSnapshot>(
                Path.Combine(dataDir, "feishu-group-permissions.json"), Options, ValidSnapshot);
            var current = file.Read(() => new(Protocol, []));
            if (command == "permissions.groups.get" && (payload.ValueKind == JsonValueKind.Undefined || Exact(payload)))
                return new(file.ObservedRevision, current);
            if (command != "permissions.groups.save" || !Exact(payload, "expectedRevision", "snapshot")
                || payload.GetProperty("expectedRevision").ValueKind != JsonValueKind.String || !ValidSnapshot(payload.GetProperty("snapshot")))
                throw new VersionedJsonFileException("group_permissions_invalid");
            var request = payload.Deserialize<GroupPermissionSave>(Options)!;
            if (!string.Equals(request.ExpectedRevision, file.ObservedRevision, StringComparison.Ordinal))
                throw new VersionedJsonFileException("json_file_conflict");
            // VersionedJsonFile rechecks this same revision under its exclusive write lock.
            file.Write(request.Snapshot);
            return new(file.ObservedRevision, request.Snapshot);
        }

        private static bool Exact(JsonElement element, params string[] expected)
            => element.ValueKind == JsonValueKind.Object && element.EnumerateObject().Count() == expected.Length
                && expected.All(name => element.TryGetProperty(name, out _));

        private static bool ValidId(JsonElement element, string prefix, HashSet<string> ids)
            => element.ValueKind == JsonValueKind.String && element.GetString() is { } id
                && Regex.IsMatch(id, @"\A" + prefix + @"_[A-Za-z0-9_-]{1,120}\z", RegexOptions.CultureInvariant)
                && ids.Add(id);

        private static bool ValidDenials(JsonElement array)
        {
            if (array.ValueKind != JsonValueKind.Array || array.GetArrayLength() > Features.Length) return false;
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var element in array.EnumerateArray())
                if (element.ValueKind != JsonValueKind.String || element.GetString() is not { } feature
                    || !Features.Contains(feature, StringComparer.Ordinal) || !seen.Add(feature)) return false;
            return true;
        }

        private static bool ValidSnapshot(JsonElement value)
        {
            if (!Exact(value, "protocol", "groups") || value.GetProperty("protocol").ValueKind != JsonValueKind.String
                || value.GetProperty("protocol").GetString() != Protocol) return false;
            var groups = value.GetProperty("groups");
            if (groups.ValueKind != JsonValueKind.Array || groups.GetArrayLength() > 512) return false;
            var groupIds = new HashSet<string>(StringComparer.Ordinal);
            foreach (var group in groups.EnumerateArray())
            {
                if (!Exact(group, "chatId", "denied", "members") || !ValidId(group.GetProperty("chatId"), "oc", groupIds)
                    || !ValidDenials(group.GetProperty("denied"))) return false;
                var members = group.GetProperty("members");
                if (members.ValueKind != JsonValueKind.Array || members.GetArrayLength() > 2048) return false;
                var userIds = new HashSet<string>(StringComparer.Ordinal);
                foreach (var member in members.EnumerateArray())
                    if (!Exact(member, "userId", "denied") || !ValidId(member.GetProperty("userId"), "ou", userIds)
                        || !ValidDenials(member.GetProperty("denied"))) return false;
            }
            return true;
        }
    }
}
