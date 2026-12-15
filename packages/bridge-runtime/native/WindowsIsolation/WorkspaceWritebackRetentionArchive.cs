using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    public sealed partial class WritebackSourceGuard
    {
        private const string ArchiveReceiptName = "retention-archived.json";
        private const string ArchiveSchema = "cti-workspace-writeback-retention-archive/v1";
        internal sealed record RetentionArchive(string Schema, string ClaimId, string InputPlanSha256, string ApprovalSha256,
            string ClosureKind, string ClosureSha256, string OwnerMessageId, string DirectoryIdentity, int[] EntryIndices);

        internal static RetentionArchive ArchiveClosedRetention(string leaseDirectory, WritebackFileIdentity leaseIdentity,
            string claimId, string inputPlanSha256, string approvalSha256, string? committedSha256, string closureKind,
            string closureSha256, string ownerMessageId, Func<string?, bool> isNewOwnerMessage, Action<string>? checkpoint)
        {
            var lease = Local(leaseDirectory);
            var stage = Path.Combine(lease, "writeback-" + claimId);
            using var evidence = new WorkspaceProjectionOwner(lease, [], new(), CancellationToken.None);
            evidence.PinAncestor(lease);
            Match(Validate(evidence.directories[lease], lease, true, exactLeaf: true), leaseIdentity);
            using var staging = OpenForWriteback(stage, 0xA0u, 3u)!;
            var stageInfo = Validate(staging, stage, true, exactLeaf: true);
            var lockPath = Path.Combine(stage, "owner.lock");
            using var owner = OpenForWriteback(lockPath, 0x80000080u, 0u)!;
            Validate(owner, lockPath, false, exactLeaf: true);

            var plan = ReadRecoveryPlan(evidence, stage, lease, leaseIdentity, inputPlanSha256);
            var entries = OrderWritebackEntries(plan.Entries);
            var reversal = committedSha256 is not null;
            if (reversal) VerifyOriginalCommit(evidence, stage, claimId, inputPlanSha256, entries.Length, committedSha256!);
            else RefuseExistingTerminal(stage, "committed.json");
            var recovery = VerifyArchiveClosure(evidence, stage, claimId, inputPlanSha256, approvalSha256, committedSha256,
                closureKind, closureSha256, entries.Length, ownerMessageId, isNewOwnerMessage);
            using var prepared = ParseWritebackJson(ReadPinnedWritebackFile(evidence, Path.Combine(stage, "prepared.json"), 512 * 1024));
            var header = prepared.RootElement;
            if (header.GetProperty("schema").GetString() != "cti-workspace-writeback/v2" || header.GetProperty("claimId").GetString() != claimId
                || header.GetProperty("inputPlanSha256").GetString() != inputPlanSha256 || header.GetProperty("projectRoot").GetString() != plan.ProjectRoot
                || header.GetProperty("projectIdentity").GetString() != RecoveryIdentity(plan.Directories[""])) RecoveryConflict();
            MatchPreparedRecoveryPlan(header, plan.Directories, entries);

            using var guard = new WritebackSourceGuard(plan.ProjectRoot, CancellationToken.None) { journalVerificationOnly = true };
            guard.RegisterSelections(entries);
            guard.pins.PinAncestor(Path.GetDirectoryName(plan.ProjectRoot)!);
            var project = guard.PinDirectory("", plan.Directories);
            var activeLeaf = RetentionLeaf(claimId);
            var archiveLeaf = activeLeaf + "-archived"; // still under the protected retention prefix
            var archivePath = Path.Combine(plan.ProjectRoot, archiveLeaf);
            var activePath = Path.Combine(plan.ProjectRoot, activeLeaf);
            var finalPath = Path.Combine(stage, ArchiveReceiptName);
            var pendingPath = finalPath + ".pending";
            using var published = OpenForWriteback(finalPath, 0x80000080u, 1u, allowMissing: true);
            using var pending = OpenForWriteback(pendingPath, 0x80010080u, 1u, allowMissing: true);
            if (published is not null && pending is not null) RecoveryConflict();
            var archived = !ExistsFixed(activePath);
            if ((archived && published is null && pending is null) || (!archived && (published is not null || ExistsFixed(archivePath))))
                RecoveryConflict();
            var retention = guard.PinWritebackRetention(evidence, new(staging, stage, stageInfo), project, header, entries,
                claimId, inputPlanSha256, archived, reserveMove: !archived);
            if (retention.Handle == staging) RecoveryConflict();
            var objectIndices = guard.ReadArchiveInventory(evidence, retention.Path, retention.Handle, stage, claimId, inputPlanSha256, entries, recovery);
            var receipt = new RetentionArchive(ArchiveSchema, claimId, inputPlanSha256, approvalSha256,
                closureKind, closureSha256, ownerMessageId, Identity(retention.Info), objectIndices);

            var marker = published ?? pending;
            if (marker is not null)
            {
                var markerPath = published is null ? pendingPath : finalPath;
                Validate(marker, markerPath, false, exactLeaf: true);
                RejectNamedStreams(marker, false);
                var bytes = ReadWritebackHandle(marker, markerPath, 16 * 1024);
                using var doc = ParseWritebackJson(bytes);
                var saved = doc.RootElement.Deserialize<RetentionArchive>(WritebackJson);
                if (saved is null || !isNewOwnerMessage(saved.OwnerMessageId) ||
                    !bytes.AsSpan().SequenceEqual(JsonSerializer.SerializeToUtf8Bytes(receipt with { OwnerMessageId = saved.OwnerMessageId }, WritebackJson)))
                    RecoveryConflict();
                receipt = saved!;
                if (published is not null) return receipt;
                if (receipt.OwnerMessageId == ownerMessageId) RecoveryConflict();
            }

            using var fresh = pending is null ? StageMarkerBytes(staging, ArchiveReceiptName, JsonSerializer.SerializeToUtf8Bytes(receipt, WritebackJson)) : null;
            if (!archived)
            {
                WritebackNativeFiles.Move(retention.Handle, project, archiveLeaf);
                checkpoint?.Invoke("after_archive_move");
                if (ExistsFixed(activePath) || Identity(Validate(retention.Handle, archivePath, true, exactLeaf: true)) != receipt.DirectoryIdentity
                    || !guard.ReadArchiveInventory(evidence, archivePath, retention.Handle, stage, claimId, inputPlanSha256, entries, recovery).SequenceEqual(receipt.EntryIndices))
                    RecoveryConflict();
            }
            WritebackNativeFiles.Move(pending ?? fresh!, staging, ArchiveReceiptName);
            return receipt;
        }

        private static bool ExistsFixed(string file)
        {
            using var handle = OpenForWriteback(file, 0x80u, 7u, allowMissing: true);
            return handle is not null;
        }

        private static RecoveryStart? VerifyArchiveClosure(WorkspaceProjectionOwner evidence, string stage, string claimId,
            string planHash, string approvalHash, string? commitHash, string kind, string hash, int count,
            string ownerMessageId, Func<string?, bool> isNewOwnerMessage)
        {
            var reversal = commitHash is not null;
            var reversalPath = Path.Combine(stage, ReversalDirectory);
            if (!reversal) RefuseExistingTerminal(stage, ReversalDirectory);
            else RefuseExistingTerminal(stage, "rolled_back.json");
            var manual = kind == "manual_restored";
            if (!manual) RefuseExistingTerminal(stage, ManualRestorationName);
            else
            {
                RefuseExistingTerminal(stage, ManualRestorationName + ".pending");
                if (reversal && ExistsFixed(reversalPath))
                {
                    evidence.PinAncestor(reversalPath);
                    RefuseExistingTerminal(reversalPath, "rolled_back.json");
                }
                if (!reversal) RefuseExistingTerminal(stage, "rolled_back.json");
            }
            if (!manual && reversal != (kind == "reverted")) RecoveryConflict();
            var terminal = manual ? Path.Combine(stage, ManualRestorationName)
                : Path.Combine(reversal ? reversalPath : stage, "rolled_back.json");
            var bytes = ReadPinnedWritebackFile(evidence, terminal, 16 * 1024);
            if (DigestWriteback(bytes) != hash) RecoveryConflict();
            using var doc = ParseWritebackJson(bytes);
            if (manual)
            {
                var restored = doc.RootElement.Deserialize<ManualRestoration>(WritebackJson);
                if (restored is null || restored.Schema != ManualRestorationSchema || restored.ClaimId != claimId || restored.InputPlanSha256 != planHash
                    || restored.ApprovalSha256 != approvalHash || restored.CommittedSha256 != commitHash || restored.Verified != count
                    || restored.OwnerMessageId == ownerMessageId || !isNewOwnerMessage(restored.OwnerMessageId)) RecoveryConflict();
                return null;
            }
            else
            {
                var journal = reversal ? reversalPath : stage;
                RefuseExistingTerminal(journal, "rolled_back.json.pending");
                RefuseExistingTerminal(journal, "recovery_required.json");
                var startedBytes = ReadPinnedWritebackFile(evidence, Path.Combine(journal, "recovery-started.json"), 64 * 1024);
                using var startedDocument = ParseWritebackJson(startedBytes);
                var started = startedDocument.RootElement.Deserialize<RecoveryStart>(WritebackJson);
                if (started is null || started.Schema != "cti-workspace-writeback-rollback/v2" || started.ClaimId != claimId
                    || started.InputPlanSha256 != planHash || started.AuthorizationSha256 != approvalHash
                    || started.Completed < 0 || started.Completed > count || (reversal && started.Completed != count)
                    || started.Actions is null || started.Actions.Length > count * 2
                    || !startedBytes.AsSpan().SequenceEqual(JsonSerializer.SerializeToUtf8Bytes(started, WritebackJson))
                    || !bytes.AsSpan().SequenceEqual(EncodeRecoveryTerminal(planHash, startedBytes, started.Actions.FirstOrDefault(),
                        new WritebackTransactionResult(claimId, "rolled_back", started.Completed, "writeback_interrupted"))))
                    RecoveryConflict();
                for (var index = 1; index < started!.Actions.Length; index++)
                    VerifyRecoveryStep(evidence, journal, claimId, planHash, index, started.Actions[index]);
                return started;
            }
        }

        private int[] ReadArchiveInventory(WorkspaceProjectionOwner evidence, string location, SafeFileHandle retention,
            string stage, string claimId, string planHash, WritebackSourceSelection[] entries, RecoveryStart? recovery)
        {
            RejectNamedStreams(retention, true);
            var allowed = entries.Select((entry, index) => (entry, index)).Where(x => !EditsFile(x.entry) && x.entry.After == WritebackEntryKind.File)
                .ToDictionary(x => $"recovery-object-{x.index:D2}.bin", StringComparer.Ordinal);
            var required = recovery?.Actions.Where(action => action.Kind == "retain_added_file")
                .ToDictionary(action => action.RelativePath, action => action.ObjectIdentity, StringComparer.Ordinal);
            var verified = new List<int>();
            long beforeBudget = 0, candidateBudget = 0;
            foreach (var listed in Directory.EnumerateFileSystemEntries(NativeLocalPath(location)))
            {
                var leaf = Path.GetFileName(listed);
                if (!allowed.Remove(leaf, out var item)) RecoveryConflict();
                // Enumeration returns a native-prefixed path; re-open only the
                // matching fixed leaf below the already pinned retention directory.
                var file = Path.Combine(location, leaf);
                ValidateRecoveryBudgets(item.entry, ref beforeBudget, ref candidateBudget);
                var mark = ReadRecoveryMarker(evidence, stage, "object", "createdIdentity", item.index, claimId, planHash, item.entry.RelativePath);
                using var handle = Open(file, false, false);
                var info = Validate(handle, file, false, exactLeaf: true);
                var candidate = item.entry.Candidate;
                var identity = Identity(info);
                if (mark?.Identity != identity || candidate is null
                    || (required is not null && (!required.Remove(item.entry.RelativePath, out var expectedId) || expectedId != identity))
                    || (!MatchesRecoveryBytes(handle, file, info, candidate.Bytes, candidate.Sha256)
                        && (recovery is null || item.index < recovery.Completed || !MatchesRecoveryBytes(handle, file, info, 0, EmptySha256))))
                    RecoveryConflict();
                RejectNamedStreams(handle, false);
                verified.Add(item.index);
            }
            if (required is { Count: > 0 }) RecoveryConflict();
            return verified.Order().ToArray();
        }
    }
}
