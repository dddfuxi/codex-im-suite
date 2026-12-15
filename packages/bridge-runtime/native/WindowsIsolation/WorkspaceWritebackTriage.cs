using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    public sealed partial class WritebackSourceGuard
    {
        private enum ObservationPath { Unavailable, Absent, Directory, File, Other }
        private sealed record ObservedLeaf(ObservationPath Kind, Native.FileInfo Info = default, SafeFileHandle? Handle = null);

        // Read-only, under the existing writer lock. A matching object is an
        // observation, not a recovery receipt or permission to resume writes.
        internal static string[] InspectInterruptedRecovery(string leaseDirectory, WritebackFileIdentity leaseIdentity,
            string claimId, string inputPlanSha256, string? committedSha256)
        {
            if (!IsRequestId(claimId) || !IsSha256(inputPlanSha256)) Invalid();
            var lease = Local(leaseDirectory);
            var review = Path.GetDirectoryName(lease)!;
            if (Path.GetFileName(lease) != "lease" || !IsRequestId(Path.GetFileName(review))
                || Path.GetFileName(Path.GetDirectoryName(review)) != "isolation") Invalid();
            var stage = Path.Combine(lease, "writeback-" + claimId);
            using var evidence = new WorkspaceProjectionOwner(lease, [], new(), CancellationToken.None);
            evidence.PinAncestor(stage);
            Match(Validate(evidence.directories[lease], lease, true, exactLeaf: true), leaseIdentity);
            var lockPath = Path.Combine(stage, "owner.lock");
            using var owner = OpenForWriteback(lockPath, 0x80000080u, 0u)!;
            Validate(owner, lockPath, false, exactLeaf: true);
            var (plan, entries, _) = ReadUnfinishedRecoveryEvidence(evidence, stage, lease, leaseIdentity, claimId, inputPlanSha256, committedSha256);

            using var guard = new WritebackSourceGuard(plan.ProjectRoot, CancellationToken.None);
            guard.RegisterSelections(entries);
            guard.pins.PinAncestor(Path.GetDirectoryName(plan.ProjectRoot)!);
            guard.PinDirectory("", plan.Directories);
            var created = new Dictionary<string, string>(StringComparer.Ordinal);
            long beforeBudget = 0, candidateBudget = 0;
            for (var index = 0; index < entries.Length; index++)
            {
                var entry = entries[index];
                ValidateRecoveryBudgets(entry, ref beforeBudget, ref candidateBudget);
                var marker = ReadRecoveryMarker(evidence, stage, "object", "createdIdentity", index, claimId, inputPlanSha256, entry.RelativePath);
                if (marker is null) continue;
                if (marker.Identity is null || EditsFile(entry) || entry.After is null) RecoveryConflict();
                created.Add(entry.RelativePath, marker.Identity!);
            }
            return guard.ObserveApprovedPaths(plan, created);
        }

        private static (WritebackPlan Plan, WritebackSourceSelection[] Entries, JsonElement Header) ReadUnfinishedRecoveryEvidence(
            WorkspaceProjectionOwner evidence, string stage, string lease, WritebackFileIdentity leaseIdentity,
            string claimId, string inputPlanSha256, string? committedSha256)
        {
            RefuseExistingTerminal(stage, ManualRestorationName);
            var plan = ReadRecoveryPlan(evidence, stage, lease, leaseIdentity, inputPlanSha256);
            var entries = OrderWritebackEntries(plan.Entries);
            using var prepared = ParseWritebackJson(ReadPinnedWritebackFile(evidence, Path.Combine(stage, "prepared.json"), 512 * 1024));
            var header = prepared.RootElement;
            if (header.GetProperty("schema").GetString() != "cti-workspace-writeback/v2" || header.GetProperty("claimId").GetString() != claimId
                || header.GetProperty("inputPlanSha256").GetString() != inputPlanSha256 || header.GetProperty("projectRoot").GetString() != plan.ProjectRoot
                || header.GetProperty("entries").GetArrayLength() != entries.Length
                || header.GetProperty("projectIdentity").GetString() != RecoveryIdentity(plan.Directories[""])) RecoveryConflict();
            MatchPreparedRecoveryPlan(header, plan.Directories, entries);
            RefuseExistingTerminal(stage, "rolled_back.json");
            if (committedSha256 is null)
            {
                RefuseExistingTerminal(stage, "committed.json");
                RefuseExistingTerminal(stage, ReversalDirectory);
            }
            else
            {
                VerifyOriginalCommit(evidence, stage, claimId, inputPlanSha256, entries.Length, committedSha256);
                RefuseExistingTerminal(stage, "recovery_required.json");
                var reversal = Path.Combine(stage, ReversalDirectory);
                using var reversalHandle = OpenForWriteback(reversal, 0xA0u, 1u, allowMissing: true);
                if (reversalHandle is not null)
                {
                    Validate(reversalHandle, reversal, true, exactLeaf: true);
                    RefuseExistingTerminal(reversal, "rolled_back.json");
                }
            }

            return (plan, entries, header.Clone());
        }

        private static void RefuseExistingTerminal(string directory, string name)
        {
            using var handle = OpenForWriteback(Path.Combine(directory, name), 0x80u, 1u, allowMissing: true);
            if (handle is not null) RecoveryConflict();
        }

        // Parent handles are pinned before inspecting any child. Unknown
        // directories are not traversed and unknown files are not read.
        private string[] ObserveApprovedPaths(WritebackPlan plan, IReadOnlyDictionary<string, string> created)
        {
            var seen = new Dictionary<string, ObservedLeaf>(StringComparer.Ordinal)
            {
                [""] = new(ObservationPath.Directory),
            };
            return plan.Entries.Select(entry =>
            {
                var leaf = Observe(entry.RelativePath);
                if (leaf.Kind == ObservationPath.Unavailable) return "unknown";
                if (leaf.Kind == ObservationPath.Absent)
                    return entry.Before is null ? "before" : entry.After is null ? "after" : "different";
                if (leaf.Kind == ObservationPath.Other) return "different";
                var id = Identity(leaf.Info);
                var target = Absolute(entry.RelativePath);
                var before = entry.Before;
                var old = before is not null && id == RecoveryIdentity(before.Identity) &&
                    (before.Kind == WritebackEntryKind.Directory ? leaf.Kind == ObservationPath.Directory
                        : leaf.Kind == ObservationPath.File && MatchesRecoveryBytes(leaf.Handle!, target, leaf.Info, before.Bytes!.Value, before.Sha256!));
                var afterId = EditsFile(entry) ? RecoveryIdentity(before!.Identity) : created.GetValueOrDefault(entry.RelativePath);
                var current = id == afterId && (entry.After == WritebackEntryKind.Directory ? leaf.Kind == ObservationPath.Directory
                    : entry.After == WritebackEntryKind.File && leaf.Kind == ObservationPath.File && entry.Candidate is { } candidate
                        && MatchesRecoveryBytes(leaf.Handle!, target, leaf.Info, candidate.Bytes, candidate.Sha256));
                return old && current ? "both" : old ? "before" : current ? "after" : "different";
            }).ToArray();

            ObservedLeaf Observe(string relative)
            {
                if (seen.TryGetValue(relative, out var previous)) return previous;
                var parent = Observe(Parent(relative)).Kind;
                var result = parent switch
                {
                    ObservationPath.Directory => ReadLeaf(relative),
                    ObservationPath.Absent or ObservationPath.File => new ObservedLeaf(ObservationPath.Absent),
                    _ => new ObservedLeaf(ObservationPath.Unavailable),
                };
                seen.Add(relative, result);
                return result;
            }

            ObservedLeaf ReadLeaf(string relative)
            {
                var target = Absolute(relative);
                var selected = selections.GetValueOrDefault(relative);
                try
                {
                    // Open with attribute/traverse rights first. Read actual
                    // file data only after inode, kind and approved leaf match.
                    using var first = OpenForWriteback(target, 0x80u, 1u, allowMissing: true);
                    if (first is null) return new(selected is null ? ObservationPath.Unavailable : ObservationPath.Absent);
                    var info = Validate(first, target, null, exactLeaf: true);
                    var id = Identity(info);
                    var directory = (info.Attributes & 0x10) != 0;
                    var kind = directory ? WritebackEntryKind.Directory : WritebackEntryKind.File;
                    var known = selected is not null
                        ? (selected.Before is { } before && before.Kind == kind && id == RecoveryIdentity(before.Identity))
                            || (selected.After == kind && id == created.GetValueOrDefault(relative))
                        : directory && plan.Directories.TryGetValue(relative, out var identity) && id == RecoveryIdentity(identity);
                    if (!known) return new(ObservationPath.Other);
                    var pin = OpenForWriteback(target, directory ? 0xA0u : 0x80000080u, 1u)!;
                    pins.pins.Add(pin);
                    var pinnedInfo = Validate(pin, target, directory, exactLeaf: true);
                    if (Identity(pinnedInfo) != id) return new(ObservationPath.Unavailable);
                    return new(directory ? ObservationPath.Directory : ObservationPath.File, pinnedInfo, pin);
                }
                catch (Exception error) when (error is WindowsIsolationException or IOException or UnauthorizedAccessException)
                { return new(ObservationPath.Unavailable); }
            }
        }
    }
}
