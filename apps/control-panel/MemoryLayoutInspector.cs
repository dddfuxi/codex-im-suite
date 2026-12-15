using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

internal sealed record MemorySourceLayoutClassification(string SourceGroup, bool Legacy, string LayoutVersion);

internal static class MemorySourceLayoutClassifier
{
    private const string MemoryV2Schema = "codex-im-suite/memory/v2";
    private const string MemoryV3Schema = "codex-im-suite/memory/v3";

    public static MemorySourceLayoutClassification Classify(
        string root,
        string sourcePath,
        IReadOnlyDictionary<string, string> metadata)
    {
        if (string.IsNullOrWhiteSpace(root)
            || string.IsNullOrWhiteSpace(sourcePath)
            || !sourcePath.EndsWith(".md", StringComparison.OrdinalIgnoreCase)
            || !metadata.TryGetValue("schema", out var schema)
            || !metadata.TryGetValue("memoryScope", out var scope))
        {
            return new("", false, "");
        }

        var isV3 = string.Equals(schema, MemoryV3Schema, StringComparison.Ordinal);
        var isV2 = string.Equals(schema, MemoryV2Schema, StringComparison.Ordinal);
        if (!isV3 && !isV2) return new("", false, "");

        var segments = RelativeSegments(root, sourcePath);
        var offset = isV3 ? 1 : 3;
        if (isV3 && (segments.Length < 3 || !segments[0].Equals("memory", StringComparison.OrdinalIgnoreCase)))
        {
            return new("", false, "");
        }
        if (isV2 && (segments.Length < 5
            || !segments[0].Equals("data", StringComparison.OrdinalIgnoreCase)
            || !segments[1].Equals("memory", StringComparison.OrdinalIgnoreCase)
            || !segments[2].Equals("v2", StringComparison.OrdinalIgnoreCase)))
        {
            return new("", false, "");
        }

        var legacy = isV2;
        var version = isV3 ? "v3" : "v2";
        if (scope.Equals("long_term", StringComparison.OrdinalIgnoreCase))
        {
            return segments.Length > offset && segments[offset].Equals("long-term", StringComparison.OrdinalIgnoreCase)
                ? new("memory_long_term", legacy, version)
                : new("", legacy, version);
        }

        if (!metadata.TryGetValue("channelType", out var channelType) || string.IsNullOrWhiteSpace(channelType))
        {
            return new("", legacy, version);
        }
        var channelSegment = PartitionSegment(channelType);
        if (scope.Equals("user", StringComparison.OrdinalIgnoreCase)
            && metadata.TryGetValue("userId", out var userId)
            && !string.IsNullOrWhiteSpace(userId)
            && segments.Length >= offset + 4
            && segments[offset].Equals("users", StringComparison.OrdinalIgnoreCase)
            && segments[offset + 1].Equals(channelSegment, StringComparison.OrdinalIgnoreCase)
            && segments[offset + 2].Equals(PartitionSegment(userId), StringComparison.OrdinalIgnoreCase))
        {
            return new("memory_user", legacy, version);
        }
        if (scope.Equals("group", StringComparison.OrdinalIgnoreCase)
            && metadata.TryGetValue("chatId", out var chatId)
            && !string.IsNullOrWhiteSpace(chatId)
            && segments.Length >= offset + 4
            && segments[offset].Equals("groups", StringComparison.OrdinalIgnoreCase)
            && segments[offset + 1].Equals(channelSegment, StringComparison.OrdinalIgnoreCase)
            && segments[offset + 2].Equals(PartitionSegment(chatId), StringComparison.OrdinalIgnoreCase))
        {
            return new("memory_group", legacy, version);
        }
        return new("", legacy, version);
    }

    private static string[] RelativeSegments(string root, string sourcePath)
    {
        var fullRoot = Path.GetFullPath(root);
        var fullSource = Path.GetFullPath(sourcePath);
        var relative = Path.GetRelativePath(fullRoot, fullSource);
        if (relative == ".." || relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal)) return [];
        return relative.Replace('\\', '/').Split('/', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
    }

    private static string PartitionSegment(string value)
    {
        var normalized = value.Normalize(NormalizationForm.FormKC).Trim();
        var safe = Regex.Replace(normalized, @"[\\/:*?""<>|]+", "_");
        safe = Regex.Replace(safe, @"[\u0000-\u001F]", "");
        if (safe.Length > 96) safe = safe[..96];
        return !string.IsNullOrWhiteSpace(safe)
            ? safe
            : Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(normalized))).ToLowerInvariant()[..20];
    }
}

internal sealed record RootMarkdownDocument(string Name, string Path);
internal sealed record SelfMaintenanceLayoutSnapshot(
    int? DailyReflectionCount,
    int? WorkProfileCount,
    int? CorrectionDocumentCount,
    int? VersionBackupCount,
    int? ClassifierCalls,
    int? ClassifierSkips,
    int? ClassifierApplied,
    int? ClassifierRejected,
    int? ClassifierErrors,
    int? AverageDurationMs,
    int? LockConflicts,
    int? HashConflicts,
    int? TrialRuleCount,
    int? ConfirmedRuleCount,
    int? RegressedRuleCount,
    string? LastUpdatedAt,
    string? MetricsUpdatedAt,
    string StatusPath);

internal sealed record MemoryLayoutSnapshot(
    string LayoutVersion,
    string MigrationState,
    int V3SourceCount,
    int LegacySourceCount,
    IReadOnlyList<AgentHomeEntry> AgentHome,
    IReadOnlyList<RootMarkdownDocument> UnclassifiedRootDocuments,
    SelfMaintenanceLayoutSnapshot SelfMaintenance);

internal static class MemoryLayoutInspector
{
    public static MemoryLayoutSnapshot Inspect(string memoryRoot)
    {
        var root = Path.GetFullPath(memoryRoot);
        var v3SourceCount = CountMarkdown(Path.Combine(root, "memory"));
        var legacySourceCount = CountMarkdown(Path.Combine(root, "data", "memory", "v2"));
        var migrationState = v3SourceCount > 0 && legacySourceCount > 0
            ? "mixed"
            : v3SourceCount > 0
                ? "v3_only"
                : legacySourceCount > 0
                    ? "legacy_only"
                    : "empty";
        var agentHome = AgentHomeDocuments.Inspect(root);
        var unclassifiedRootDocuments = FindUnclassifiedDocuments(root);
        var selfMaintenance = InspectSelfMaintenance(root);
        return new MemoryLayoutSnapshot(
            v3SourceCount > 0 ? "v3" : legacySourceCount > 0 ? "v2" : "none",
            migrationState,
            v3SourceCount,
            legacySourceCount,
            agentHome,
            unclassifiedRootDocuments,
            selfMaintenance);
    }

    private static SelfMaintenanceLayoutSnapshot InspectSelfMaintenance(string root)
    {
        var statusPath = Path.Combine(root, ".cti-self-history", "status.json");
        var metricsPath = Path.Combine(root, ".cti-self-history", "metrics.json");
        var status = ReadObservation(statusPath, "cti-self-maintenance-status/v1");
        var metrics = ReadObservation(metricsPath, "cti-self-maintenance-metrics/v1");
        var rules = CountRuleStatuses(Path.Combine(root, ".cti-self-history", "rules"));
        return new SelfMaintenanceLayoutSnapshot(
            CountObservedFiles(Path.Combine(root, "daily-reflection"), "*.md"),
            CountObservedFiles(Path.Combine(root, "work"), "工作档案.md"),
            CountObservedFiles(Path.Combine(root, "corrections"), "*.md"),
            CountObservedFiles(Path.Combine(root, ".cti-self-history", "versions"), "*.md"),
            ReadInt(metrics, "totalCalls"), ReadInt(metrics, "skipped"),
            ReadInt(metrics, "applied"), ReadInt(metrics, "rejected"), ReadInt(metrics, "errors"),
            ReadInt(metrics, "averageDurationMs"), ReadInt(metrics, "lockConflicts"), ReadInt(metrics, "hashConflicts"),
            rules?.Trial, rules?.Confirmed, rules?.Regressed,
            UpdatedAt(status), UpdatedAt(metrics), statusPath);
    }

    private static JsonElement ReadObservation(string path, string protocol)
    {
        try
        {
            var bytes = BotFleet.Bytes(path, 256 * 1024);
            if (bytes == null) return default;
            var offset = bytes.AsSpan().StartsWith(new byte[] { 0xef, 0xbb, 0xbf }) ? 3 : 0;
            using var doc = JsonDocument.Parse(bytes.AsMemory(offset), new JsonDocumentOptions { MaxDepth = 16 });
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("protocol", out var version) || version.GetString() != protocol
                || root.EnumerateObject().GroupBy(p => p.Name).Any(g => g.Count() != 1)) return default;
            return root.Clone();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException)
        { return default; }
    }

    private static string? UpdatedAt(JsonElement root) =>
        root.ValueKind == JsonValueKind.Object && root.TryGetProperty("updatedAt", out var at)
        && at.ValueKind == JsonValueKind.String && at.TryGetDateTimeOffset(out _) ? at.GetString() : null;

    private static int? ReadInt(JsonElement root, string name) =>
        root.ValueKind == JsonValueKind.Object && root.TryGetProperty(name, out var value)
        && value.ValueKind == JsonValueKind.Number && value.TryGetInt32(out var number) && number >= 0 ? number : null;

    private static readonly EnumerationOptions ObservedTree = new()
    {
        RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = false,
    };

    private static (int Trial, int Confirmed, int Regressed)? CountRuleStatuses(string root)
    {
        try
        {
            OwnerPanelStdio.NoLinks(root);
            var trial = 0;
            var confirmed = 0;
            var regressed = 0;
            foreach (var filePath in Directory.EnumerateFiles(root, "*.json", ObservedTree))
            {
                var rule = ReadObservation(filePath, "cti-self-maintenance-rule-state/v1");
                if (rule.ValueKind != JsonValueKind.Object || !rule.TryGetProperty("status", out var value)
                    || value.ValueKind != JsonValueKind.String) return null;
                switch (value.GetString())
                {
                    case "trial": trial++; break;
                    case "confirmed": confirmed++; break;
                    case "regressed": regressed++; break;
                    default: return null;
                }
            }
            return (trial, confirmed, regressed);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException)
        { return null; }
    }

    private static IReadOnlyList<RootMarkdownDocument> FindUnclassifiedDocuments(string root)
    {
        if (!Directory.Exists(root)) return [];
        var agentHomeNames = AgentHomeDocuments.Names.Values.ToHashSet(StringComparer.OrdinalIgnoreCase);
        try
        {
            var rootDocuments = Directory.EnumerateFiles(root, "*.md", SearchOption.TopDirectoryOnly)
                .Where(filePath => !agentHomeNames.Contains(Path.GetFileName(filePath)));
            var docsRoot = Path.Combine(root, "docs");
            var docsDocuments = Directory.Exists(docsRoot)
                ? Directory.EnumerateFiles(docsRoot, "*.md", SearchOption.AllDirectories)
                : [];
            return rootDocuments
                .Concat(docsDocuments)
                .Select(filePath => new RootMarkdownDocument(
                    Path.GetRelativePath(root, filePath).Replace('\\', '/'),
                    filePath))
                .OrderBy(item => item.Name, StringComparer.OrdinalIgnoreCase)
                .ToArray();
        }
        catch
        {
            return [];
        }
    }

    private static int? CountObservedFiles(string root, string fileName)
    {
        try
        {
            OwnerPanelStdio.NoLinks(root);
            return Directory.EnumerateFiles(root, fileName, ObservedTree).Count();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException)
        { return null; }
    }

    private static int CountMarkdown(string root)
    {
        if (!Directory.Exists(root)) return 0;
        try
        {
            return Directory.EnumerateFiles(root, "*.md", SearchOption.AllDirectories).Count();
        }
        catch
        {
            return 0;
        }
    }
}
