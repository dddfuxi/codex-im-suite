using System.Globalization;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    public sealed partial class WritebackSourceGuard
    {
        private static readonly string EmptySha256 = DigestWriteback([]);
        private sealed record RecoveryMark(string? Identity);
        private sealed record RecoveryDirectory(string Identity, SafeFileHandle? Handle);
        private sealed record RecoveryAction(string RelativePath, string Kind, string ObjectIdentity, Action Undo);
        private sealed record RecoveryReceipt(int Index, string RelativePath, string Kind, string ObjectIdentity);
        private sealed record RecoveryStart(string Schema, string ClaimId, string InputPlanSha256, string AuthorizationSha256,
            int Completed, RecoveryReceipt[] Actions);
        private const string ReversalDirectory = "reversal";

        /// <summary>Roll back an interrupted v2 writer, or reverse an explicitly approved commit. The caller must have
        /// authenticated the current recovery request and original durable claim.
        /// This primitive is not an approval or a public Host command.</summary>
        internal static WritebackTransactionResult RestoreInterruptedTransaction(string leaseDirectory, WritebackFileIdentity leaseIdentity,
            string claimId, string inputPlanSha256, string authorizationSha256, Func<bool> authorizeMutation,
            Action<string>? checkpoint = null, string? committedSha256 = null)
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
            using var staging = OpenForWriteback(stage, 0xA0u, 3u)!; // attributes + traverse
            var stageInfo = Validate(staging, stage, true, exactLeaf: true);
            var lockPath = Path.Combine(stage, "owner.lock");
            using var owner = OpenForWriteback(lockPath, 0xC0000080u, 0u)!;
            Validate(owner, lockPath, false, exactLeaf: true);
            var reversal = committedSha256 is not null;
            CheckRecoveryStage(stage, reversingCommit: reversal);

            var safePlan = ReadRecoveryPlan(evidence, stage, lease, leaseIdentity, inputPlanSha256);
            var project = safePlan.ProjectRoot;
            using var prepared = ParseWritebackJson(ReadPinnedWritebackFile(evidence, Path.Combine(stage, "prepared.json"), 512 * 1024));
            var header = prepared.RootElement;
            if (header.GetProperty("schema").GetString() != "cti-workspace-writeback/v2" || header.GetProperty("claimId").GetString() != claimId
                || header.GetProperty("inputPlanSha256").GetString() != inputPlanSha256 || header.GetProperty("projectRoot").GetString() != project
                || header.GetProperty("entries").GetArrayLength() != safePlan.Entries.Length) RecoveryConflict();

            using var guard = new WritebackSourceGuard(project, CancellationToken.None);
            guard.RegisterSelections(safePlan.Entries);
            guard.pins.PinAncestor(Path.GetDirectoryName(project)!);
            var projectHandle = guard.PinDirectory("", safePlan.Directories);
            if (header.GetProperty("projectIdentity").GetString() != Identity(Validate(projectHandle, project, true))) RecoveryConflict();
            var actions = new List<RecoveryAction>();
            var directories = new Dictionary<string, RecoveryDirectory>(StringComparer.Ordinal);
            var touched = new Dictionary<string, SafeFileHandle>(StringComparer.Ordinal);
            var entries = OrderWritebackEntries(safePlan.Entries);
            MatchPreparedRecoveryPlan(header, safePlan.Directories, entries);
            if (reversal) VerifyOriginalCommit(evidence, stage, claimId, inputPlanSha256, entries.Length, committedSha256!);
            var retainedObjects = guard.PinWritebackRetention(evidence, new(staging, stage, stageInfo), projectHandle, header, entries, claimId, inputPlanSha256);
            var externalRetention = retainedObjects.Handle != staging;
            if (externalRetention)
            {
                var possible = entries.Select((entry, index) => (entry, index)).Where(item => MovesOriginal(item.entry))
                    .Select(item => OriginalName(item.index)).ToHashSet(StringComparer.Ordinal);
                foreach (var file in Directory.EnumerateFileSystemEntries(NativeLocalPath(retainedObjects.Path)))
                    if (!possible.Remove(Path.GetFileName(file))) RecoveryConflict();
            }
            var retainedDirectories = new Dictionary<string, RecoveryDirectory?>(StringComparer.Ordinal);
            var directoryIndices = entries.Select((entry, index) => (entry, index))
                .Where(item => item.entry.Before?.Kind == WritebackEntryKind.Directory)
                .ToDictionary(item => item.entry.RelativePath, item => item.index, StringComparer.Ordinal);
            RecoveryDirectory? GetRetainedDirectory(string relative)
            {
                if (!directoryIndices.TryGetValue(relative, out var directoryIndex)) return null;
                if (retainedDirectories.TryGetValue(relative, out var cached)) return cached;
                var retainedPath = Path.Combine(retainedObjects.Path, OriginalName(directoryIndex));
                var handle = OpenForWriteback(retainedPath, 0x000100A0u, 1u, allowMissing: true);
                if (handle is null) { retainedDirectories.Add(relative, null); return null; }
                evidence.pins.Add(handle);
                var expected = entries[directoryIndex].Before!.Identity;
                if (HasDirectoryChildren(handle, retainedPath, expected)) RecoveryConflict();
                var retained = new RecoveryDirectory(RecoveryIdentity(expected), handle);
                retainedDirectories.Add(relative, retained);
                return retained;
            }
            long originalBudget = 0, candidateBudget = 0;
            bool incomplete = false;
            int completed = 0;
            for (var index = 0; index < entries.Length; index++)
            {
                var entry = entries[index];
                ValidateRecoveryBudgets(entry, ref originalBudget, ref candidateBudget);
                var attempt = ReadRecoveryMarker(evidence, stage, "attempt", "parentIdentity", index, claimId, inputPlanSha256, entry.RelativePath);
                var created = ReadRecoveryMarker(evidence, stage, "object", "createdIdentity", index, claimId, inputPlanSha256, entry.RelativePath);
                var step = ReadRecoveryMarker(evidence, stage, "step", "afterIdentity", index, claimId, inputPlanSha256, entry.RelativePath);
                if (attempt is null)
                {
                    if (created is not null || step is not null) RecoveryConflict();
                    if (MovesOriginal(entry))
                    {
                        using var unattempted = OpenForWriteback(Path.Combine(retainedObjects.Path, OriginalName(index)), 0x80u, 7u, allowMissing: true);
                        if (unattempted is not null) RecoveryConflict();
                    }
                    incomplete = true;
                    continue;
                }
                if (incomplete || attempt.Identity is null) RecoveryConflict();
                var edit = EditsFile(entry);
                var expectedStep = edit ? RecoveryIdentity(entry.Before!.Identity) : created?.Identity;
                if (created is not null && (created.Identity is null || edit || entry.After is null)) RecoveryConflict();
                if (step is not null && (step.Identity != expectedStep || (step.Identity is null) != (entry.After is null))) RecoveryConflict();
                if (step is null) incomplete = true;
                else completed++;
                var parentName = Parent(entry.RelativePath);
                var retainedParent = GetRetainedDirectory(parentName);
                if (!directories.TryGetValue(parentName, out var parent))
                {
                    if (retainedParent is not null) parent = retainedParent;
                    else
                    {
                        var directoryHandle = guard.PinDirectory(parentName, safePlan.Directories);
                        parent = new(Identity(Validate(directoryHandle, guard.Absolute(parentName), true, exactLeaf: parentName.Length != 0)), directoryHandle);
                    }
                }
                if (attempt.Identity != parent.Identity) RecoveryConflict();
                guard.PlanUndo(evidence, retainedObjects, stage, entry, index, parent, retainedParent is not null,
                    GetRetainedDirectory(entry.RelativePath)?.Handle, created, step is not null, directories, touched, actions);
            }
            foreach (var (relative, directory) in directories)
            {
                if (directory.Handle is null) continue;
                var names = Directory.EnumerateFileSystemEntries(NativeLocalPath(guard.Absolute(relative))).Take(MaxChanges + 1)
                    .Select(Path.GetFileName).ToArray();
                if (names.Length > MaxChanges || names.Any(name => !touched.ContainsKey(relative + "/" + name))) RecoveryConflict();
            }
            CheckRecoveryStage(stage, entries, externalRetention, reversingCommit: reversal);
            if (reversal && (completed != entries.Length || actions.Count != entries.Sum(entry =>
                (EditsFile(entry) || MovesOriginal(entry) ? 1 : 0) + (!EditsFile(entry) && entry.After.HasValue ? 1 : 0)))) RecoveryConflict();
            if (!authorizeMutation()) RecoveryConflict();

            // The complete batch is inspected before the first recovery mutation.
            // This is a one-shot recovery: interruption of this phase retains its own evidence.
            using var reversalJournal = reversal ? WritebackNativeFiles.Create(staging, ReversalDirectory, directory: true, reserveDelete: false) : null;
            var journal = reversalJournal ?? staging;
            if (reversal) Validate(journal, Path.Combine(stage, ReversalDirectory), true, exactLeaf: true);
            var receipts = actions.Select((action, index) => new RecoveryReceipt(index, action.RelativePath, action.Kind, action.ObjectIdentity)).ToArray();
            var startedBytes = JsonSerializer.SerializeToUtf8Bytes(new RecoveryStart("cti-workspace-writeback-rollback/v2",
                claimId, inputPlanSha256, authorizationSha256, completed, receipts), WritebackJson);
            SaveMarkerBytes(journal, "recovery-started.json", startedBytes);
            try
            {
                for (var index = actions.Count - 1; index > 0; index--)
                {
                    var action = actions[index];
                    action.Undo();
                    SaveMarker(journal, $"recovery-step-{index:D2}.json", new { claimId, inputPlanSha256, index, action.RelativePath, action.Kind, action.ObjectIdentity });
                }
            }
            catch (Exception error)
            {
                return Finish(journal, claimId, inputPlanSha256, "recovery_required", completed, FailureCode(error),
                    error is WindowsIsolationException { NativeCode: not 0 } native ? native.NativeCode : null);
            }
            // Flush the proposed terminal before touching the last source object.
            // It is not proof of that undo until publication or read-only reconciliation.
            var result = new WritebackTransactionResult(claimId, "rolled_back", completed, "writeback_interrupted");
            try
            {
                checkpoint?.Invoke("before_pending_terminal");
                using var pending = StageMarkerBytes(journal, "rolled_back.json", EncodeRecoveryTerminal(inputPlanSha256, startedBytes, receipts.FirstOrDefault(), result));
                if (actions.Count != 0)
                {
                    checkpoint?.Invoke("before_last_undo");
                    try { actions[0].Undo(); }
                    catch (Exception error)
                    {
                        return Finish(journal, claimId, inputPlanSha256, "recovery_required", completed, FailureCode(error),
                            error is WindowsIsolationException { NativeCode: not 0 } native ? native.NativeCode : null);
                    }
                }
                checkpoint?.Invoke("before_terminal");
                WritebackNativeFiles.Move(pending, journal, "rolled_back.json");
            }
            catch { return new(claimId, "recovery_required", completed, "writeback_terminal_receipt_failed"); }
            checkpoint?.Invoke("after_terminal");
            return result;
        }

        private static void VerifyOriginalCommit(WorkspaceProjectionOwner evidence, string stage,
            string claimId, string inputPlanSha256, int count, string expectedDigest)
        {
            var bytes = ReadPinnedWritebackFile(evidence, Path.Combine(stage, "committed.json"), 16 * 1024);
            if (DigestWriteback(bytes) != expectedDigest) RecoveryConflict();
            using var doc = ParseWritebackJson(bytes);
            var wrapper = doc.RootElement;
            var result = wrapper.GetProperty("result");
            if (wrapper.EnumerateObject().Count() != 3 || wrapper.GetProperty("schema").GetString() != "cti-workspace-writeback-result/v1"
                || wrapper.GetProperty("inputPlanSha256").GetString() != inputPlanSha256 || result.EnumerateObject().Count() != 5
                || result.GetProperty("claimId").GetString() != claimId || result.GetProperty("status").GetString() != "committed"
                || result.GetProperty("completed").GetInt32() != count || result.GetProperty("failure").ValueKind != JsonValueKind.Null
                || result.GetProperty("nativeError").ValueKind != JsonValueKind.Null) RecoveryConflict();
        }

        private static WritebackPlan ReadRecoveryPlan(WorkspaceProjectionOwner evidence, string stage, string lease,
            WritebackFileIdentity leaseIdentity, string inputPlanSha256)
        {
            var planBytes = ReadPinnedWritebackFile(evidence, Path.Combine(stage, "intent-plan.json"), 256 * 1024);
            if (DigestWriteback(planBytes) != inputPlanSha256) RecoveryConflict();
            using var planDocument = ParseWritebackJson(planBytes);
            var plan = planDocument.RootElement.Deserialize<WritebackPlan>(WritebackHostJson);
            if (plan is null || plan.Entries is null || plan.Entries.Length is < 1 or > MaxChanges || plan.Directories is null
                || plan.Directories.Count is < 1 or > MaxChanges * MaxDepth + 1 || plan.CandidateLease?.Identity != leaseIdentity
                || !Local(plan.CandidateLease.Directory).Equals(lease, StringComparison.OrdinalIgnoreCase)
                || plan.Entries.Any(entry => entry?.Before is { Identity: null } || entry is null)) RecoveryConflict();
            var project = Local(plan!.ProjectRoot);
            if (project != plan.ProjectRoot || Path.GetPathRoot(project) == project || !SafeRelative(project[3..].Replace('\\', '/'))
                || Inside(project, lease) || Inside(lease, project)) RecoveryConflict();
            return plan;
        }

        private static byte[] EncodeRecoveryTerminal(string inputPlanSha256, byte[] startedBytes, RecoveryReceipt? lastAction,
            WritebackTransactionResult result) => JsonSerializer.SerializeToUtf8Bytes(new { schema = "cti-workspace-writeback-result/v2",
                inputPlanSha256, recoveryStartedSha256 = DigestWriteback(startedBytes), lastAction, result }, WritebackJson);

        private WritebackRetention PinWritebackRetention(WorkspaceProjectionOwner evidence, WritebackRetention staging, SafeFileHandle projectHandle,
            JsonElement header, WritebackSourceSelection[] entries, string claimId, string inputPlanSha256,
            bool archived = false, bool reserveMove = false)
        {
            var project = Validate(projectHandle, root, true);
            var name = header.TryGetProperty("retentionLeaf", out var saved) ? saved.GetString() : null;
            if (project.Volume == staging.Info.Volume || !entries.Any(RequiresRetention))
            {
                if (name is not null) RecoveryConflict();
                return staging;
            }
            if (name != RetentionLeaf(claimId)) RecoveryConflict();
            var marker = Path.Combine(staging.Path, "retention.json");
            using var doc = ParseWritebackJson(ReadPinnedWritebackFile(evidence, marker, 4096));
            var record = doc.RootElement;
            if (record.EnumerateObject().Count() != 4 || record.GetProperty("claimId").GetString() != claimId
                || record.GetProperty("inputPlanSha256").GetString() != inputPlanSha256 || record.GetProperty("retentionLeaf").GetString() != name)
                RecoveryConflict();
            var location = Path.Combine(root, archived ? name + "-archived" : name!);
            var handle = OpenForWriteback(location, reserveMove ? 0x000100A0u : 0xA0u, reserveMove ? 1u : 3u)!;
            pins.pins.Add(handle);
            var info = Validate(handle, location, true, exactLeaf: true);
            if (info.Volume != project.Volume || record.GetProperty("identity").GetString() != Identity(info)) RecoveryConflict();
            return new(handle, location, info);
        }

        private void PlanUndo(WorkspaceProjectionOwner evidence, WritebackRetention retention, string stage,
            WritebackSourceSelection entry, int index, RecoveryDirectory parent, bool parentRetained, SafeFileHandle? retainedDirectory,
            RecoveryMark? created, bool completed,
            Dictionary<string, RecoveryDirectory> directories, Dictionary<string, SafeFileHandle> touched, List<RecoveryAction> actions)
        {
            var relative = entry.RelativePath;
            var target = Absolute(relative);
            var before = entry.Before;
            var candidate = entry.Candidate;
            var originalPath = Path.Combine(retention.Path, OriginalName(index));
            // When a parent was retained it was verified empty. Restore its exact handle first;
            // descendants must not reopen a path through the currently absent source directory.
            var targetHandle = source.GetValueOrDefault(relative);
            if (targetHandle is null && !parentRetained && parent.Handle is not null)
            {
                targetHandle = OpenForWriteback(target, 0x80010080u | (EditsFile(entry) ? 0x40000000u : 0u), 1u, allowMissing: true);
                if (targetHandle is not null) pins.pins.Add(targetHandle);
            }
            Native.FileInfo? targetInfo = targetHandle is null ? null : Validate(targetHandle, target, null, exactLeaf: true);
            var wasDirectory = before?.Kind == WritebackEntryKind.Directory;
            var originalHandle = retainedDirectory;
            if (MovesOriginal(entry) && !wasDirectory)
            {
                originalHandle = OpenForWriteback(originalPath, 0x80010080u, 1u, allowMissing: true);
                if (originalHandle is not null) evidence.pins.Add(originalHandle);
            }
            if (EditsFile(entry))
            {
                if (targetHandle is null || targetInfo is null || before is null || candidate is null) RecoveryConflict();
                var file = targetInfo!.Value;
                Match(Validate(targetHandle!, target, false, exactLeaf: true), before!.Identity);
                if (MatchesRecoveryBytes(targetHandle!, target, file, before.Bytes!.Value, before.Sha256!)) return;
                if (!MatchesRecoveryBytes(targetHandle!, target, file, candidate!.Bytes, candidate.Sha256)) RecoveryConflict();
                var backupPath = Path.Combine(stage, BeforeName(index));
                var backupHandle = Open(backupPath, false, false);
                evidence.pins.Add(backupHandle);
                var backupInfo = Validate(backupHandle, backupPath, false, exactLeaf: true);
                if (!MatchesRecoveryBytes(backupHandle, backupPath, backupInfo, before.Bytes.Value, before.Sha256!)) RecoveryConflict();
                var backup = new FileBackup(backupHandle, backupPath, backupInfo);
                actions.Add(new(relative, "restore_bytes", Identity(file), () =>
                {
                    if (!MatchesRecoveryBytes(targetHandle!, target, Validate(targetHandle!, target, false, exactLeaf: true),
                        candidate.Bytes, candidate.Sha256)) RecoveryConflict();
                    RestoreData(targetHandle!, target, before, file, backup);
                }));
                return;
            }

            // A retained original can be returned only to a still-empty name or
            // after removal of this transaction's authenticated replacement.
            if (originalHandle is not null)
            {
                if (parent.Handle is null || before is null) RecoveryConflict();
                var original = Validate(originalHandle, originalPath, wasDirectory, exactLeaf: true);
                Match(original, before!.Identity);
                if (!wasDirectory && !MatchesRecoveryBytes(originalHandle, originalPath, original, before.Bytes!.Value, before.Sha256!))
                    RecoveryConflict();
                actions.Add(new(relative, "restore_original", Identity(original), () =>
                {
                    var pinnedParent = PinRestoredParent(Parent(relative), parent.Handle!, parent.Identity);
                    Match(Validate(originalHandle, originalPath, wasDirectory, exactLeaf: true), before.Identity);
                    if (wasDirectory && HasDirectoryChildren(originalHandle, originalPath, before.Identity)) RecoveryConflict();
                    WritebackNativeFiles.Move(originalHandle, pinnedParent, Leaf(relative));
                    Match(Validate(originalHandle, target, wasDirectory, exactLeaf: true), before.Identity);
                }));
            }
            else if (before is not null)
            {
                if (targetHandle is null || targetInfo is null) RecoveryConflict();
                var original = Validate(targetHandle!, target, wasDirectory, exactLeaf: true);
                Match(original, before.Identity);
                if (!wasDirectory && !MatchesRecoveryBytes(targetHandle!, target, original, before.Bytes!.Value, before.Sha256!)) RecoveryConflict();
                if (completed) RecoveryConflict();
                if (entry.After == WritebackEntryKind.Directory && created?.Identity is { } bygone)
                    directories.Add(relative, new(bygone, null));
                return;
            }

            if (targetHandle is null)
            {
                if (entry.After == WritebackEntryKind.Directory && created?.Identity is { } bygone)
                    directories.Add(relative, new(bygone, null));
                return;
            }
            if (created?.Identity is not { } createdIdentity || entry.After is null || Identity(targetInfo!.Value) != createdIdentity) RecoveryConflict();
            var expected = created!.Identity!;
            var isDirectory = entry.After == WritebackEntryKind.Directory;
            var info = Validate(targetHandle, target, isDirectory, exactLeaf: true);
            RejectNamedStreams(targetHandle, isDirectory);
            touched.Add(relative, targetHandle);
            if (isDirectory)
            {
                directories.Add(relative, new(expected, targetHandle));
                // Directory children are verified after all candidate objects have
                // been pinned, and again by empty-only kernel removal.
                actions.Add(new(relative, "remove_empty_directory", expected, () =>
                {
                    if (Identity(Validate(targetHandle, target, true, exactLeaf: true)) != expected) RecoveryConflict();
                    RejectNamedStreams(targetHandle, true);
                    RemoveByHandle(targetHandle);
                    targetHandle.Dispose();
                }));
            }
            else
            {
                if (candidate is null || info.Volume != retention.Info.Volume) RecoveryConflict();
                var isEmpty = !completed && MatchesRecoveryBytes(targetHandle, target, info, 0, EmptySha256);
                var bytes = isEmpty ? 0 : candidate!.Bytes;
                var digest = isEmpty ? EmptySha256 : candidate!.Sha256;
                if (!MatchesRecoveryBytes(targetHandle, target, info, bytes, digest)) RecoveryConflict();
                var displaced = $"recovery-object-{index:D2}.bin";
                actions.Add(new(relative, "retain_added_file", expected, () =>
                {
                    var actual = Validate(targetHandle, target, false, exactLeaf: true);
                    if (Identity(actual) != expected || !MatchesRecoveryBytes(targetHandle, target, actual, bytes, digest)) RecoveryConflict();
                    RejectNamedStreams(targetHandle, false);
                    WritebackNativeFiles.Move(targetHandle, retention.Handle, displaced);
                    if (Identity(Validate(targetHandle, Path.Combine(retention.Path, displaced), false, exactLeaf: true)) != expected) RecoveryConflict();
                }));
            }
        }

        private bool MatchesRecoveryBytes(SafeFileHandle file, string path, Native.FileInfo info, long size, string sha256)
        {
            if (Size(info) != size) return false;
            try { VerifyFileBytes(file, path, info, size, sha256, candidate: false); return true; }
            catch (WindowsIsolationException error) when (error.Code == "writeback_source_conflict") { return false; }
        }

        private static RecoveryMark? ReadRecoveryMarker(WorkspaceProjectionOwner owner, string stage, string kind, string field,
            int index, string claim, string digest, string relative)
        {
            var path = Path.Combine(stage, $"{kind}-{index:D2}.json");
            using var present = OpenForWriteback(path, 0x80u, 1u, allowMissing: true);
            if (present is null) return null;
            using var document = ParseWritebackJson(ReadPinnedWritebackFile(owner, path, 16 * 1024));
            var data = document.RootElement;
            var identity = data.GetProperty(field).GetString();
            if (data.EnumerateObject().Count() != 5 || data.GetProperty("claimId").GetString() != claim
                || data.GetProperty("inputPlanSha256").GetString() != digest || data.GetProperty("index").GetInt32() != index
                || data.GetProperty("relativePath").GetString() != relative || (identity is not null && !ValidRecoveryIdentity(identity)))
                RecoveryConflict();
            return new(identity);
        }

        private static bool ValidRecoveryIdentity(string value) => value.Length == 25 && value[8] == ':'
            && value.Remove(8, 1).All(c => c is >= '0' and <= '9' or >= 'A' and <= 'F');

        private static string RecoveryIdentity(WritebackFileIdentity value)
            => $"{uint.Parse(value.Device, CultureInfo.InvariantCulture):X8}:{ulong.Parse(value.Inode, CultureInfo.InvariantCulture):X16}";

        private static void MatchPreparedRecoveryPlan(JsonElement header, Dictionary<string, WritebackFileIdentity> directories,
            WritebackSourceSelection[] entries)
        {
            var savedDirectories = header.GetProperty("directories");
            if (savedDirectories.EnumerateObject().Count() != directories.Count) RecoveryConflict();
            foreach (var (name, identity) in directories)
                if (savedDirectories.GetProperty(name).GetString() != RecoveryIdentity(identity)) RecoveryConflict();
            var savedEntries = header.GetProperty("entries");
            for (var i = 0; i < entries.Length; i++)
            {
                var saved = savedEntries[i];
                var entry = entries[i];
                if (saved.EnumerateObject().Count() != 6 || saved.GetProperty("relativePath").GetString() != entry.RelativePath
                    || saved.GetProperty("before").Deserialize<WritebackSourceEntry>(WritebackHostJson) != entry.Before
                    || saved.GetProperty("after").Deserialize<WritebackEntryKind?>(WritebackHostJson) != entry.After
                    || saved.GetProperty("candidate").Deserialize<WritebackCandidateFile>(WritebackHostJson) != entry.Candidate
                    || saved.GetProperty("beforeImage").GetString() != (EditsFile(entry) ? BeforeName(i) : null)
                    || saved.GetProperty("originalObject").GetString() != (MovesOriginal(entry) ? OriginalName(i) : null))
                    RecoveryConflict();
            }
        }

        private static void ValidateRecoveryBudgets(WritebackSourceSelection entry, ref long before, ref long candidate)
        {
            if (entry.Before?.Bytes is { } size)
            {
                if (size > MaxBeforeBytes - before) RecoveryConflict();
                before += size;
            }
            if ((entry.After == WritebackEntryKind.File) != (entry.Candidate is not null)) RecoveryConflict();
            if (entry.Candidate is { } after)
            {
                if (after.Bytes < 0 || after.Bytes > MaxBeforeBytes - candidate || !IsSha256(after.Sha256)) RecoveryConflict();
                candidate += after.Bytes;
            }
        }

        private static void CheckRecoveryStage(string stage, WritebackSourceSelection[]? entries = null, bool externalRetention = false, bool reversingCommit = false)
        {
            var names = new HashSet<string>(StringComparer.Ordinal) { "owner.lock", "intent-plan.json", "prepared.json" };
            if (externalRetention) names.Add("retention.json");
            if (reversingCommit) names.Add("committed.json");
            if (entries is not null)
                for (var i = 0; i < entries.Length; i++)
                {
                    names.Add($"attempt-{i:D2}.json");
                    if (!EditsFile(entries[i]) && entries[i].After.HasValue) names.Add($"object-{i:D2}.json");
                    names.Add($"step-{i:D2}.json");
                    if (EditsFile(entries[i])) names.Add(BeforeName(i));
                    if (!externalRetention && MovesOriginal(entries[i])) names.Add(OriginalName(i));
                }
            var count = 0;
            foreach (var file in Directory.EnumerateFileSystemEntries(NativeLocalPath(stage)))
            {
                var name = Path.GetFileName(file);
                if (++count > MaxChanges * 6 + 8 || (entries is not null && !names.Contains(name)) || name.EndsWith(".pending", StringComparison.OrdinalIgnoreCase)
                    || name.StartsWith("recovery-", StringComparison.OrdinalIgnoreCase)
                    || name.Equals(ReversalDirectory, StringComparison.OrdinalIgnoreCase)
                    || (!reversingCommit && name.Equals("committed.json", StringComparison.OrdinalIgnoreCase))
                    || name.Equals("rolled_back.json", StringComparison.OrdinalIgnoreCase)
                    || name.Equals("recovery_required.json", StringComparison.OrdinalIgnoreCase)) RecoveryConflict();
            }
        }

        // FILE_STREAM_INFO describes streams of the already pinned object.
        // Any named stream or inability to enumerate keeps the object in place.
        private static void RejectNamedStreams(SafeFileHandle file, bool directory)
        {
            const int capacity = 4096;
            var buffer = Marshal.AllocHGlobal(capacity);
            try
            {
                if (!GetFileInformationByHandleEx(file, 7, buffer, capacity))
                {
                    if (directory && Marshal.GetLastWin32Error() == 38) return;
                    RecoveryConflict();
                }
                var next = Marshal.ReadInt32(buffer);
                var length = Marshal.ReadInt32(buffer, 4);
                if (next != 0 || length < 0 || length > capacity - 24 || length % 2 != 0
                    || (length != 0 && Marshal.PtrToStringUni(IntPtr.Add(buffer, 24), length / 2) != "::$DATA")) RecoveryConflict();
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int infoClass, IntPtr buffer, uint size);

        [System.Diagnostics.CodeAnalysis.DoesNotReturn]
        private static void RecoveryConflict() => throw new WindowsIsolationException("writeback_recovery_conflict");
    }
}
