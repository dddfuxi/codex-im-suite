using System.Text.Json;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    public sealed partial class WritebackSourceGuard
    {
        private const string ManualRestorationName = "manual-restored.json";
        private const string ManualRestorationSchema = "cti-workspace-writeback-manual-restoration/v1";
        internal sealed record ManualRestoration(string Schema, string ClaimId, string InputPlanSha256, string ApprovalSha256,
            string? CommittedSha256, string OwnerMessageId, int Verified, long VerifiedAt);

        // Records a verified before-image after manual handling. No source
        // writes, rollback execution or repair of any previous journal.
        internal static ManualRestoration CloseManuallyRestoredRecovery(string leaseDirectory, WritebackFileIdentity leaseIdentity,
            string claimId, string inputPlanSha256, string approvalSha256, string? committedSha256, string ownerMessageId, long confirmedAt,
            Func<string?, bool> isNewOwnerMessage, Action<string>? checkpoint = null)
        {
            if (!IsRequestId(claimId) || !IsSha256(inputPlanSha256) || !IsSha256(approvalSha256) || !isNewOwnerMessage(ownerMessageId))
                Invalid();
            var lease = Local(leaseDirectory);
            var review = Path.GetDirectoryName(lease)!;
            if (Path.GetFileName(lease) != "lease" || !IsRequestId(Path.GetFileName(review))
                || Path.GetFileName(Path.GetDirectoryName(review)) != "isolation") Invalid();
            var stage = Path.Combine(lease, "writeback-" + claimId);
            using var evidence = new WorkspaceProjectionOwner(lease, [], new(), CancellationToken.None);
            evidence.PinAncestor(lease);
            Match(Validate(evidence.directories[lease], lease, true, exactLeaf: true), leaseIdentity);
            using var staging = OpenForWriteback(stage, 0xA0u, 3u)!;
            var stageInfo = Validate(staging, stage, true, exactLeaf: true);
            var lockPath = Path.Combine(stage, "owner.lock");
            using var owner = OpenForWriteback(lockPath, 0x80000080u, 0u)!;
            Validate(owner, lockPath, false, exactLeaf: true);
            var (plan, entries, header) = ReadUnfinishedRecoveryEvidence(evidence, stage, lease, leaseIdentity, claimId, inputPlanSha256, committedSha256);
            long beforeBudget = 0, candidateBudget = 0;
            foreach (var entry in entries) ValidateRecoveryBudgets(entry, ref beforeBudget, ref candidateBudget);

            using var guard = new WritebackSourceGuard(plan.ProjectRoot, CancellationToken.None) { journalVerificationOnly = true };
            guard.Verify(plan.Directories, entries);
            guard.PinWritebackRetention(evidence, new(staging, stage, stageInfo), guard.source[""], header, entries, claimId, inputPlanSha256);

            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (now < confirmedAt) RecoveryConflict();
            var receipt = new ManualRestoration(ManualRestorationSchema, claimId, inputPlanSha256, approvalSha256,
                committedSha256, ownerMessageId, entries.Length, now);
            var pendingPath = Path.Combine(stage, ManualRestorationName + ".pending");
            using var pending = OpenForWriteback(pendingPath, 0x80010080u, 1u, allowMissing: true);
            if (pending is null)
            {
                SaveMarker(staging, ManualRestorationName, receipt, () => checkpoint?.Invoke("before_manual_terminal"));
                return receipt;
            }

            // A second explicit close may publish the exact parked observation
            // only after re-verifying the entire source just as above.
            Validate(pending, pendingPath, false, exactLeaf: true);
            RejectNamedStreams(pending, false);
            var bytes = ReadWritebackHandle(pending, pendingPath, 16 * 1024);
            using var document = ParseWritebackJson(bytes);
            var parked = document.RootElement.Deserialize<ManualRestoration>(WritebackJson);
            if (parked is null || !isNewOwnerMessage(parked.OwnerMessageId) || parked.OwnerMessageId == ownerMessageId
                || parked.VerifiedAt < confirmedAt || parked.VerifiedAt > now
                || parked != (receipt with { VerifiedAt = parked.VerifiedAt, OwnerMessageId = parked.OwnerMessageId })
                || !bytes.AsSpan().SequenceEqual(JsonSerializer.SerializeToUtf8Bytes(parked, WritebackJson))) RecoveryConflict();
            WritebackNativeFiles.Move(pending, staging, ManualRestorationName);
            return parked!;
        }
    }
}
