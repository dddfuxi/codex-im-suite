using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace ClaudeToImControlPanel;

/// <summary>Read-only names for permission screens. Never a source of permission or group membership.</summary>
internal sealed class FeishuPermissionDirectory
{
    private sealed class Person
    {
        internal int Count;
        internal string Name = "";
        internal bool Conflict;
    }

    private readonly Dictionary<string, Person> _people = new(StringComparer.Ordinal);
    private static readonly Regex OpenId = new(@"\Aou_[A-Za-z0-9_-]{1,120}\z", RegexOptions.CultureInvariant);
    private static readonly Regex ChatId = new(@"\Aoc_[A-Za-z0-9_-]{1,120}\z", RegexOptions.CultureInvariant);
    private static readonly Regex MessageId = new(@"\Aom_[A-Za-z0-9_-]{1,120}\z", RegexOptions.CultureInvariant);
    private static readonly Regex UnsafeName = new(
        @"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@/\\:=\uFFFD]|(?:ou|oc|on|om|cli|sk|ghp)[_-][\w-]+|[a-z0-9_-]{24,}|(?:\d[\s-]*){6}|(?:token|secret|bearer|密码|密钥|验证码)|\A(?:未知|匿名|用户|飞书用户|unknown|null|-)\z",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    internal static string Clean(string? value)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Length > 64) return "";
        var text = value.Normalize(System.Text.NormalizationForm.FormKC).Trim();
        return text.Length is > 0 and <= 48 && !UnsafeName.IsMatch(text) ? text : "";
    }

    internal string Name(string id, string? saved)
    {
        var label = Clean(saved);
        if (label.Length != 0 && label != id) return label;
        return _people.TryGetValue(id, out var person) && !person.Conflict ? person.Name : "";
    }

    internal PermissionSnapshot Present(PermissionSnapshot original)
    {
        var granted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new PermissionSnapshot { Protocol = original.Protocol, UpdatedAt = original.UpdatedAt };
        foreach (var subject in original.Subjects)
        {
            var copy = subject.CopyForDisplay();
            if (copy.ChannelType == "feishu")
            {
                granted.Add(copy.UserId);
                copy.DisplayName = Name(copy.UserId, copy.DisplayName);
            }
            result.Subjects.Add(copy);
        }
        result.Candidates = _people.Where(pair => !granted.Contains(pair.Key))
            .Select(pair => new PermissionCandidate {
                ChannelType = "feishu", UserId = pair.Key, DisplayName = Name(pair.Key, null),
                Source = "history", MessageCount = pair.Value.Count,
            })
            .OrderBy(item => item.DisplayName.Length == 0)
            .ThenBy(item => item.DisplayName, StringComparer.OrdinalIgnoreCase)
            .ThenBy(item => item.UserId, StringComparer.Ordinal)
            .Take(200).ToList();
        return result;
    }

    internal static FeishuPermissionDirectory Read(string dataDir)
    {
        var directory = new FeishuPermissionDirectory();
        var folder = Path.Combine(dataDir, "feishu-history");
        try
        {
            OwnerPanelStdio.NoLinks(folder);
            long budget = 64 * 1024 * 1024;
            foreach (var file in Directory.EnumerateFiles(folder, "oc_*.json").Take(256))
            {
                var chat = Path.GetFileNameWithoutExtension(file);
                if (!ChatId.IsMatch(chat)) continue;
                try
                {
                    OwnerPanelStdio.NoLinks(file);
                    using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
                    if (!SingleLinkFile.Check(stream.SafeFileHandle) || stream.Length > Math.Min(budget, 16 * 1024 * 1024)) continue;
                    var bytes = new byte[(int)stream.Length];
                    budget -= bytes.Length;
                    stream.ReadExactly(bytes);
                    var offset = bytes.AsSpan().StartsWith(new byte[] { 0xef, 0xbb, 0xbf }) ? 3 : 0;
                    using var doc = JsonDocument.Parse(bytes.AsMemory(offset), new JsonDocumentOptions { MaxDepth = 12 });
                    if (doc.RootElement.ValueKind != JsonValueKind.Array) continue;
                    foreach (var message in doc.RootElement.EnumerateArray()) directory.Observe(chat, message);
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException)
                { /* A missing or damaged index is never a reason to discard permissions. */ }
            }
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException) { }
        return directory;
    }

    // Ignore bodies, attachments, aliases and app senders. Support both index writers
    // without accepting duplicate or conflicting identity fields.
    private void Observe(string chat, JsonElement message)
    {
        if (message.ValueKind != JsonValueKind.Object) return;
        string? chatId = null, messageId = null, senderType = null, id = null, name = null;
        foreach (var field in message.EnumerateObject())
        {
            switch (field.Name)
            {
                case "chatId": case "ChatId": if (!Once(ref chatId, field.Value)) return; break;
                case "messageId": case "MessageId": if (!Once(ref messageId, field.Value)) return; break;
                case "senderType": case "SenderType": if (!Once(ref senderType, field.Value)) return; break;
                case "senderId": case "SenderId": if (!Once(ref id, field.Value)) return; break;
                case "senderName": case "SenderName": if (!Once(ref name, field.Value)) return; break;
            }
        }
        if (chatId != chat || senderType != "user" || id is null || !OpenId.IsMatch(id)
            || messageId is null || !MessageId.IsMatch(messageId)) return;
        if (!_people.TryGetValue(id, out var person)) _people.Add(id, person = new Person());
        person.Count++;
        var candidate = Clean(name);
        if (candidate.Length == 0) return;
        if (person.Name.Length == 0) person.Name = candidate;
        else if (person.Name != candidate) person.Conflict = true;
    }

    private static bool Once(ref string? target, JsonElement value)
    {
        if (target != null || value.ValueKind is not (JsonValueKind.String or JsonValueKind.Null)) return false;
        target = value.GetString() ?? "";
        return true;
    }

}

internal static class SingleLinkFile
{
    internal static bool Check(SafeFileHandle handle) =>
        GetFileInformationByHandleEx(handle, 1, out var info, Marshal.SizeOf<FileStandardInfo>()) && info.NumberOfLinks == 1;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileStandardInfo
    {
        public long AllocationSize, EndOfFile;
        public uint NumberOfLinks;
        public byte DeletePending, Directory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, out FileStandardInfo info, int size);
}
