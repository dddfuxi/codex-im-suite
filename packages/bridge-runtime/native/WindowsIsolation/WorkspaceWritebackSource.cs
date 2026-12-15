using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public enum WritebackEntryKind { File = 1, Directory = 2 }
public sealed record WritebackFileIdentity(string Device, string Inode);
public sealed record WritebackSourceEntry(WritebackEntryKind Kind, WritebackFileIdentity Identity, long? Bytes = null, string? Sha256 = null);
public sealed record WritebackCandidateFile(long Bytes, string Sha256);
public sealed record WritebackCandidateLease(string Directory, WritebackFileIdentity Identity);
public sealed record WritebackSourceSelection(string RelativePath, WritebackSourceEntry? Before, WritebackEntryKind? After,
    WritebackCandidateFile? Candidate = null);

public sealed partial class WorkspaceProjectionOwner
{
    /// <summary>Owns source handles for a single, already authorized writeback plan.
    /// Preparation performs no writes. A missing leaf is an observation; the
    /// mutation phase must still use exclusive create and empty-only directory removal.
    /// This primitive does not grant authority or consume an approval.</summary>
    public sealed partial class WritebackSourceGuard : IDisposable
    {
        private const long MaxBeforeBytes = 128L * 1024 * 1024;
        private const int MaxChanges = 12, MaxDepth = 64;
        private static readonly Regex UnsafePart = new(@"[<>:""\\|?*\p{Cc}\p{Cf}]|[. ]$|^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])\s*(?:\.|$)",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
        private readonly WorkspaceProjectionOwner pins;
        private readonly Dictionary<string, SafeFileHandle> source = new(StringComparer.Ordinal);
        private readonly Dictionary<string, SafeFileHandle> restoredParents = new(StringComparer.Ordinal);
        private readonly Dictionary<string, WritebackSourceSelection> selections = new(StringComparer.Ordinal);
        private readonly HashSet<string> usedDirectories = new(StringComparer.Ordinal);
        private readonly string root;
        private readonly CancellationToken cancellation;
        private long beforeBytes;
        private bool disposed;
        private bool transactionMode;

        private WritebackSourceGuard(string root, CancellationToken cancellation)
        {
            this.root = root;
            this.cancellation = cancellation;
            pins = new(root, [], new(), cancellation);
        }

        public static WritebackSourceGuard Prepare(string projectRoot, IReadOnlyDictionary<string, WritebackFileIdentity> expectedDirectories,
            IReadOnlyList<WritebackSourceSelection> selections, CancellationToken cancellation = default)
            => PrepareCore(projectRoot, expectedDirectories, selections, candidateLease: null, verifyCandidates: false, cancellation);

        public static WritebackSourceGuard PrepareInputs(string projectRoot, IReadOnlyDictionary<string, WritebackFileIdentity> expectedDirectories,
            IReadOnlyList<WritebackSourceSelection> selections, WritebackCandidateLease? candidateLease, CancellationToken cancellation = default)
            => PrepareCore(projectRoot, expectedDirectories, selections, candidateLease, verifyCandidates: true, cancellation);

        public static WritebackSourceGuard PrepareTransaction(string projectRoot, IReadOnlyDictionary<string, WritebackFileIdentity> expectedDirectories,
            IReadOnlyList<WritebackSourceSelection> selections, WritebackCandidateLease reviewLease, CancellationToken cancellation = default)
            => PrepareCore(projectRoot, expectedDirectories, selections, reviewLease, verifyCandidates: true, cancellation, transactionMode: true);

        private static WritebackSourceGuard PrepareCore(string projectRoot, IReadOnlyDictionary<string, WritebackFileIdentity> expectedDirectories,
            IReadOnlyList<WritebackSourceSelection> selections, WritebackCandidateLease? candidateLease, bool verifyCandidates, CancellationToken cancellation,
            bool transactionMode = false)
        {
            if (!OperatingSystem.IsWindows()) throw new WindowsIsolationException("unsupported_platform");
            if (selections.Count is < 1 or > MaxChanges || expectedDirectories.Count is < 1 or > MaxChanges * MaxDepth + 1)
                throw new WindowsIsolationException("writeback_invalid_plan");
            var root = Local(projectRoot);
            if (Path.GetPathRoot(root) == root || Path.GetFullPath(projectRoot) != projectRoot
                || !SafeRelative(root[3..].Replace('\\', '/'))) throw new WindowsIsolationException("writeback_invalid_plan");
            if (transactionMode && candidateLease is null)
                throw new WindowsIsolationException("writeback_unsupported_selection");
            var guard = new WritebackSourceGuard(root, cancellation) { transactionMode = transactionMode };
            try
            {
                guard.Verify(expectedDirectories, selections);
                if (verifyCandidates) guard.PinCandidates(candidateLease);
                else if (guard.selections.Values.Any(entry => entry.Candidate is not null)) Invalid();
                return guard;
            }
            catch { guard.Dispose(); throw; }
        }

        private void Verify(IReadOnlyDictionary<string, WritebackFileIdentity> expectedDirectories, IReadOnlyList<WritebackSourceSelection> entries)
        {
            RegisterSelections(entries);
            VerifySourceTree(expectedDirectories, entries);
        }

        private void RegisterSelections(IReadOnlyList<WritebackSourceSelection> entries)
        {
            var unique = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var entry in entries)
            {
                if (!SafeRelative(entry.RelativePath) || !unique.Add(entry.RelativePath) || (entry.Before is null && entry.After is null)
                    || (entry.After.HasValue && !Enum.IsDefined(entry.After.Value))
                    || (entry.Before is { } before && (!Enum.IsDefined(before.Kind) || before.Identity is null
                        || (before.Kind == WritebackEntryKind.File ? before.Bytes is null or < 0 || !IsSha256(before.Sha256)
                            : before.Bytes.HasValue || before.Sha256 is not null)))) Invalid();
                selections.Add(entry.RelativePath, entry);
            }
        }

        private void VerifySourceTree(IReadOnlyDictionary<string, WritebackFileIdentity> expectedDirectories, IReadOnlyList<WritebackSourceSelection> entries)
        {
            CheckCancellation();
            pins.PinAncestor(Path.GetDirectoryName(root)!);
            PinDirectory("", expectedDirectories);
            foreach (var entry in entries.OrderBy(e => e.RelativePath.Count(c => c == '/')))
            {
                CheckCancellation();
                var parent = Parent(entry.RelativePath);
                if (HasNewAncestor(parent, entry.After))
                {
                    if (entry.Before is not null || entry.After is null) Invalid();
                    continue;
                }
                PinDirectory(parent, expectedDirectories);
                var target = Absolute(entry.RelativePath);
                if (entry.Before is null)
                {
                    using var occupied = OpenForWriteback(target, 0x80u, 7u, allowMissing: true);
                    if (occupied is not null) Conflict();
                }
                else if (entry.Before.Kind == WritebackEntryKind.Directory)
                {
                    if (entry.After == WritebackEntryKind.Directory) Invalid();
                    var handle = PinDirectory(entry.RelativePath, expectedDirectories);
                    Match(Validate(handle, target, true, exactLeaf: true), entry.Before.Identity);
                }
                else
                {
                    var handle = PinTarget(entry.RelativePath, target, directory: false);
                    VerifyFile(handle, target, entry.Before);
                }
            }

            // An unchanged or unprojected child of a directory being removed
            // has no explicit before-image in the batch, so it blocks the batch.
            foreach (var entry in entries.Where(e => e.Before?.Kind == WritebackEntryKind.Directory))
            {
                CheckCancellation();
                var names = entries.Where(child => child.Before is not null && Parent(child.RelativePath) == entry.RelativePath
                    && child.After is null).Select(child => Leaf(child.RelativePath)).ToHashSet(StringComparer.Ordinal);
                var target = Absolute(entry.RelativePath);
                foreach (var file in Directory.EnumerateFileSystemEntries(NativeLocalPath(target)))
                {
                    CheckCancellation();
                    if (!names.Remove(Path.GetFileName(file))) Conflict();
                }
                if (names.Count != 0) Conflict();
                Validate(source[entry.RelativePath], target, true, exactLeaf: true);
            }
            if (expectedDirectories.Keys.Any(key => !usedDirectories.Contains(key))) Invalid();
        }

        private SafeFileHandle PinDirectory(string relative, IReadOnlyDictionary<string, WritebackFileIdentity> expected)
        {
            if (source.TryGetValue(relative, out var already)) return already;
            if (relative.Length != 0) PinDirectory(Parent(relative), expected);
            CheckCancellation();
            var target = Absolute(relative);
            var destructive = selections.TryGetValue(relative, out var selection) && selection.Before?.Kind == WritebackEntryKind.Directory;
            if (!destructive && !expected.ContainsKey(relative)) Invalid();
            if (destructive && expected.TryGetValue(relative, out var identity) && identity != selection!.Before!.Identity) Invalid();
            var handle = destructive ? PinTarget(relative, target, directory: true) : Retain(relative, Open(target, true, true));
            var actual = Validate(handle, target, true, exactLeaf: relative.Length != 0);
            if (destructive) Match(actual, selection!.Before!.Identity);
            if (expected.TryGetValue(relative, out var ancestorIdentity))
            {
                Match(actual, ancestorIdentity);
                usedDirectories.Add(relative);
            }
            return handle;
        }

        private SafeFileHandle PinTarget(string relative, string target, bool directory)
        {
            // DELETE reserves the ability to move the very object we inspected.
            // Read sharing only: block concurrent data writes and name replacement.
            var edit = transactionMode && !directory && selections[relative].After == WritebackEntryKind.File;
            var access = (journalVerificationOnly ? 0x80u : 0x00010080u) | (directory ? 0x20u : 0x80000000u) | (edit ? 0x40000000u : 0u);
            return Retain(relative, OpenForWriteback(target, access, 1u)!);
        }

        private SafeFileHandle Retain(string relative, SafeFileHandle handle)
        {
            pins.pins.Add(handle);
            source.Add(relative, handle);
            return handle;
        }

        private void VerifyFile(SafeFileHandle handle, string target, WritebackSourceEntry expected)
        {
            var actual = Validate(handle, target, false, exactLeaf: true);
            Match(actual, expected.Identity);
            var bytes = Size(actual);
            if (bytes < 0 || bytes != expected.Bytes || bytes > MaxBeforeBytes - beforeBytes) Conflict();
            beforeBytes += bytes;
            VerifyFileBytes(handle, target, actual, bytes, expected.Sha256!, candidate: false);
        }

        private void VerifyFileBytes(SafeFileHandle handle, string target, Native.FileInfo initial, long bytes, string expectedSha256,
            bool candidate, Stream? staging = null, bool observeCancellation = true)
        {
            using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
            var buffer = new byte[64 * 1024];
            for (long offset = 0; offset < bytes;)
            {
                if (observeCancellation) CheckCancellation();
                var count = RandomAccess.Read(handle, buffer.AsSpan(0, (int)Math.Min(buffer.Length, bytes - offset)), offset);
                if (count == 0) FileConflict(candidate);
                hash.AppendData(buffer.AsSpan(0, count));
                staging?.Write(buffer.AsSpan(0, count));
                offset += count;
            }
            var final = Validate(handle, target, false, exactLeaf: true);
            if (Identity(initial) != Identity(final) || bytes != Size(final) || initial.WriteTime != final.WriteTime
                || !Convert.ToHexString(hash.GetHashAndReset()).Equals(expectedSha256, StringComparison.OrdinalIgnoreCase)) FileConflict(candidate);
        }

        private bool HasNewAncestor(string parent, WritebackEntryKind? after)
        {
            var virtualParent = false;
            for (; parent.Length != 0; parent = Parent(parent))
                if (selections.TryGetValue(parent, out var entry))
                {
                    if (entry.After != WritebackEntryKind.Directory && (after is not null || entry.Before?.Kind != WritebackEntryKind.Directory)) Invalid();
                    if (entry.After == WritebackEntryKind.Directory && entry.Before?.Kind != WritebackEntryKind.Directory) virtualParent = true;
                }
            return virtualParent;
        }

        private static SafeFileHandle? OpenForWriteback(string target, uint access, uint share, bool allowMissing = false)
        {
            var handle = Native.CreateFileW(NativeLocalPath(target), access, share, IntPtr.Zero, 3, 0x02200000u, IntPtr.Zero);
            if (!handle.IsInvalid) return handle;
            var error = Marshal.GetLastWin32Error();
            handle.Dispose();
            if (allowMissing && error == 2) return null;
            throw new WindowsIsolationException("writeback_source_conflict", error);
        }

        private static void Match(Native.FileInfo info, WritebackFileIdentity expected, bool candidate = false)
        {
            var index = ((ulong)info.IndexHigh << 32) | info.IndexLow;
            if (expected.Device != info.Volume.ToString(CultureInfo.InvariantCulture)
                || expected.Inode != index.ToString(CultureInfo.InvariantCulture)) FileConflict(candidate);
        }

        private static bool IsSha256(string? hash) => hash?.Length == 64 && hash.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
        private static bool SafeRelative(string path) => path.Length is > 0 and <= 4096 && path.Split('/') is { Length: <= MaxDepth } parts
            && parts.All(p => p.Length is > 0 and <= 255 && p is not ("." or "..") && !UnsafePart.IsMatch(p)
                && !IsProtectedBasename(p) && !p.Equals(".git", StringComparison.OrdinalIgnoreCase)
                && !p.Equals(".hg", StringComparison.OrdinalIgnoreCase) && !p.Equals(".svn", StringComparison.OrdinalIgnoreCase));
        private static string Parent(string value) => value.LastIndexOf('/') is var index && index >= 0 ? value[..index] : "";
        private static string Leaf(string value) => value[(value.LastIndexOf('/') + 1)..];
        private static long Size(Native.FileInfo info) => ((long)info.SizeHigh << 32) | info.SizeLow;
        private string Absolute(string relative) => relative.Length == 0 ? root : Path.Combine(root, relative.Replace('/', '\\'));
        private void CheckCancellation() { if (cancellation.IsCancellationRequested) throw new WindowsIsolationException("writeback_cancelled"); }
        private static void Invalid() => throw new WindowsIsolationException("writeback_invalid_plan");
        private static void Conflict() => throw new WindowsIsolationException("writeback_source_conflict");
        private SafeFileHandle PinRestoredParent(string relative, SafeFileHandle originalHandle, string expectedIdentity)
        {
            var target = Absolute(relative);
            var directoryWasSelected = selections.TryGetValue(relative, out var selection) && selection.Before?.Kind == WritebackEntryKind.Directory;
            var parent = restoredParents.GetValueOrDefault(relative) ?? originalHandle;
            if (Identity(Validate(parent, target, true, exactLeaf: relative.Length != 0)) != expectedIdentity) Conflict();
            if (!directoryWasSelected || restoredParents.ContainsKey(relative)) return parent;

            // Windows denies rename into a directory held with DELETE access.
            // Drop that access only after the original directory is back at its
            // source. Re-pin without sharing DELETE and prove the same identity
            // before issuing any handle-relative child mutation.
            parent.Dispose();
            var reopened = Open(target, directory: true, ancestor: true);
            pins.pins.Add(reopened);
            if (Identity(Validate(reopened, target, true, exactLeaf: true)) != expectedIdentity) Conflict();
            restoredParents.Add(relative, reopened);
            return reopened;
        }
        private static bool HasDirectoryChildren(SafeFileHandle handle, string directory, WritebackFileIdentity expected)
        {
            Match(Validate(handle, directory, true, exactLeaf: true), expected);
            var hasChildren = Directory.EnumerateFileSystemEntries(NativeLocalPath(directory)).Any();
            Match(Validate(handle, directory, true, exactLeaf: true), expected);
            return hasChildren;
        }
        private static void FileConflict(bool candidate) => throw new WindowsIsolationException(candidate ? "writeback_candidate_conflict" : "writeback_source_conflict");
        public void Dispose() { if (disposed) return; disposed = true; pins.Dispose(); source.Clear(); candidates.Clear(); }
    }
}
