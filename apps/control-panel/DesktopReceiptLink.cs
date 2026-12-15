using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace ClaudeToImControlPanel;

// A local navigation hint, never permission to start a turn. Match the original message, not an SDK id or an approximate time.
internal static class DesktopReceiptLink
{
    private static string Digest(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));

    private static JsonObject Read(string path, int max)
    {
        var info = new FileInfo(path);
        if (!info.Exists || info.LinkTarget != null || info.Length > max || info.Directory?.LinkTarget != null)
            throw new InvalidDataException();
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        if (stream.Length > max) throw new InvalidDataException();
        return JsonNode.Parse(stream)!.AsObject();
    }

    internal static string? Resolve(string home, JsonObject? run)
    {
        try
        {
            if (run?["channelType"]?.GetValue<string>() != "feishu" ||
                run["recovery"]?["input"] is not JsonObject input ||
                input["messageId"]?.GetValue<string>() is not { Length: > 0 } message ||
                input["userId"]?.GetValue<string>() is not { Length: > 0 } sender ||
                run["chatId"]?.GetValue<string>() is not { Length: > 0 } chat ||
                input["chatId"]?.GetValue<string>() != chat || new DirectoryInfo(home).LinkTarget != null) return null;
            var config = Read(Path.Combine(home, "feishu-desktop-dispatch.json"), 16384);
            if (config["schema"]?.GetValue<string>() != "feishu-desktop-dispatch/v1" ||
                config["enabled"]?.GetValue<bool>() != true || config["ownerSha256"]?.GetValue<string>() != Digest(sender) ||
                config["chatSha256"]?.GetValue<string>() != Digest(chat)) return null;
            var state = Read(Path.Combine(home, "feishu-desktop-dispatch", "state.json"), 1048576);
            if (state["schema"]?.GetValue<string>() != "feishu-desktop-receipts/v1") return null;
            var key = Digest(message);
            var receipt = state["receipts"]!.AsArray().SingleOrDefault(r => r?["messageSha256"]?.GetValue<string>() == key);
            var thread = receipt?["threadId"]?.GetValue<string>();
            if (thread is null || !Guid.TryParseExact(thread,"D",out _) ||
                receipt!["receivedAt"]!.GetValue<long>() < config["enabledAt"]!.GetValue<long>()) return null;
            return receipt["status"]?.GetValue<string>() switch
            {
                "linked" when config["threadId"]?.GetValue<string>() == thread => thread,
                "projected" when state["bindings"]!.AsArray().Count(b => b?["threadId"]?.GetValue<string>() == thread &&
                    b["bindingSha256"]?.GetValue<string>() is { Length: 64 } hash &&
                    hash == receipt["bindingSha256"]?.GetValue<string>()) == 1 => thread,
                _ => null
            };
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException
            or ArgumentException or FormatException or NullReferenceException) { return null; }
    }
}
