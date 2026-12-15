using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    private const string WritebackHostProtocol = "cti-workspace-writeback-host/v2";
    private static readonly UTF8Encoding WritebackUtf8 = new(false, true);
    private static readonly JsonSerializerOptions WritebackHostJson = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow,
        Converters = { new JsonStringEnumConverter<WritebackEntryKind>(JsonNamingPolicy.CamelCase, allowIntegerValues: false) },
    };
    private sealed record WritebackHostRequest(string Protocol, string ClaimId, string InputPlanSha256, long ApplyBefore, string PlanJson);
    private sealed record WritebackPolicy(string File, string Sha256);
    private sealed record WritebackPlan(string ProjectRoot, Dictionary<string, WritebackFileIdentity> Directories, WritebackSourceSelection[] Entries,
        WritebackCandidateLease CandidateLease, WritebackPolicy Registry, WritebackPolicy Permissions);

    /// <summary>Private stdin owner protocol. A launch argument alone cannot authorize project mutation.</summary>
    public static Task<int> RunWorkspaceWritebackAsync(string currentDirectory, Stream input, Stream output)
        => RunWorkspaceWritebackAsync(currentDirectory, input, output, null, null);

    internal static async Task<int> RunWorkspaceWritebackAsync(string currentDirectory, Stream input, Stream output,
        Action<string, int>? checkpoint, string? requiredProjectRoot)
    {
        if (!OperatingSystem.IsWindows()) return 64;
        try
        {
            using var frame = new MemoryStream();
            var buffer = new byte[16 * 1024];
            while (true)
            {
                var length = await input.ReadAsync(buffer);
                if (length == 0) break;
                if (frame.Length + length > 512 * 1024) return 64;
                frame.Write(buffer, 0, length);
            }
            using var requestDoc = ParseWritebackJson(frame.ToArray());
            var request = requestDoc.RootElement.Deserialize<WritebackHostRequest>(WritebackHostJson);
            if (request is null || request.Protocol != WritebackHostProtocol || !WritebackHex(request.ClaimId, 32)
                || !WritebackHex(request.InputPlanSha256, 64) || request.PlanJson is null || request.ApplyBefore <= DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()) return 64;
            var planBytes = WritebackUtf8.GetBytes(request.PlanJson);
            if (planBytes.Length > 256 * 1024 || DigestWriteback(planBytes) != request.InputPlanSha256) return 64;
            using var planDoc = ParseWritebackJson(planBytes);
            var plan = planDoc.RootElement.Deserialize<WritebackPlan>(WritebackHostJson);
            if (plan is null || plan.Entries is null || plan.Entries.Length is < 1 or > 12 || plan.Directories is null
                || plan.CandidateLease?.Identity is null || plan.Registry is null || plan.Permissions is null) return 64;
            var lease = Local(currentDirectory);
            var review = Path.GetDirectoryName(lease);
            if (review is null || Path.GetFileName(lease) != "lease" || !WritebackHex(Path.GetFileName(review), 32)
                || Path.GetFileName(Path.GetDirectoryName(review)) != "isolation"
                || !lease.Equals(Local(plan.CandidateLease.Directory), StringComparison.OrdinalIgnoreCase)) return 64;
            var project = Local(plan.ProjectRoot);
            if (requiredProjectRoot is not null && !project.Equals(requiredProjectRoot, StringComparison.OrdinalIgnoreCase)) return 64;
            var registry = Local(plan.Registry.File);
            var permissions = Local(plan.Permissions.File);
            if (Inside(registry, project) || Inside(permissions, project) || Inside(lease, project) || Inside(project, lease)
                || registry.Equals(permissions, StringComparison.OrdinalIgnoreCase)) return 64;

            using var policyPins = new WorkspaceProjectionOwner(lease, [], new(), CancellationToken.None);
            policyPins.PinAncestor(lease);
            var approvalFile = Path.Combine(review, "approval", "workspace-approval.json");
            using var approval = ParseWritebackJson(ReadPinnedWritebackFile(policyPins, approvalFile, 32 * 1024));
            if (!MatchesWritebackClaim(approval.RootElement, request, plan, Path.GetFileName(review))) return 64;
            if (DigestWriteback(ReadPinnedWritebackFile(policyPins, registry, 4 * 1024 * 1024)) != plan.Registry.Sha256
                || DigestWriteback(ReadPinnedWritebackFile(policyPins, permissions, 1024 * 1024)) != plan.Permissions.Sha256) return 64;

            using var guard = WritebackSourceGuard.PrepareTransaction(project, plan.Directories, plan.Entries, plan.CandidateLease);
            var result = guard.ApplyTransaction(request.ClaimId, request.InputPlanSha256, request.ApplyBefore, planBytes, checkpoint);
            await JsonSerializer.SerializeAsync(output, new { protocol = WritebackHostProtocol, inputPlanSha256 = request.InputPlanSha256, result }, WritebackHostJson);
            await output.FlushAsync();
            return 0;
        }
        catch (Exception error) when (error is WindowsIsolationException or IOException or UnauthorizedAccessException or JsonException
            or ArgumentException or InvalidOperationException or KeyNotFoundException or FormatException or OverflowException)
        { return 64; } // Never put policy bytes, paths, or exception text on stdout/stderr.
    }

    private static bool MatchesWritebackClaim(JsonElement state, WritebackHostRequest request, WritebackPlan plan, string requestId)
    {
        var claim = state.GetProperty("claim");
        var selection = state.GetProperty("selection");
        return state.GetProperty("schema").GetString() == "cti-workspace-change-approval/v1"
            && state.GetProperty("status").GetString() == "apply_claimed"
            && selection.GetProperty("requestId").GetString() == requestId
            && selection.GetProperty("selected").GetArrayLength() == plan.Entries.Length
            && state.GetProperty("applyBefore").GetInt64() == request.ApplyBefore
            && claim.GetProperty("journalVersion").GetInt32() == 2
            && claim.GetProperty("claimId").GetString() == request.ClaimId
            && claim.GetProperty("inputPlanSha256").GetString() == request.InputPlanSha256
            && claim.GetProperty("leaseDevice").GetString() == plan.CandidateLease.Identity.Device
            && claim.GetProperty("leaseInode").GetString() == plan.CandidateLease.Identity.Inode;
    }

    private static byte[] ReadPinnedWritebackFile(WorkspaceProjectionOwner owner, string file, int maximum)
    {
        owner.PinAncestor(Path.GetDirectoryName(file)!);
        var handle = Open(file, false, false);
        owner.pins.Add(handle);
        return ReadWritebackHandle(handle, file, maximum);
    }

    private static byte[] ReadWritebackHandle(Microsoft.Win32.SafeHandles.SafeFileHandle handle, string file, int maximum)
    {
        var before = Validate(handle, file, false);
        var size = ((long)before.SizeHigh << 32) | before.SizeLow;
        if (size <= 0 || size > maximum) throw new WindowsIsolationException("writeback_policy_unavailable");
        var bytes = new byte[(int)size];
        for (var offset = 0; offset < bytes.Length;)
        {
            var count = RandomAccess.Read(handle, bytes.AsSpan(offset), offset);
            if (count == 0) throw new WindowsIsolationException("writeback_policy_unavailable");
            offset += count;
        }
        var after = Validate(handle, file, false);
        if (Identity(before) != Identity(after) || before.SizeHigh != after.SizeHigh || before.SizeLow != after.SizeLow || before.WriteTime != after.WriteTime)
            throw new WindowsIsolationException("writeback_policy_unavailable");
        return bytes;
    }

    private static JsonDocument ParseWritebackJson(byte[] bytes)
    {
        var document = JsonDocument.Parse(WritebackUtf8.GetString(bytes), new JsonDocumentOptions { MaxDepth = 20 });
        try { CheckUnique(document.RootElement); return document; }
        catch { document.Dispose(); throw; }
    }

    private static void CheckUnique(JsonElement element)
    {
        if (element.ValueKind == JsonValueKind.Object)
        {
            var names = new HashSet<string>(StringComparer.Ordinal);
            foreach (var property in element.EnumerateObject())
            {
                if (!names.Add(property.Name)) throw new JsonException();
                CheckUnique(property.Value);
            }
        }
        else if (element.ValueKind == JsonValueKind.Array) foreach (var item in element.EnumerateArray()) CheckUnique(item);
    }
    private static bool WritebackHex(string? value, int length) => value?.Length == length && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    private static string DigestWriteback(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
}
