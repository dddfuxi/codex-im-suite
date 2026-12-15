using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed record WritebackTransactionResult(string ClaimId, string Status, int Completed, string? Failure, int? NativeError = null);

public sealed partial class WorkspaceProjectionOwner
{
    public sealed partial class WritebackSourceGuard
    {
        private static readonly JsonSerializerOptions WritebackJson = new()
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            Converters = { new JsonStringEnumConverter<WritebackEntryKind>(JsonNamingPolicy.CamelCase) },
        };
        private int transactionStarted;
        private sealed record FileBackup(SafeFileHandle Handle, string Path, Native.FileInfo Info);
        private sealed record WritebackRetention(SafeFileHandle Handle, string Path, Native.FileInfo Info);
        private static bool RequiresRetention(WritebackSourceSelection entry) => MovesOriginal(entry)
            || (entry.Before is null && entry.After == WritebackEntryKind.File);
        private static string RetentionLeaf(string claimId) => WritebackRetentionPrefix + claimId;

        /// <summary>Transaction engine; callers must already hold an authenticated, durable one-shot claim.
        /// An unfinished prepared journal is recovery evidence and must not cause a replay.</summary>
        public WritebackTransactionResult ApplyTransaction(string claimId, string inputPlanSha256, long applyBeforeUnixMs)
            => ApplyTransaction(claimId, inputPlanSha256, applyBeforeUnixMs, null);

        internal WritebackTransactionResult ApplyTransaction(string claimId, string inputPlanSha256, long applyBeforeUnixMs,
            byte[]? authorizedPlan, Action<string, int>? checkpoint = null)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (!transactionMode || pinnedReview is null || !IsRequestId(claimId) || !IsSha256(inputPlanSha256)
                || Interlocked.Exchange(ref transactionStarted, 1) != 0) throw new WindowsIsolationException("writeback_invalid_claim");
            if (authorizedPlan is not null && (authorizedPlan.Length is 0 or > 256 * 1024
                || !Convert.ToHexString(SHA256.HashData(authorizedPlan)).Equals(inputPlanSha256, StringComparison.OrdinalIgnoreCase)))
                throw new WindowsIsolationException("writeback_invalid_claim");
            var review = pinnedReview.Value;
            CheckDeadline(applyBeforeUnixMs);
            var project = Validate(source[""], root, true);
            var ordered = OrderWritebackEntries(selections.Values);
            var retentionLeaf = project.Volume != review.Info.Volume && ordered.Any(RequiresRetention) ? RetentionLeaf(claimId) : null;
            if (retentionLeaf is not null && authorizedPlan is null)
                throw new WindowsIsolationException("writeback_cross_volume_backup_unavailable");

            Validate(review.Handle, review.Directory, true, exactLeaf: true);
            var stageName = "writeback-" + claimId;
            var stagePath = Path.Combine(review.Directory, stageName);
            using var staging = WritebackNativeFiles.Create(review.Handle, stageName, directory: true, reserveDelete: false);
            var stageInfo = Validate(staging, stagePath, true, exactLeaf: true);
            var retainedObjects = new WritebackRetention(staging, stagePath, stageInfo);
            // Keep a kernel-owned exclusive handle. The file remains as evidence;
            // process termination releases ownership without deleting evidence.
            using var owner = WritebackNativeFiles.Create(staging, "owner.lock", directory: false, reserveDelete: false, exclusive: true);
            var held = new List<SafeFileHandle>();
            var backups = new Dictionary<int, FileBackup>();
            try
            {
                // A durable before-image is required before the first project mutation.
                for (var i = 0; i < ordered.Length; i++)
                {
                    var entry = ordered[i];
                    if (!EditsFile(entry)) continue;
                    var name = BeforeName(i);
                    var backupFile = WritebackNativeFiles.Create(staging, name, directory: false);
                    held.Add(backupFile);
                    var backupPath = Path.Combine(stagePath, name);
                    Validate(backupFile, backupPath, false, exactLeaf: true);
                    WriteData(backupFile, entry.Before!.Bytes!.Value, stream => CopyBeforeToStaging(entry.RelativePath, stream));
                    var info = Validate(backupFile, backupPath, false, exactLeaf: true);
                    VerifyFileBytes(backupFile, backupPath, info, entry.Before.Bytes.Value, entry.Before.Sha256!, candidate: false);
                    backups.Add(i, new(backupFile, backupPath, info));
                }
                CheckDeadline(applyBeforeUnixMs);
                if (authorizedPlan is not null) SaveMarkerBytes(staging, "intent-plan.json", authorizedPlan);
                SaveMarker(staging, "prepared.json", new
                {
                    schema = authorizedPlan is null ? "cti-workspace-writeback/v1" : "cti-workspace-writeback/v2",
                    claimId, inputPlanSha256, applyBeforeUnixMs, projectRoot = root,
                    projectIdentity = Identity(project), retentionLeaf,
                    directories = usedDirectories.Order(StringComparer.Ordinal).ToDictionary(key => key,
                        key => Identity(Validate(source[key], Absolute(key), true, exactLeaf: key.Length != 0)), StringComparer.Ordinal),
                    entries = ordered.Select((entry, i) => new { entry.RelativePath, entry.Before, entry.After, entry.Candidate,
                        beforeImage = backups.ContainsKey(i) ? BeforeName(i) : null, originalObject = MovesOriginal(entry) ? OriginalName(i) : null }),
                });
                checkpoint?.Invoke("prepared", -1);

                var undo = new List<Action>();
                var createdDirectories = new Dictionary<string, SafeFileHandle>(StringComparer.Ordinal);
                var completed = 0;
                try
                {
                    CheckDeadline(applyBeforeUnixMs);
                    if (retentionLeaf is not null)
                    {
                        var retainPath = Path.Combine(root, retentionLeaf);
                        var vault = WritebackNativeFiles.Create(source[""], retentionLeaf, directory: true, reserveDelete: false);
                        held.Add(vault);
                        var info = Validate(vault, retainPath, true, exactLeaf: true);
                        if (info.Volume != project.Volume) Conflict();
                        SaveMarker(staging, "retention.json", new { claimId, inputPlanSha256, retentionLeaf, identity = Identity(info) });
                        retainedObjects = new(vault, retainPath, info);
                    }
                    for (var i = 0; i < ordered.Length; i++)
                    {
                        CheckCancellation();
                        var entry = ordered[i];
                        var target = Absolute(entry.RelativePath);
                        var parentName = Parent(entry.RelativePath);
                        var parent = createdDirectories.GetValueOrDefault(parentName) ?? source[parentName];
                        var parentIdentity = Identity(Validate(parent, Absolute(parentName), true, exactLeaf: parentName.Length != 0));
                        SaveMarker(staging, $"attempt-{i:D2}.json", new { claimId, inputPlanSha256, index = i, entry.RelativePath, parentIdentity });
                        checkpoint?.Invoke("attempt", i);
                        if (i == 0) CheckDeadline(applyBeforeUnixMs);
                        string? afterIdentity = null;
                        if (EditsFile(entry))
                        {
                            var handle = source[entry.RelativePath];
                            var initial = Validate(handle, target, false, exactLeaf: true);
                            Match(initial, entry.Before!.Identity);
                            var backup = backups[i];
                            undo.Add(() => RestoreData(handle, target, entry.Before, initial, backup));
                            afterIdentity = WriteNewData(handle, target, entry);
                        }
                        else
                        {
                            if (MovesOriginal(entry))
                            {
                                var handle = source[entry.RelativePath];
                                var before = entry.Before!;
                                var wasDirectory = before.Kind == WritebackEntryKind.Directory;
                                Match(Validate(handle, target, wasDirectory, exactLeaf: true), before.Identity);
                                if (wasDirectory && HasDirectoryChildren(handle, target, before.Identity)) Conflict();
                                var originalName = OriginalName(i);
                                var retained = Path.Combine(retainedObjects.Path, originalName);
                                Validate(retainedObjects.Handle, retainedObjects.Path, true, exactLeaf: true);
                                WritebackNativeFiles.Move(handle, retainedObjects.Handle, originalName);
                                undo.Add(() =>
                                {
                                    var pinnedParent = PinRestoredParent(parentName, parent, parentIdentity);
                                    Match(Validate(handle, retained, wasDirectory, exactLeaf: true), before.Identity);
                                    WritebackNativeFiles.Move(handle, pinnedParent, Leaf(entry.RelativePath));
                                    Match(Validate(handle, target, wasDirectory, exactLeaf: true), before.Identity);
                                });
                                Match(Validate(handle, retained, wasDirectory, exactLeaf: true), before.Identity);
                                // A child created between the empty check and the rename is retained and rolled back with its directory.
                                if (wasDirectory && HasDirectoryChildren(handle, retained, before.Identity)) Conflict();
                                checkpoint?.Invoke("moved", i);
                            }
                            if (entry.After.HasValue)
                            {
                                var isDirectory = entry.After == WritebackEntryKind.Directory;
                                var added = WritebackNativeFiles.Create(parent, Leaf(entry.RelativePath), isDirectory);
                                held.Add(added);
                                undo.Add(() =>
                                {
                                    Validate(added, target, isDirectory, exactLeaf: true);
                                    RemoveByHandle(added); // exact object; directories must be empty
                                    added.Dispose();
                                });
                                var createdIdentity = Identity(Validate(added, target, isDirectory, exactLeaf: true));
                                SaveMarker(staging, $"object-{i:D2}.json", new { claimId, inputPlanSha256, index = i, entry.RelativePath, createdIdentity });
                                checkpoint?.Invoke("created", i);
                                if (isDirectory)
                                {
                                    afterIdentity = createdIdentity;
                                    createdDirectories.Add(entry.RelativePath, added);
                                }
                                else afterIdentity = WriteNewData(added, target, entry);
                            }
                        }
                        checkpoint?.Invoke("before_step", i);
                        SaveMarker(staging, $"step-{i:D2}.json", new { claimId, inputPlanSha256, index = i, entry.RelativePath, afterIdentity });
                        completed++;
                        checkpoint?.Invoke("step", i);
                    }
                    CheckCancellation();
                }
                catch (Exception error)
                {
                    var restored = true;
                    for (var i = undo.Count - 1; i >= 0; i--)
                    {
                        try { undo[i](); }
                        catch { restored = false; }
                    }
                    return Finish(staging, claimId, inputPlanSha256, restored ? "rolled_back" : "recovery_required", completed, FailureCode(error),
                        error is WindowsIsolationException { NativeCode: not 0 } native ? native.NativeCode : null);
                }
                return Finish(staging, claimId, inputPlanSha256, "committed", completed, null);
            }
            finally { for (var i = held.Count - 1; i >= 0; i--) held[i].Dispose(); }
        }

        private string WriteNewData(SafeFileHandle handle, string path, WritebackSourceSelection entry)
        {
            var candidate = entry.Candidate!;
            WriteData(handle, candidate.Bytes, stream => CopyCandidateToStaging(entry.RelativePath, stream));
            var info = Validate(handle, path, false, exactLeaf: true);
            VerifyFileBytes(handle, path, info, candidate.Bytes, candidate.Sha256, candidate: false);
            return Identity(info);
        }

        private void RestoreData(SafeFileHandle handle, string path, WritebackSourceEntry before, Native.FileInfo initial, FileBackup backup)
        {
            Match(Validate(handle, path, false, exactLeaf: true), before.Identity);
            var bytes = before.Bytes!.Value;
            VerifyFileBytes(backup.Handle, backup.Path, backup.Info, bytes, before.Sha256!, candidate: false, observeCancellation: false);
            WriteData(handle, bytes, stream => VerifyFileBytes(backup.Handle, backup.Path, backup.Info, bytes, before.Sha256!, candidate: false,
                staging: stream, observeCancellation: false));
            var info = Validate(handle, path, false, exactLeaf: true);
            if (Identity(initial) != Identity(info)) Conflict();
            VerifyFileBytes(handle, path, info, bytes, before.Sha256!, candidate: false, observeCancellation: false);
        }

        private static void WriteData(SafeFileHandle handle, long bytes, Action<Stream> copy)
        {
            using var borrowed = new SafeFileHandle(handle.DangerousGetHandle(), ownsHandle: false);
            using var stream = new FileStream(borrowed, FileAccess.Write, 64 * 1024, isAsync: false);
            stream.Position = 0;
            copy(stream);
            stream.SetLength(bytes);
            stream.Flush(flushToDisk: true);
            GC.KeepAlive(handle);
        }

        private static void SaveMarker(SafeFileHandle staging, string name, object value, Action? beforePublish = null)
            => SaveMarkerBytes(staging, name, JsonSerializer.SerializeToUtf8Bytes(value, WritebackJson), beforePublish);

        private static void SaveMarkerBytes(SafeFileHandle staging, string name, byte[] bytes, Action? beforePublish = null)
        {
            using var handle = StageMarkerBytes(staging, name, bytes);
            beforePublish?.Invoke();
            WritebackNativeFiles.Move(handle, staging, name);
        }

        private static SafeFileHandle StageMarkerBytes(SafeFileHandle staging, string name, byte[] bytes)
        {
            // Never expose a partially written JSON file as a committed marker.
            var handle = WritebackNativeFiles.Create(staging, name + ".pending", directory: false);
            try
            {
                WriteData(handle, bytes.Length, stream => stream.Write(bytes));
                return handle;
            }
            catch { handle.Dispose(); throw; }
        }

        private static WritebackTransactionResult Finish(SafeFileHandle staging, string claimId, string plan, string status, int completed, string? code, int? nativeError = null)
        {
            try
            {
                var result = new WritebackTransactionResult(claimId, status, completed, code, nativeError);
                SaveMarker(staging, status + ".json", new { schema = "cti-workspace-writeback-result/v1", inputPlanSha256 = plan, result });
                return result;
            }
            catch { return new(claimId, "recovery_required", completed, "writeback_terminal_receipt_failed"); }
        }

        private void CheckDeadline(long deadline)
        {
            CheckCancellation();
            if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() >= deadline) throw new WindowsIsolationException("writeback_claim_expired");
        }
        private static bool EditsFile(WritebackSourceSelection entry) => entry.Before?.Kind == WritebackEntryKind.File && entry.After == WritebackEntryKind.File;
        private static bool MovesOriginal(WritebackSourceSelection entry) => entry.Before is not null && entry.Before.Kind != entry.After;
        private static WritebackSourceSelection[] OrderWritebackEntries(IEnumerable<WritebackSourceSelection> entries)
        {
            var items = entries.ToArray();
            var removedDirectories = items.Where(entry => entry.Before?.Kind == WritebackEntryKind.Directory)
                .Select(entry => entry.RelativePath).ToArray();
            bool InDestructiveTree(WritebackSourceSelection entry) => removedDirectories.Any(root =>
                entry.RelativePath == root || entry.RelativePath.StartsWith(root + "/", StringComparison.Ordinal));
            // Detach destructive trees from leaves to root. Other entries keep their historical, parent-first order.
            return items.OrderBy(entry => InDestructiveTree(entry) ? 0 : 1)
                .ThenBy(entry => (InDestructiveTree(entry) ? -1 : 1) * entry.RelativePath.Count(c => c == '/'))
                .ThenBy(entry => entry.RelativePath, StringComparer.Ordinal).ToArray();
        }
        private static string BeforeName(int index) => $"before-{index:D2}.bin";
        private static string OriginalName(int index) => $"original-{index:D2}.bin";
        private static string FailureCode(Exception error) => error is WindowsIsolationException isolation ? isolation.Code : "writeback_io_failed";
    }
}
