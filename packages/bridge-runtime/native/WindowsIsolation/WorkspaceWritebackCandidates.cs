using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    public sealed partial class WritebackSourceGuard
    {
        private const long MaxCandidateBytes = 128L * 1024 * 1024;
        private readonly Dictionary<string, PinnedCandidate> candidates = new(StringComparer.Ordinal);
        private sealed record PinnedCandidate(SafeFileHandle Handle, string Path, Native.FileInfo Info, WritebackCandidateFile Expected);
        private (SafeFileHandle Handle, string Directory, Native.FileInfo Info)? pinnedReview;

        private void PinCandidates(WritebackCandidateLease? lease)
        {
            var files = new Dictionary<string, WritebackCandidateFile>(StringComparer.Ordinal);
            long total = 0;
            foreach (var entry in selections.Values)
            {
                if ((entry.After == WritebackEntryKind.File) != (entry.Candidate is not null)) Invalid();
                if (entry.Candidate is not { } file) continue;
                if (file.Bytes < 0 || file.Bytes > MaxCandidateBytes || !IsSha256(file.Sha256)) Invalid();
                if (files.TryGetValue(file.Sha256, out var existing))
                {
                    if (existing.Bytes != file.Bytes) Invalid();
                    continue;
                }
                if (file.Bytes > MaxCandidateBytes - total) Invalid();
                total += file.Bytes;
                files.Add(file.Sha256, file);
            }
            if (files.Count == 0 && lease is null && !transactionMode) return;
            if (lease is null || lease.Identity is null) { Invalid(); return; }
            var directory = Local(lease.Directory);
            var review = Path.GetDirectoryName(directory);
            if (review is null || !SafeRelative(directory[3..].Replace('\\', '/')) || directory != lease.Directory
                || Leaf(Portable(directory)) != "lease" || !IsRequestId(Path.GetFileName(review))
                || Path.GetFileName(Path.GetDirectoryName(review)) != "isolation" || Inside(directory, root) || Inside(root, directory)) Invalid();
            var blobDirectory = Path.Combine(directory, "review-blobs");
            try
            {
                CheckCancellation();
                pins.PinAncestor(review!);
                // Pin both directories against rename before opening a derived
                // hex-named child. No candidate entry may supply a path.
                var leaseHandle = Open(directory, true, true);
                pins.pins.Add(leaseHandle);
                var leaseInfo = Validate(leaseHandle, directory, true, exactLeaf: true);
                Match(leaseInfo, lease.Identity, candidate: true);
                pinnedReview = (leaseHandle, directory, leaseInfo);
                if (files.Count == 0) return;
                var blobHandle = Open(blobDirectory, true, true);
                pins.pins.Add(blobHandle);
                Validate(blobHandle, blobDirectory, true, exactLeaf: true);
                foreach (var file in files.Values)
                {
                    CheckCancellation();
                    var target = Path.Combine(blobDirectory, file.Sha256 + ".bin");
                    var handle = Open(target, false, false);
                    pins.pins.Add(handle);
                    var info = Validate(handle, target, false, exactLeaf: true);
                    if (Size(info) != file.Bytes) FileConflict(candidate: true);
                    VerifyFileBytes(handle, target, info, file.Bytes, file.Sha256, candidate: true);
                    candidates.Add(file.Sha256, new(handle, target, info, file));
                }
            }
            catch (WindowsIsolationException error) when (error.Code.StartsWith("projection_", StringComparison.Ordinal))
            {
                throw new WindowsIsolationException("writeback_candidate_conflict", error.NativeCode);
            }
        }

        /// <summary>Copies one approved default stream to private staging; discard the destination on any error.
        /// The caller owns flushing and publishing staging, and must never pass a live project file here.</summary>
        public void CopyCandidateToStaging(string relativePath, Stream staging)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (!selections.TryGetValue(relativePath, out var entry) || entry.Candidate is null
                || !candidates.TryGetValue(entry.Candidate.Sha256, out var pinned)) { Invalid(); return; }
            CheckCancellation();
            VerifyFileBytes(pinned.Handle, pinned.Path, pinned.Info, pinned.Expected.Bytes, pinned.Expected.Sha256, candidate: true, staging);
            CheckCancellation();
        }

        /// <summary>Copies the original default stream to private rollback staging; it does not capture file metadata.
        /// The caller must discard staging on failure and durably commit the transaction before mutating the project.</summary>
        public void CopyBeforeToStaging(string relativePath, Stream staging)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (!selections.TryGetValue(relativePath, out var entry) || entry.Before is not { Kind: WritebackEntryKind.File } before
                || !source.TryGetValue(relativePath, out var handle)) { Invalid(); return; }
            CheckCancellation();
            var target = Absolute(relativePath);
            var info = Validate(handle, target, false, exactLeaf: true);
            Match(info, before.Identity);
            if (before.Bytes != Size(info)) Conflict();
            VerifyFileBytes(handle, target, info, before.Bytes!.Value, before.Sha256!, candidate: false, staging);
            CheckCancellation();
        }

        private static bool IsRequestId(string id) => id.Length == 32 && id.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    }
}
