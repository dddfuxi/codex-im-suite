using System.Text.Json;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    public sealed partial class WritebackSourceGuard
    {
        private bool journalVerificationOnly;

        // Journal only: cannot invoke Undo, write a source file, create a receipt
        // from partial evidence, or overwrite an existing terminal record.
        internal static WritebackTransactionResult PublishPendingRecoveryTerminal(string leaseDirectory, WritebackFileIdentity leaseIdentity,
            string claimId, string inputPlanSha256, string authorizationSha256, string? committedSha256 = null)
        {
            if (!IsRequestId(claimId) || !IsSha256(inputPlanSha256) || !IsSha256(authorizationSha256)) Invalid();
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
            using var owner = OpenForWriteback(lockPath, 0x80000080u, 0u)!; // a read access bit makes share mode enforceable
            Validate(owner, lockPath, false, exactLeaf: true);
            RefuseExistingTerminal(stage, ManualRestorationName);
            var reversal = committedSha256 is not null;
            var journalPath = reversal ? Path.Combine(stage, ReversalDirectory) : stage;
            using var reversalJournal = reversal ? OpenForWriteback(journalPath, 0xA0u, 3u) : null;
            var journal = reversalJournal ?? staging;
            if (reversal) Validate(journal, journalPath, true, exactLeaf: true);
            const string pendingName = "rolled_back.json.pending";
            var pendingPath = Path.Combine(journalPath, pendingName);
            using var pending = OpenForWriteback(pendingPath, 0x80010080u, 1u)!; // read and rename this very handle
            Validate(pending, pendingPath, false, exactLeaf: true);
            RejectNamedStreams(pending, false);
            var pendingBytes = ReadWritebackHandle(pending, pendingPath, 16 * 1024);

            var plan = ReadRecoveryPlan(evidence, stage, lease, leaseIdentity, inputPlanSha256);
            var entries = OrderWritebackEntries(plan.Entries);
            if (reversal) VerifyOriginalCommit(evidence, stage, claimId, inputPlanSha256, entries.Length, committedSha256!);
            var startedBytes = ReadPinnedWritebackFile(evidence, Path.Combine(journalPath, "recovery-started.json"), 64 * 1024);
            using var startedDocument = ParseWritebackJson(startedBytes);
            var started = startedDocument.RootElement.Deserialize<RecoveryStart>(WritebackJson);
            if (started is null || started.Schema != "cti-workspace-writeback-rollback/v2" || started.ClaimId != claimId
                || started.InputPlanSha256 != inputPlanSha256 || started.AuthorizationSha256 != authorizationSha256
                || started.Completed < 0 || started.Completed > entries.Length || started.Actions is null || started.Actions.Length > entries.Length * 2
                || !startedBytes.AsSpan().SequenceEqual(JsonSerializer.SerializeToUtf8Bytes(started, WritebackJson))) RecoveryConflict();
            var receipt = started!;
            if (reversal && (receipt.Completed != entries.Length || receipt.Actions.Length != entries.Sum(entry =>
                (EditsFile(entry) || MovesOriginal(entry) ? 1 : 0) + (!EditsFile(entry) && entry.After.HasValue ? 1 : 0)))) RecoveryConflict();
            var result = new WritebackTransactionResult(claimId, "rolled_back", receipt.Completed, "writeback_interrupted");
            if (!pendingBytes.AsSpan().SequenceEqual(EncodeRecoveryTerminal(inputPlanSha256, startedBytes, receipt.Actions.FirstOrDefault(), result)))
                RecoveryConflict();

            // The pending file is flushed before the final undo. Its exact bytes
            // bind the proposed outcome; only the pinned source state and receipts confirm it.
            using var guard = new WritebackSourceGuard(plan.ProjectRoot, CancellationToken.None) { journalVerificationOnly = true };
            guard.Verify(plan.Directories, entries); // pin and verify the restored original tree without source mutation rights
            using var prepared = ParseWritebackJson(ReadPinnedWritebackFile(evidence, Path.Combine(stage, "prepared.json"), 512 * 1024));
            var header = prepared.RootElement;
            if (header.GetProperty("schema").GetString() != "cti-workspace-writeback/v2" || header.GetProperty("claimId").GetString() != claimId
                || header.GetProperty("inputPlanSha256").GetString() != inputPlanSha256 || header.GetProperty("projectRoot").GetString() != plan.ProjectRoot
                || header.GetProperty("entries").GetArrayLength() != entries.Length
                || header.GetProperty("projectIdentity").GetString() != RecoveryIdentity(plan.Directories[""])) RecoveryConflict();
            MatchPreparedRecoveryPlan(header, plan.Directories, entries);

            var expected = new HashSet<string>(StringComparer.Ordinal) { "owner.lock", "intent-plan.json", "prepared.json" };
            var expectedJournal = reversal ? new HashSet<string>(StringComparer.Ordinal) : expected;
            expectedJournal.Add("recovery-started.json");
            expectedJournal.Add(pendingName);
            if (reversal) { expected.Add(ReversalDirectory); expected.Add("committed.json"); }
            var retention = guard.PinWritebackRetention(evidence, new(staging, stage, stageInfo), guard.source[""], header, entries, claimId, inputPlanSha256);
            var ownVolume = retention.Handle != staging;
            if (ownVolume) expected.Add("retention.json");
            var expectedRetention = ownVolume ? new HashSet<string>(StringComparer.Ordinal) : expected;
            var gone = new Dictionary<string, string>(StringComparer.Ordinal);
            var createdByEntry = new Dictionary<string, RecoveryMark>(StringComparer.Ordinal);
            var attempted = new HashSet<string>(StringComparer.Ordinal);
            long beforeBudget = 0, candidateBudget = 0;
            for (var index = 0; index < entries.Length; index++)
            {
                var entry = entries[index];
                ValidateRecoveryBudgets(entry, ref beforeBudget, ref candidateBudget);
                if (EditsFile(entry))
                {
                    var backupName = BeforeName(index);
                    var backupPath = Path.Combine(stage, backupName);
                    var backup = Open(backupPath, false, false);
                    evidence.pins.Add(backup);
                    var before = entry.Before!;
                    if (!guard.MatchesRecoveryBytes(backup, backupPath, Validate(backup, backupPath, false, exactLeaf: true), before.Bytes!.Value, before.Sha256!))
                        RecoveryConflict();
                    expected.Add(backupName);
                }
                var attempt = ReadRecoveryMarker(evidence, stage, "attempt", "parentIdentity", index, claimId, inputPlanSha256, entry.RelativePath);
                var created = ReadRecoveryMarker(evidence, stage, "object", "createdIdentity", index, claimId, inputPlanSha256, entry.RelativePath);
                var step = ReadRecoveryMarker(evidence, stage, "step", "afterIdentity", index, claimId, inputPlanSha256, entry.RelativePath);
                if ((index < receipt.Completed) != (step is not null) || (attempt is null && (step is not null || created is not null))
                    || (attempt is not null && index > receipt.Completed)) RecoveryConflict();
                if (attempt is null) continue;
                var parent = Parent(entry.RelativePath);
                var expectedParent = gone.GetValueOrDefault(parent)
                    ?? (guard.source.TryGetValue(parent, out var originalParent) ? Identity(Validate(originalParent, guard.Absolute(parent), true)) : null);
                if (expectedParent is null || attempt.Identity != expectedParent) RecoveryConflict();
                attempted.Add(entry.RelativePath);
                expected.Add($"attempt-{index:D2}.json");
                if (created is not null)
                {
                    if (created.Identity is null || EditsFile(entry) || entry.After is null) RecoveryConflict();
                    expected.Add($"object-{index:D2}.json");
                    createdByEntry.Add(entry.RelativePath, created);
                    if (entry.After == WritebackEntryKind.Directory) gone.Add(entry.RelativePath, created.Identity!);
                }
                if (step is not null)
                {
                    var after = EditsFile(entry) ? RecoveryIdentity(entry.Before!.Identity) : created?.Identity;
                    if (step.Identity != after || (step.Identity is null) != (entry.After is null)) RecoveryConflict();
                    expected.Add($"step-{index:D2}.json");
                }
            }
            var byPath = entries.Select((entry, index) => (entry, index)).ToDictionary(pair => pair.entry.RelativePath, StringComparer.Ordinal);
            var lastEntry = -1;
            string? lastKind = null;
            var seen = new HashSet<(string, string)>();
            for (var index = 0; index < receipt.Actions.Length; index++)
            {
                var action = receipt.Actions[index];
                if (action is null) RecoveryConflict();
                if (!byPath.TryGetValue(action.RelativePath, out var target)) RecoveryConflict();
                if (action.Index != index || !attempted.Contains(action.RelativePath) || !seen.Add((action.RelativePath, action.Kind))
                    || target.index < lastEntry || (target.index == lastEntry && lastKind != "restore_original")) RecoveryConflict();
                var (entry, entryIndex) = target;
                lastEntry = entryIndex;
                lastKind = action!.Kind;
                if (action.Kind is "restore_original" or "restore_bytes")
                {
                    if (entry.Before is null || (action.Kind == "restore_original" ? !MovesOriginal(entry) : !EditsFile(entry))
                        || action.ObjectIdentity != RecoveryIdentity(entry.Before.Identity)) RecoveryConflict();
                }
                else
                {
                    if (!createdByEntry.TryGetValue(entry.RelativePath, out var created) || action.ObjectIdentity != created.Identity) RecoveryConflict();
                    if (action.Kind == "retain_added_file" && entry.After == WritebackEntryKind.File)
                    {
                        var retainedName = $"recovery-object-{entryIndex:D2}.bin";
                        var retainedPath = Path.Combine(retention.Path, retainedName);
                        var retained = Open(retainedPath, false, false);
                        evidence.pins.Add(retained);
                        var info = Validate(retained, retainedPath, false, exactLeaf: true);
                        if (Identity(info) != action.ObjectIdentity || entry.Candidate is null
                            || (!guard.MatchesRecoveryBytes(retained, retainedPath, info, entry.Candidate.Bytes, entry.Candidate.Sha256)
                                && (entryIndex < receipt.Completed || !guard.MatchesRecoveryBytes(retained, retainedPath, info, 0, EmptySha256))))
                            RecoveryConflict();
                        RejectNamedStreams(retained, false);
                        expectedRetention.Add(retainedName);
                    }
                    else if (action.Kind != "remove_empty_directory" || entry.After != WritebackEntryKind.Directory) RecoveryConflict();
                }
                if (index == 0) continue;
                expectedJournal.Add(VerifyRecoveryStep(evidence, journalPath, claimId, inputPlanSha256, index, action));
            }
            // No extra terminal, missing file, stand-alone last step, or orphaned
            // original is admissible. Bound enumeration by the exact expected set.
            foreach (var file in Directory.EnumerateFileSystemEntries(NativeLocalPath(stage)))
                if (!expected.Remove(Path.GetFileName(file))) RecoveryConflict();
            if (expected.Count != 0) RecoveryConflict();
            if (reversal)
            {
                foreach (var file in Directory.EnumerateFileSystemEntries(NativeLocalPath(journalPath)))
                    if (!expectedJournal.Remove(Path.GetFileName(file))) RecoveryConflict();
                if (expectedJournal.Count != 0) RecoveryConflict();
            }
            if (ownVolume)
            {
                foreach (var file in Directory.EnumerateFileSystemEntries(NativeLocalPath(retention.Path)))
                    if (!expectedRetention.Remove(Path.GetFileName(file))) RecoveryConflict();
                if (expectedRetention.Count != 0) RecoveryConflict();
            }
            WritebackNativeFiles.Move(pending, journal, "rolled_back.json");
            return result;
        }

        private static string VerifyRecoveryStep(WorkspaceProjectionOwner evidence, string journal, string claimId,
            string inputPlanSha256, int index, RecoveryReceipt action)
        {
            if (action is null || action.Index != index) RecoveryConflict();
            var stepName = $"recovery-step-{index:D2}.json";
            var stepBytes = ReadPinnedWritebackFile(evidence, Path.Combine(journal, stepName), 16 * 1024);
            var expectedBytes = JsonSerializer.SerializeToUtf8Bytes(new { claimId, inputPlanSha256, index, action!.RelativePath, action.Kind, action.ObjectIdentity }, WritebackJson);
            if (!stepBytes.AsSpan().SequenceEqual(expectedBytes)) RecoveryConflict();
            return stepName;
        }
    }
}
