using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    private sealed record ReviewEntry(string Kind, long? Bytes = null, string? Sha256 = null);
    private sealed record ReviewChange(int MountIndex, string RelativePath, ReviewEntry? Before, ReviewEntry? After);
    private const long ReviewBlobBudget = 128L * 1024 * 1024;
    private const int ReviewChangeLimit = 2048;

    // Runs only after the Job and its AppContainer profile are gone. Open and
    // hash the ordinary file stream under pinned parents. No source bytes are
    // reopened. The candidate data lives beside, never inside, the projection.
    internal string SaveChangeReview(string lease, string requestId, CancellationToken token)
    {
        using var pins = new WorkspaceProjectionOwner(root, [], limits, token);
        pins.PinAncestor(lease);
        using var projection = Open(root, true, false);
        if (Identity(Validate(projection, root, true)) != preparedRootIdentity)
            throw new WindowsIsolationException("change_review_unsafe_path");
        var blobs = Path.Combine(lease, "review-blobs");
        if (!Native.CreateDirectoryW(NativeLocalPath(blobs), IntPtr.Zero))
            throw new WindowsIsolationException("change_review_failed");
        pins.PinDirectory(blobs);
        var changes = new List<ReviewChange>();
        var stored = new HashSet<string>(StringComparer.Ordinal);
        var buffer = new byte[64 * 1024];
        var strictUtf8 = new UTF8Encoding(false, true);
        long scanned = 0, staged = 0;
        for (var index = 0; index < Snapshot.Mounts.Count; index++)
        {
            var mount = Snapshot.Mounts[index];
            if (mount.ReadOnly) continue;
            var prefix = Path.GetRelativePath(root, mount.ProjectionDirectory) + Path.DirectorySeparatorChar;
            var baseline = new Dictionary<string, (string Path, ReviewEntry Entry)>(StringComparer.OrdinalIgnoreCase);
            foreach (var dir in Snapshot.Directories.Where(d => d.StartsWith(prefix, StringComparison.Ordinal)))
                baseline.Add(Portable(dir[prefix.Length..]), (Portable(dir[prefix.Length..]), new("directory")));
            foreach (var file in Snapshot.Files.Where(f => f.RelativePath.StartsWith(prefix, StringComparison.Ordinal)))
                baseline.Add(Portable(file.RelativePath[prefix.Length..]),
                    (Portable(file.RelativePath[prefix.Length..]), new("file", file.Bytes, file.Sha256)));
            var visited = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            Walk(mount.ProjectionDirectory, "", 0);
            foreach (var (_, missing) in baseline)
                if (!visited.Contains(missing.Path)) Add(missing.Path, missing.Entry, null);

            void Add(string relative, ReviewEntry? before, ReviewEntry? after)
            {
                if (changes.Count >= ReviewChangeLimit) throw new WindowsIsolationException("change_review_limit");
                changes.Add(new(index, relative, before, after));
            }

            void Walk(string directory, string relative, int depth)
            {
                pins.CheckCancellation();
                if (depth > limits.MaxDepth) throw new WindowsIsolationException("change_review_limit");
                using var directoryHandle = Open(directory, true, false);
                Validate(directoryHandle, directory, true);
                foreach (var child in Directory.EnumerateFileSystemEntries(directory))
                {
                    pins.CheckCancellation(); pins.CountEntry();
                    var name = Path.GetFileName(child);
                    _ = strictUtf8.GetByteCount(name);
                    var relativeChild = relative.Length == 0 ? name : relative + "/" + name;
                    if (relativeChild.Length > 1024 || name.EndsWith('.') || name.EndsWith(' ')
                        || name.Any(c => char.IsControl(c) || c is ':' or '\\' or '/')
                        || IsProtectedBasename(name) || denied.Any(d => Inside(Path.Combine(mount.SourceDirectory, relativeChild.Replace('/', '\\')), d))
                        || !visited.Add(relativeChild))
                        throw new WindowsIsolationException("change_review_unsafe_path");
                    var known = baseline.TryGetValue(relativeChild, out var initial);
                    // A case-only rename cannot be safely represented as a simple
                    // replacement on a case-insensitive project. Keep the copy.
                    if (known && initial.Path != relativeChild) throw new WindowsIsolationException("change_review_unsafe_path");
                    var attributes = File.GetAttributes(child);
                    if ((attributes & FileAttributes.ReparsePoint) != 0) throw new WindowsIsolationException("change_review_unsafe_path");
                    if ((attributes & FileAttributes.Directory) != 0)
                    {
                        var after = new ReviewEntry("directory");
                        if (initial.Entry != after) Add(relativeChild, initial.Entry, after);
                        Walk(child, relativeChild, depth + 1);
                        continue;
                    }
                    using var handle = Open(child, false, false);
                    var original = Validate(handle, child, false);
                    var size = ((long)original.SizeHigh << 32) | original.SizeLow;
                    if (size < 0 || size > limits.MaxFileBytes || size > limits.MaxBytes - scanned)
                        throw new WindowsIsolationException("change_review_limit");
                    scanned += size;
                    using var stream = new FileStream(handle, FileAccess.Read, 1);
                    using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                    long readTotal = 0;
                    for (int read; (read = stream.Read(buffer)) != 0;)
                    {
                        pins.CheckCancellation(); readTotal += read;
                        if (readTotal > size) throw new WindowsIsolationException("change_review_failed");
                        hash.AppendData(buffer, 0, read);
                    }
                    if (readTotal != size) throw new WindowsIsolationException("change_review_failed");
                    var sha = Convert.ToHexString(hash.GetHashAndReset()).ToLowerInvariant();
                    var final = new ReviewEntry("file", size, sha);
                    if (final == initial.Entry) continue;
                    Add(relativeChild, initial.Entry, final);
                    if (!stored.Add(sha)) continue;
                    if (size > ReviewBlobBudget - staged) throw new WindowsIsolationException("change_review_limit");
                    staged += size;
                    var blob = Path.Combine(blobs, sha + ".bin");
                    using var output = new FileStream(blob, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1);
                    stream.Position = 0; readTotal = 0;
                    for (int read; (read = stream.Read(buffer)) != 0;)
                    {
                        pins.CheckCancellation(); readTotal += read;
                        if (readTotal > size) throw new WindowsIsolationException("change_review_failed");
                        output.Write(buffer, 0, read); hash.AppendData(buffer, 0, read);
                    }
                    if (readTotal != size || !Convert.ToHexString(hash.GetHashAndReset()).Equals(sha, StringComparison.OrdinalIgnoreCase))
                        throw new WindowsIsolationException("change_review_failed");
                    output.Flush(flushToDisk: true);
                }
            }
        }
        pins.CheckCancellation();
        var payload = JsonSerializer.SerializeToUtf8Bytes(new
        {
            schema = "cti-workspace-change-review/v1", requestId, projectionSha256 = Snapshot.Sha256,
            changes = changes.OrderBy(c => c.MountIndex).ThenBy(c => c.RelativePath, StringComparer.Ordinal),
        }, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
        if (payload.Length > 4 * 1024 * 1024) throw new WindowsIsolationException("change_review_limit");
        using var receipt = new FileStream(Path.Combine(lease, "review-owner.json"), FileMode.CreateNew, FileAccess.Write, FileShare.None);
        receipt.Write(payload);
        receipt.Flush(flushToDisk: true);
        return Convert.ToHexString(SHA256.HashData(payload)).ToLowerInvariant();
    }

    private static string Portable(string path) => path.Replace('\\', '/');
}
