using System.Text.Json;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    private const string WritebackRecoveryHostProtocol = "cti-workspace-writeback-recovery-host/v1";
    private const string WritebackReconciliationHostProtocol = "cti-workspace-writeback-reconciliation-host/v1";
    private const string WritebackReversalHostProtocol = "cti-workspace-writeback-reversal-host/v1";
    private const string WritebackTriageHostProtocol = "cti-workspace-writeback-triage-host/v1";
    private const string WritebackManualClosureHostProtocol = "cti-workspace-writeback-manual-closure-host/v1";
    private const string WritebackArchiveHostProtocol = "cti-workspace-writeback-archive-host/v1";
    internal enum WritebackRecoveryOperation { Recover, Reconcile, Reverse, Triage, ManualClosure, ArchiveRetention }
    private sealed record WritebackRecoveryHostRequest(string Protocol, string ClaimId, string InputPlanSha256, string ApprovalSha256,
        string? OwnerMessageId, string? ClosureKind, string? ClosureSha256);
    private sealed record WritebackRecoveryPolicy(string RegistrySha256, string PermissionsSha256);

    /// <summary>Private owner protocol; the recovery plan comes exclusively from the original claim's journal.</summary>
    public static Task<int> RunWorkspaceWritebackRecoveryAsync(string currentDirectory, Stream input, Stream output)
        => RunWorkspaceWritebackRecoveryAsync(currentDirectory, input, output, null, null);

    public static Task<int> RunWorkspaceWritebackReconciliationAsync(string currentDirectory, Stream input, Stream output)
        => RunWorkspaceWritebackRecoveryAsync(currentDirectory, input, output, null, null, WritebackRecoveryOperation.Reconcile);

    public static Task<int> RunWorkspaceWritebackReversalAsync(string currentDirectory, Stream input, Stream output)
        => RunWorkspaceWritebackRecoveryAsync(currentDirectory, input, output, null, null, WritebackRecoveryOperation.Reverse);

    public static Task<int> RunWorkspaceWritebackTriageAsync(string currentDirectory, Stream input, Stream output)
        => RunWorkspaceWritebackRecoveryAsync(currentDirectory, input, output, null, null, WritebackRecoveryOperation.Triage);

    public static Task<int> RunWorkspaceWritebackManualClosureAsync(string currentDirectory, Stream input, Stream output)
        => RunWorkspaceWritebackRecoveryAsync(currentDirectory, input, output, null, null, WritebackRecoveryOperation.ManualClosure);

    public static Task<int> RunWorkspaceWritebackArchiveAsync(string currentDirectory, Stream input, Stream output)
        => RunWorkspaceWritebackRecoveryAsync(currentDirectory, input, output, null, null, WritebackRecoveryOperation.ArchiveRetention);

    internal static async Task<int> RunWorkspaceWritebackRecoveryAsync(string currentDirectory, Stream input, Stream output,
        Action<string>? checkpoint, string? expectedProjectRoot, WritebackRecoveryOperation operation = WritebackRecoveryOperation.Recover)
    {
        if (!OperatingSystem.IsWindows()) return 64;
        try
        {
            using var frame = new MemoryStream();
            var buffer = new byte[1024];
            for (int length; (length = await input.ReadAsync(buffer)) > 0;)
            {
                if (frame.Length + length > 4096) return 64;
                frame.Write(buffer, 0, length);
            }
            using var requestDoc = ParseWritebackJson(frame.ToArray());
            var request = requestDoc.RootElement.Deserialize<WritebackRecoveryHostRequest>(WritebackHostJson);
            var protocol = operation switch
            {
                WritebackRecoveryOperation.Reconcile => WritebackReconciliationHostProtocol,
                WritebackRecoveryOperation.Reverse => WritebackReversalHostProtocol,
                WritebackRecoveryOperation.Triage => WritebackTriageHostProtocol,
                WritebackRecoveryOperation.ManualClosure => WritebackManualClosureHostProtocol,
                WritebackRecoveryOperation.ArchiveRetention => WritebackArchiveHostProtocol,
                WritebackRecoveryOperation.Recover => WritebackRecoveryHostProtocol,
                _ => throw new ArgumentOutOfRangeException(nameof(operation)),
            };
            var mutatesProject = operation is WritebackRecoveryOperation.Recover or WritebackRecoveryOperation.Reverse;
            var archive = operation == WritebackRecoveryOperation.ArchiveRetention;
            var needsOwnerMessage = archive || operation == WritebackRecoveryOperation.ManualClosure;
            if (request is null || requestDoc.RootElement.EnumerateObject().Count() != (archive ? 7 : needsOwnerMessage ? 5 : 4)
                || needsOwnerMessage != requestDoc.RootElement.TryGetProperty("ownerMessageId", out _)
                || (archive && (!WritebackHex(request.ClosureSha256, 64) || request.ClosureKind is not ("rolled_back" or "reverted" or "manual_restored")))
                || request.Protocol != protocol || !WritebackHex(request.ClaimId, 32)
                || !WritebackHex(request.InputPlanSha256, 64) || !WritebackHex(request.ApprovalSha256, 64)) return 64;

            var lease = Local(currentDirectory);
            var review = Path.GetDirectoryName(lease);
            if (review is null || Path.GetFileName(lease) != "lease" || !WritebackHex(Path.GetFileName(review), 32)
                || Path.GetFileName(Path.GetDirectoryName(review)) != "isolation") return 64;
            using var policyPins = new WorkspaceProjectionOwner(lease, [], new(), CancellationToken.None);
            policyPins.PinAncestor(lease);
            var approvalBytes = ReadPinnedWritebackFile(policyPins, Path.Combine(review, "approval", "workspace-approval.json"), 32 * 1024);
            if (DigestWriteback(approvalBytes) != request.ApprovalSha256) return 64;
            using var approval = ParseWritebackJson(approvalBytes);
            var state = approval.RootElement;
            var claim = state.GetProperty("claim");
            var selection = state.GetProperty("selection");
            var recovery = state.GetProperty("recovery");
            var hasCommit = recovery.TryGetProperty("committedSha256", out var commitProperty);
            var committedSha256 = hasCommit ? commitProperty.GetString() : null;
            if ((hasCommit && !WritebackHex(committedSha256, 64)) || (mutatesProject && hasCommit != (operation == WritebackRecoveryOperation.Reverse))) return 64;
            var issuedAt = recovery.GetProperty("issuedAt").GetInt64();
            var expiresAt = recovery.GetProperty("expiresAt").GetInt64();
            var confirmedAt = recovery.GetProperty("confirmedAt").GetInt64();
            var issuedBy = recovery.GetProperty("issuedByMessageId").GetString();
            var confirmedBy = recovery.GetProperty("confirmedByMessageId").GetString();
            var nonceHash = recovery.GetProperty("nonceSha256").GetString();
            var previousMessages = new[] { state.GetProperty("issuedByMessageId").GetString(), state.GetProperty("approvedByMessageId").GetString(),
                claim.GetProperty("claimedByMessageId").GetString() };
            if (state.GetProperty("schema").GetString() != "cti-workspace-change-approval/v1" || state.GetProperty("status").GetString() != "apply_claimed"
                || selection.GetProperty("requestId").GetString() != Path.GetFileName(review) || claim.GetProperty("journalVersion").GetInt32() != 2
                || claim.GetProperty("claimId").GetString() != request.ClaimId || claim.GetProperty("inputPlanSha256").GetString() != request.InputPlanSha256
                || recovery.GetProperty("status").GetString() != "claimed" || !WritebackHex(nonceHash, 64) || nonceHash == state.GetProperty("nonceSha256").GetString()
                || issuedAt < claim.GetProperty("claimedAt").GetInt64() || expiresAt != checked(issuedAt + 300_000)
                || confirmedAt < issuedAt || confirmedAt >= expiresAt || DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() < confirmedAt
                || (mutatesProject && !BeforeDeadline())
                || !IsRecoveryMessageId(issuedBy) || !IsRecoveryMessageId(confirmedBy) || issuedBy == confirmedBy
                || previousMessages.Any(value => value == issuedBy || value == confirmedBy)
                || (needsOwnerMessage && !IsNewOwnerMessage(request.OwnerMessageId))) return 64;

            var identity = new WritebackFileIdentity(claim.GetProperty("leaseDevice").GetString()!, claim.GetProperty("leaseInode").GetString()!);
            var policy = recovery.GetProperty("policy").Deserialize<WritebackRecoveryPolicy>(WritebackHostJson);
            if (policy is null || !WritebackHex(policy.RegistrySha256, 64) || !WritebackHex(policy.PermissionsSha256, 64)) return 64;
            var planPath = Path.Combine(lease, "writeback-" + request.ClaimId, "intent-plan.json");
            var planBytes = ReadPinnedWritebackFile(policyPins, planPath, 256 * 1024);
            if (DigestWriteback(planBytes) != request.InputPlanSha256) return 64;
            using var original = ParseWritebackJson(planBytes);
            var plan = original.RootElement.Deserialize<WritebackPlan>(WritebackHostJson);
            if (plan?.Registry is null || plan.Permissions is null || plan.Entries is null || plan.Entries.Length is < 1 or > 12
                || plan.Entries.Length != selection.GetProperty("selected").GetArrayLength()
                || plan.CandidateLease?.Identity != identity || !Local(plan.CandidateLease.Directory).Equals(lease, StringComparison.OrdinalIgnoreCase)) return 64;
            var project = Local(plan.ProjectRoot);
            if (expectedProjectRoot is not null && !project.Equals(Local(expectedProjectRoot), StringComparison.OrdinalIgnoreCase)) return 64;
            var registry = Local(plan.Registry.File);
            var permissions = Local(plan.Permissions.File);
            if (Inside(registry, project) || Inside(permissions, project) || Inside(registry, lease) || Inside(permissions, lease)
                || Inside(project, lease) || Inside(lease, project) || registry.Equals(permissions, StringComparison.OrdinalIgnoreCase)) return 64;
            if (DigestWriteback(ReadPinnedWritebackFile(policyPins, registry, 4 * 1024 * 1024)) != policy.RegistrySha256
                || DigestWriteback(ReadPinnedWritebackFile(policyPins, permissions, 1024 * 1024)) != policy.PermissionsSha256
                || (mutatesProject && !BeforeDeadline())) return 64;
            object result = operation switch
            {
                WritebackRecoveryOperation.Triage => WritebackSourceGuard.InspectInterruptedRecovery(lease, identity, request.ClaimId,
                    request.InputPlanSha256, committedSha256),
                WritebackRecoveryOperation.ManualClosure => WritebackSourceGuard.CloseManuallyRestoredRecovery(lease, identity, request.ClaimId,
                    request.InputPlanSha256, request.ApprovalSha256, committedSha256, request.OwnerMessageId!, confirmedAt, IsNewOwnerMessage, checkpoint),
                WritebackRecoveryOperation.ArchiveRetention => WritebackSourceGuard.ArchiveClosedRetention(lease, identity, request.ClaimId,
                    request.InputPlanSha256, request.ApprovalSha256, committedSha256, request.ClosureKind!, request.ClosureSha256!,
                    request.OwnerMessageId!, IsNewOwnerMessage, checkpoint),
                WritebackRecoveryOperation.Reconcile => WritebackSourceGuard.PublishPendingRecoveryTerminal(lease, identity, request.ClaimId,
                    request.InputPlanSha256, request.ApprovalSha256, committedSha256),
                _ => WritebackSourceGuard.RestoreInterruptedTransaction(lease, identity, request.ClaimId, request.InputPlanSha256,
                    request.ApprovalSha256, BeforeDeadline, checkpoint, committedSha256),
            };
            await JsonSerializer.SerializeAsync(output, new { protocol, inputPlanSha256 = request.InputPlanSha256, result }, WritebackHostJson);
            await output.FlushAsync();
            return 0;

            bool BeforeDeadline()
            {
                var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                return now >= confirmedAt && now < expiresAt;
            }
            bool IsNewOwnerMessage(string? value) => IsRecoveryMessageId(value) && value != issuedBy && value != confirmedBy && !previousMessages.Contains(value);
        }
        catch (Exception error) when (error is WindowsIsolationException or IOException or UnauthorizedAccessException or JsonException
            or ArgumentException or InvalidOperationException or KeyNotFoundException or FormatException or OverflowException)
        { return 64; }
    }

    private static bool IsRecoveryMessageId(string? value) => value is { Length: >= 4 and <= 123 } && value.StartsWith("om_", StringComparison.Ordinal)
        && value[3..].All(character => char.IsAsciiLetterOrDigit(character) || character is '-' or '_');
}
