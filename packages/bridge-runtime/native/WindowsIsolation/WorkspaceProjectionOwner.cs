using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed record ProjectionMount(string SourceDirectory, bool ReadOnly);
public sealed record ProjectionToolFile(string SourcePath, string RelativePath, string ExpectedSha256);
public sealed record ProjectionToolDirectory(string SourcePath, string RelativePath, string ExpectedEntriesSha256);
public sealed record ProjectionLimits(int MaxEntries = 10_000, long MaxBytes = 512L * 1024 * 1024,
    long MaxFileBytes = 128L * 1024 * 1024, int MaxDepth = 64);
public sealed record ProjectionMapping(string SourceDirectory, string ProjectionDirectory, bool ReadOnly);
public sealed record ProjectionFile(string RelativePath, long Bytes, string Sha256, string SourceIdentity, string ProjectionIdentity);
public sealed record ProjectionSnapshot(string ProjectionDirectory, IReadOnlyList<ProjectionMapping> Mounts,
    IReadOnlyList<string> Directories, IReadOnlyList<ProjectionFile> Files, long TotalBytes, string Sha256);
public sealed record ProjectionGrantProgress(string RelativePath, int Completed, int Total);

/// <summary>
/// Trusted owner primitive, never a model-facing filesystem API. Copy first,
/// then grant only independent children of a new empty projection. Setup
/// never changes source ACLs, writes back, or falls back to unrestricted execution.
/// The caller must supply mounts from the current TurnWorkspacePlan and tool
/// bytes pinned by the Runtime, and keep the lease/ledger private.
/// </summary>
public sealed partial class WorkspaceProjectionOwner : IDisposable
{
    private const string WritebackRetentionPrefix = ".cti-writeback-retained-";
    private static bool IsProtectedBasename(string name) => ProtectedBasenames.Contains(name)
        || name.StartsWith(WritebackRetentionPrefix, StringComparison.OrdinalIgnoreCase);
    // Mirror of contracts/windows-isolation WORKSPACE_PROTECTED_BASENAMES.
    // Applied before inspecting/copying children, including nested directories.
    private static readonly HashSet<string> ProtectedBasenames = new(StringComparer.OrdinalIgnoreCase)
    {
        ".env", ".env.local", ".env.production", "auth.json", "config.env", "credentials.json", "mcp-credentials",
    };
    private readonly List<IDisposable> pins = [];
    private readonly List<(string Path, FileSystemRights Rights)> grants = [];
    private readonly List<ProjectionMapping> mappings = [];
    private readonly List<ProjectionFile> files = [];
    private readonly List<string> projectedDirectories = [];
    private readonly Dictionary<string, SafeFileHandle> directories = new(StringComparer.OrdinalIgnoreCase);
    private readonly ProjectionLimits limits;
    private readonly CancellationToken cancellation;
    private readonly string root;
    private readonly string[] denied;
    private int entries;
    private long totalBytes;
    private bool disposed, granted;
    private string? preparedRootIdentity;
    public ProjectionSnapshot Snapshot { get; private set; } = null!;

    private WorkspaceProjectionOwner(string projection, string[] deniedRoots, ProjectionLimits budget, CancellationToken token)
    { root = projection; denied = deniedRoots; limits = budget; cancellation = token; }

    public static WorkspaceProjectionOwner Prepare(string emptyProjectionDirectory, IReadOnlyList<ProjectionMount> mounts,
        IReadOnlyList<string> deniedRoots, IReadOnlyList<ProjectionToolFile> toolFiles,
        ProjectionLimits? limits = null, CancellationToken cancellationToken = default,
        IReadOnlyList<ProjectionToolDirectory>? toolDirectories = null)
    {
        if (!OperatingSystem.IsWindows()) throw new WindowsIsolationException("unsupported_platform");
        limits ??= new();
        toolDirectories ??= [];
        if (mounts == null || mounts.Count < 1 || mounts.Count > 17 || deniedRoots == null || deniedRoots.Count > 256
            || toolFiles == null || toolFiles.Count > 16384 || toolDirectories.Count > 16384 || limits.MaxEntries < 1 || limits.MaxEntries > 100_000
            || limits.MaxBytes < 1 || limits.MaxBytes > 8L * 1024 * 1024 * 1024
            || limits.MaxFileBytes < 1 || limits.MaxFileBytes > limits.MaxBytes || limits.MaxDepth < 1 || limits.MaxDepth > 128)
            throw new WindowsIsolationException("projection_invalid");
        var root = Local(emptyProjectionDirectory);
        var sourceRoots = mounts.Select(m => Local(m.SourceDirectory)).ToArray();
        var denied = deniedRoots.Select(Local).ToArray();
        for (var i = 0; i < sourceRoots.Length; i++)
        {
            if (sourceRoots[i].Split([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar], StringSplitOptions.RemoveEmptyEntries).Any(IsProtectedBasename)
                || Inside(root, sourceRoots[i]) || Inside(sourceRoots[i], root) || denied.Any(d => Inside(sourceRoots[i], d))
                || sourceRoots.Where((_, index) => index != i).Any(other => Inside(other, sourceRoots[i]) || Inside(sourceRoots[i], other)))
                throw new WindowsIsolationException("projection_invalid");
        }
        var owner = new WorkspaceProjectionOwner(root, denied, limits, cancellationToken);
        try
        {
            owner.CheckCancellation(); owner.PinDirectory(root);
            owner.preparedRootIdentity = Identity(Validate(owner.directories[root], root, true));
            if (Directory.EnumerateFileSystemEntries(root).Any()) throw new WindowsIsolationException("projection_occupied");
            owner.CreateDirectory(Path.Combine(root, "bin"));
            owner.CreateDirectory(Path.Combine(root, "home"));
            owner.grants.Add((Path.Combine(root, "bin"), FileSystemRights.ReadAndExecute));
            owner.grants.Add((Path.Combine(root, "home"), FileSystemRights.Modify));
            for (var i = 0; i < mounts.Count; i++)
            {
                owner.CheckCancellation();
                var destination = Path.Combine(root, i == 0 ? "primary" : $"mount-{i:D2}");
                owner.CopyDirectory(sourceRoots[i], destination, 0);
                owner.mappings.Add(new(sourceRoots[i], destination, mounts[i].ReadOnly));
                owner.grants.Add((destination, mounts[i].ReadOnly ? FileSystemRights.ReadAndExecute : FileSystemRights.Modify));
            }
            var declaredDirectories = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var directory in toolDirectories)
            {
                owner.CheckCancellation();
                if (directory == null || directory.ExpectedEntriesSha256 == null || directory.ExpectedEntriesSha256.Length != 64
                    || directory.ExpectedEntriesSha256.Any(c => !Uri.IsHexDigit(c))) throw new WindowsIsolationException("projection_invalid");
                var destination = ToolDestination(root, directory.RelativePath);
                if (!declaredDirectories.Add(destination)
                    || Path.GetRelativePath(Path.Combine(root, "bin"), destination).Split(Path.DirectorySeparatorChar).Length > limits.MaxDepth)
                    throw new WindowsIsolationException("projection_invalid");
                var source = Local(directory.SourcePath); owner.PinDirectory(source);
                if (owner.ToolDirectoryDigest(source) != directory.ExpectedEntriesSha256.ToLowerInvariant()) throw new WindowsIsolationException("projection_tool_directory_changed");
                owner.CreateToolParents(destination);
            }
            foreach (var tool in toolFiles)
            {
                owner.CheckCancellation();
                if (tool == null || tool.ExpectedSha256 == null || tool.ExpectedSha256.Length != 64
                    || tool.ExpectedSha256.Any(c => !Uri.IsHexDigit(c))) throw new WindowsIsolationException("projection_invalid");
                var destination = ToolDestination(root, tool.RelativePath);
                if (declaredDirectories.Contains(destination)
                    || Path.GetRelativePath(Path.Combine(root, "bin"), destination).Split(Path.DirectorySeparatorChar).Length > limits.MaxDepth)
                    throw new WindowsIsolationException("projection_invalid");
                var parent = Path.GetDirectoryName(destination)!;
                owner.CreateToolParents(parent);
                var source = Local(tool.SourcePath);
                owner.CopyFile(source, destination, tool.ExpectedSha256, IsFixedSystemTool(source, tool.RelativePath));
            }
            foreach (var directory in toolDirectories)
                if (owner.ToolDirectoryDigest(Local(directory.SourcePath)) != directory.ExpectedEntriesSha256.ToLowerInvariant())
                    throw new WindowsIsolationException("projection_tool_directory_changed");
            var orderedFiles = owner.files.OrderBy(f => f.RelativePath, StringComparer.Ordinal).ToArray();
            var orderedDirectories = owner.projectedDirectories.OrderBy(value => value, StringComparer.Ordinal).ToArray();
            var digest = SnapshotDigest(owner.mappings, orderedDirectories, orderedFiles, owner.totalBytes);
            owner.Snapshot = new(root, owner.mappings.AsReadOnly(), Array.AsReadOnly(orderedDirectories), Array.AsReadOnly(orderedFiles), owner.totalBytes, digest);
            return owner;
        }
        catch (Exception ex)
        {
            owner.Dispose();
            if (ex is WindowsIsolationException) throw;
            throw new WindowsIsolationException("projection_copy_failed");
        }
    }

    /// <summary>
    /// Call only with the package SID of this owner-created profile, before starting any child.
    /// A synchronous trusted-owner journal callback may persist each completed grant;
    /// callback failure or cancellation rolls back all grants before returning.
    /// </summary>
    public void GrantAccess(SecurityIdentifier packageSid, Action<ProjectionGrantProgress>? onGranted = null)
    {
        if (disposed || granted || packageSid == null || !System.Text.RegularExpressions.Regex.IsMatch(packageSid.Value,
            "^S-1-15-2-(?:[0-9]+-){6}[0-9]+$", System.Text.RegularExpressions.RegexOptions.CultureInvariant))
            throw new WindowsIsolationException("projection_invalid");
        var changed = new List<(DirectoryInfo Directory, byte[] Before)>();
        try
        {
            CheckCancellation();
            foreach (var (target, rights) in grants)
            {
                CheckCancellation(); Validate(directories[target], target, true);
                var directory = new DirectoryInfo(target);
                var before = directory.GetAccessControl(AccessControlSections.Access).GetSecurityDescriptorBinaryForm();
                var after = AccessDescriptor(before);
                after.AddAccessRule(new FileSystemAccessRule(packageSid, rights,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
                changed.Add((directory, before)); directory.SetAccessControl(after);
                onGranted?.Invoke(new(Path.GetRelativePath(root, target), changed.Count, grants.Count));
            }
            CheckCancellation(); granted = true;
        }
        catch (Exception ex)
        {
            bool restored = true;
            foreach (var change in changed.AsEnumerable().Reverse())
                try { change.Directory.SetAccessControl(AccessDescriptor(change.Before)); } catch { restored = false; }
            Dispose();
            if (!restored) throw new WindowsIsolationException("projection_acl_cleanup_failed");
            if (ex is WindowsIsolationException) throw;
            throw new WindowsIsolationException("projection_acl_failed");
        }
        // Keep path/byte pins through ACL commit, then release them before the
        // isolated child is allowed to modify a read-write copy.
        ReleasePins();
    }

    private static DirectorySecurity AccessDescriptor(byte[] bytes)
    {
        // SetAccessControl persists only modified sections. Reusing the original
        // unmodified object makes rollback silently do nothing. Restore Access
        // explicitly without writing owner, group or SACL.
        var security = new DirectorySecurity();
        security.SetSecurityDescriptorBinaryForm(bytes, AccessControlSections.Access);
        return security;
    }

    // ASCII, LF-delimited with UTF-8 strings encoded as base64. This avoids
    // platform JSON escaping differences in the Node/Host integrity check.
    private static string SnapshotDigest(IReadOnlyList<ProjectionMapping> mounts, IReadOnlyList<string> copiedDirectories, IReadOnlyList<ProjectionFile> copied, long total)
    {
        static string Number(long value) => value.ToString(CultureInfo.InvariantCulture);
        static string Text(string value) => Convert.ToBase64String(Encoding.UTF8.GetBytes(value));
        var parts = new List<string> { "cti-workspace-projection/v2", Number(mounts.Count) };
        foreach (var mount in mounts) parts.AddRange([Text(mount.SourceDirectory), Text(mount.ProjectionDirectory), mount.ReadOnly ? "1" : "0"]);
        parts.Add(Number(copiedDirectories.Count));
        foreach (var directory in copiedDirectories) parts.Add(Text(directory));
        parts.Add(Number(copied.Count));
        foreach (var file in copied) parts.AddRange([Text(file.RelativePath), Number(file.Bytes), file.Sha256, file.SourceIdentity, file.ProjectionIdentity]);
        parts.Add(Number(total));
        return Convert.ToHexString(SHA256.HashData(Encoding.ASCII.GetBytes(string.Join('\n', parts)))).ToLowerInvariant();
    }

    private string ToolDirectoryDigest(string source)
    {
        CheckCancellation(); Validate(directories[source], source, true);
        var children = new List<(string Name, string Type)>();
        foreach (var child in Directory.EnumerateFileSystemEntries(source))
        {
            CheckCancellation();
            if (children.Count >= limits.MaxEntries) throw new WindowsIsolationException("projection_limit");
            var attributes = File.GetAttributes(child);
            if ((attributes & FileAttributes.ReparsePoint) != 0) throw new WindowsIsolationException("projection_redirected");
            children.Add((Path.GetFileName(child), (attributes & FileAttributes.Directory) != 0 ? "directory" : "file"));
        }
        var parts = new List<string> { "cti-tool-directory/v1", children.Count.ToString(CultureInfo.InvariantCulture) };
        foreach (var child in children.OrderBy(item => item.Name, StringComparer.Ordinal))
            parts.AddRange([Convert.ToBase64String(Encoding.UTF8.GetBytes(child.Name)), child.Type]);
        return Convert.ToHexString(SHA256.HashData(Encoding.ASCII.GetBytes(string.Join('\n', parts)))).ToLowerInvariant();
    }

    private void CopyDirectory(string source, string destination, int depth)
    {
        CheckCancellation();
        if (depth > limits.MaxDepth) throw new WindowsIsolationException("projection_limit");
        PinDirectory(source); CreateDirectory(destination);
        foreach (var child in Directory.EnumerateFileSystemEntries(source))
        {
            CheckCancellation();
            var local = Local(child);
            if (IsProtectedBasename(Path.GetFileName(local)) || denied.Any(d => Inside(local, d))) { CountEntry(); continue; }
            var attributes = File.GetAttributes(local);
            if ((attributes & FileAttributes.ReparsePoint) != 0) throw new WindowsIsolationException("projection_redirected");
            var target = Path.Combine(destination, Path.GetFileName(local));
            if ((attributes & FileAttributes.Directory) != 0) CopyDirectory(local, target, depth + 1);
            else CopyFile(local, target, null);
        }
    }

    private static bool IsFixedSystemTool(string source, string relativePath)
    {
        // Component servicing installs these fixed system files as NTFS hard links.
        // Only these exact source/destination pairs may be read this way. The copy
        // still creates a fresh single-link file; no source ACL is touched.
        var system = Environment.SystemDirectory;
        if (string.IsNullOrWhiteSpace(system)) return false;
        var expected = relativePath switch
        {
            "cmd.exe" => Path.Combine(system, "cmd.exe"),
            "powershell.exe" or "powershell.exe.config" => Path.Combine(system, "WindowsPowerShell", "v1.0", relativePath),
            _ => null,
        };
        return expected != null && source.Equals(expected, StringComparison.OrdinalIgnoreCase);
    }

    private void CopyFile(string source, string destination, string? expectedHash, bool fixedSystemTool = false)
    {
        CheckCancellation(); CountEntry(); PinDirectory(Path.GetDirectoryName(source)!);
        var handle = Open(source, false, false); pins.Add(handle);
        var before = Validate(handle, source, false, fixedSystemTool: fixedSystemTool);
        var size = ((long)before.SizeHigh << 32) | before.SizeLow;
        if (size < 0 || size > limits.MaxFileBytes || size > limits.MaxBytes - totalBytes) throw new WindowsIsolationException("projection_limit");
        // Buffers are shared per copy operation, rather than retained per pinned stream.
        var input = new FileStream(handle, FileAccess.Read, 1, false); pins.Add(input);
        var output = new FileStream(destination, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read, 1);
        pins.Add(output); Validate(output.SafeFileHandle, destination, false);
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[64 * 1024]; long copied = 0;
        while (true)
        {
            CheckCancellation(); var read = input.Read(buffer, 0, buffer.Length); if (read == 0) break;
            if (read > size - copied) throw new WindowsIsolationException("projection_source_changed");
            output.Write(buffer, 0, read); digest.AppendData(buffer, 0, read); copied += read;
        }
        output.Flush(flushToDisk: true);
        var after = Validate(handle, source, false, fixedSystemTool: fixedSystemTool);
        var projected = Validate(output.SafeFileHandle, destination, false);
        if (copied != size || before.WriteTime != after.WriteTime || before.SizeHigh != after.SizeHigh || before.SizeLow != after.SizeLow
            || before.Links != after.Links || Identity(before) == Identity(projected))
            throw new WindowsIsolationException("projection_source_changed");
        var sha = Convert.ToHexString(digest.GetHashAndReset()).ToLowerInvariant();
        if (expectedHash != null && !sha.Equals(expectedHash, StringComparison.OrdinalIgnoreCase))
            throw new WindowsIsolationException("projection_tool_changed");
        totalBytes += copied;
        files.Add(new(Path.GetRelativePath(root, destination), copied, sha, Identity(before), Identity(projected)));
    }

    private void CreateToolParents(string directory)
    {
        if (directories.ContainsKey(directory)) return;
        CreateToolParents(Path.GetDirectoryName(directory)!); CreateDirectory(directory);
    }
    private void CreateDirectory(string directory)
    {
        CheckCancellation(); CountEntry();
        if (!Native.CreateDirectoryW(NativeLocalPath(directory), IntPtr.Zero)) throw new WindowsIsolationException("projection_copy_failed", Marshal.GetLastWin32Error());
        PinDirectory(directory);
        projectedDirectories.Add(Path.GetRelativePath(root, directory));
    }
    private void PinDirectory(string directory)
    {
        if (directories.ContainsKey(directory)) { Validate(directories[directory], directory, true); return; }
        var parent = Path.GetDirectoryName(directory);
        if (parent != null && !directories.ContainsKey(parent)) PinAncestor(parent);
        var handle = Open(directory, true, false); pins.Add(handle); Validate(handle, directory, true); directories.Add(directory, handle);
    }
    private void PinAncestor(string directory)
    {
        if (directories.ContainsKey(directory)) { Validate(directories[directory], directory, true); return; }
        var parent = Path.GetDirectoryName(directory); if (parent != null) PinAncestor(parent);
        // Ancestors may have ordinary writers, but cannot be renamed while pinned.
        var handle = Open(directory, true, true); pins.Add(handle); Validate(handle, directory, true); directories.Add(directory, handle);
    }
    private void CountEntry() { if (++entries > limits.MaxEntries) throw new WindowsIsolationException("projection_limit"); }
    private void CheckCancellation() { if (cancellation.IsCancellationRequested) throw new WindowsIsolationException("projection_cancelled"); }
    private static bool Inside(string candidate, string parent) => candidate.Equals(parent, StringComparison.OrdinalIgnoreCase)
        || candidate.StartsWith(parent.EndsWith(Path.DirectorySeparatorChar) ? parent : parent + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    private static string Local(string value)
    {
        if (string.IsNullOrWhiteSpace(value) || !Path.IsPathFullyQualified(value) || value.StartsWith("\\\\", StringComparison.Ordinal)
            || value.Length < 3 || value[1] != ':' || value.AsSpan(2).Contains(':') || value.Contains('\0')) throw new WindowsIsolationException("projection_invalid");
        return Path.TrimEndingDirectorySeparator(Path.GetFullPath(value));
    }
    private static string ToolDestination(string root, string relative)
    {
        if (string.IsNullOrWhiteSpace(relative) || relative.Length > 512 || relative.Contains(':') || Path.IsPathRooted(relative)
            || relative.Split(['\\', '/']).Any(part => part is "" or "." or ".." || part.EndsWith('.') || part.EndsWith(' ')))
            throw new WindowsIsolationException("projection_invalid");
        var bin = Path.Combine(root, "bin"); var destination = Local(Path.Combine(bin, relative));
        if (!Inside(destination, bin) || destination.Equals(bin, StringComparison.OrdinalIgnoreCase)) throw new WindowsIsolationException("projection_invalid");
        return destination;
    }
    // Add the Win32 long-path prefix only after validation/canonicalization.
    // Receipts and handle identity checks still use the canonical drive path.
    private static string NativeLocalPath(string value) => @"\\?\" + Local(value);

    private static SafeFileHandle Open(string value, bool directory, bool ancestor)
    {
        var handle = Native.CreateFileW(NativeLocalPath(value), directory ? 0x80u : 0x80000000u,
            ancestor ? 3u : 1u, IntPtr.Zero, 3, 0x00200000u | (directory ? 0x02000000u : 0), IntPtr.Zero);
        if (handle.IsInvalid) { var error = Marshal.GetLastWin32Error(); handle.Dispose(); throw new WindowsIsolationException("projection_open_failed", error); }
        return handle;
    }
    private static Native.FileInfo Validate(SafeFileHandle handle, string expected, bool? directory, bool exactLeaf = false, bool fixedSystemTool = false)
    {
        if (!Native.GetFileInformationByHandle(handle, out var info)) throw new WindowsIsolationException("projection_open_failed", Marshal.GetLastWin32Error());
        if ((info.Attributes & 0x400) != 0) throw new WindowsIsolationException("projection_redirected");
        bool isDirectory = (info.Attributes & 0x10) != 0;
        if ((directory.HasValue && isDirectory != directory.Value) || Native.GetFileType(handle) != 1) throw new WindowsIsolationException("projection_invalid");
        if (!isDirectory && (info.Links == 0 || !fixedSystemTool && info.Links != 1)) throw new WindowsIsolationException("projection_hardlink");
        var path = new StringBuilder(Math.Min(32768, expected.Length + 32)); var count = Native.GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);
        if (count == 0 || count >= path.Capacity)
            throw new WindowsIsolationException("projection_redirected");
        var finalPath = path.ToString();
        var actual = Local(finalPath.StartsWith("\\\\?\\", StringComparison.Ordinal) ? finalPath[4..] : finalPath);
        if (!actual.Equals(expected, StringComparison.OrdinalIgnoreCase)
            || (exactLeaf && !Path.GetFileName(actual).Equals(Path.GetFileName(expected), StringComparison.Ordinal)))
            throw new WindowsIsolationException("projection_redirected");
        return info;
    }
    private static string Identity(Native.FileInfo info) => $"{info.Volume:X8}:{info.IndexHigh:X8}{info.IndexLow:X8}";

    internal static void CreateEmptyTurnProjection(string projection)
    {
        using var owner = new WorkspaceProjectionOwner(projection, [], new(), CancellationToken.None);
        owner.PinAncestor(Path.GetDirectoryName(projection)!);
        if (!Native.CreateDirectoryW(NativeLocalPath(projection), IntPtr.Zero))
            throw new WindowsIsolationException("projection_create_failed", Marshal.GetLastWin32Error());
    }

    // Invoked only after the Runtime verifies Host exit, callback quiescence,
    // and matching ledgers. Accept a lease identity, not a free-form root.
    public static bool ReclaimTurnProjection(string leaseDirectory, string requestId, ulong fileId, ulong leaseId, string ownerSha256)
    {
        if (!OperatingSystem.IsWindows() || fileId == 0 || leaseId == 0 || requestId.Length != 32
            || ownerSha256.Length != 64 || requestId.Concat(ownerSha256).Any(c => c is not (>= '0' and <= '9' or >= 'a' and <= 'f'))) return false;
        try
        {
            var lease = Local(leaseDirectory);
            var parent = Path.GetDirectoryName(lease)!;
            if (Path.GetFileName(lease) != "lease" || Path.GetFileName(parent) != requestId
                || Path.GetFileName(Path.GetDirectoryName(parent)) != "isolation") return false;
            var root = Path.Combine(lease, "projection");
            using var pins = new WorkspaceProjectionOwner(root, [], new(), CancellationToken.None);
            pins.PinAncestor(lease);
            var parentInfo = Validate(pins.directories[lease], lease, true);
            if (((ulong)parentInfo.IndexHigh << 32 | parentInfo.IndexLow) != leaseId) return false;
            var ledger = Path.Combine(lease, "profile-owner.json");
            using var ledgerHandle = Open(ledger, false, false);
            Validate(ledgerHandle, ledger, false);
            using var ledgerStream = new FileStream(ledgerHandle, FileAccess.Read);
            if (ledgerStream.Length is < 2 or > 4096) return false;
            var ownerBytes = new byte[(int)ledgerStream.Length];
            ledgerStream.ReadExactly(ownerBytes);
            if (!Convert.ToHexString(SHA256.HashData(ownerBytes)).Equals(ownerSha256, StringComparison.OrdinalIgnoreCase)) return false;
            using var ownerRecord = JsonDocument.Parse(ownerBytes);
            if (ownerRecord.RootElement.ValueKind != JsonValueKind.Object
                || ownerRecord.RootElement.TryGetProperty("interruptedAfterDispatch", out _)) return false;
            var receipt = Path.Combine(lease, "projection-reclaim.receipt");
            var expectedReceipt = Encoding.ASCII.GetBytes(FormattableString.Invariant($"cti-isolation-disk-reclaim/v1\n{requestId}\n{leaseId}\n{fileId}\n{ownerSha256}\n"));
            // An absent path alone is not proof: the directory may have been moved.
            // Only the native owner's durable receipt confirms an earlier deletion.
            using (var previous = OpenOptionalFile(receipt))
            {
                if (previous != null)
                {
                    Validate(previous, receipt, false);
                    using var stream = new FileStream(previous, FileAccess.Read);
                    var actual = new byte[expectedReceipt.Length];
                    if (stream.Length != actual.Length) return false;
                    stream.ReadExactly(actual);
                    return actual.AsSpan().SequenceEqual(expectedReceipt) && ReclaimRootIsAbsent(root);
                }
            }
            using (var handle = OpenForReclaim(root))
            {
                var info = Validate(handle, root, true);
                if (info.Volume != parentInfo.Volume || ((ulong)info.IndexHigh << 32 | info.IndexLow) != fileId) return false;
                // Check the entire tree before mutation, then repeat each check
                // while removing entries. Never traverse a reparse point.
                int entries = 0;
                ReclaimChildren(root, 0, ref entries, remove: false);
                entries = 0;
                ReclaimChildren(root, 0, ref entries, remove: true);
                RemoveByHandle(handle);
            }
            if (!ReclaimRootIsAbsent(root)) return false;
            using var committed = new FileStream(NativeLocalPath(receipt), FileMode.CreateNew, FileAccess.Write, FileShare.None);
            committed.Write(expectedReceipt);
            committed.Flush(flushToDisk: true);
            return true;
        }
        catch (Exception ex) when (ex is WindowsIsolationException or IOException or UnauthorizedAccessException or ArgumentException or JsonException)
        { return false; }
    }

    private static SafeFileHandle? OpenOptionalFile(string file)
    {
        try { return Open(file, false, false); }
        catch (WindowsIsolationException ex) when (ex.Code == "projection_open_failed" && ex.NativeCode == 2) { return null; }
    }

    private static bool ReclaimRootIsAbsent(string root)
    {
        try { using var present = OpenForReclaim(root); return false; }
        catch (WindowsIsolationException ex) when (ex.Code == "projection_open_failed" && ex.NativeCode == 2) { return true; }
    }

    private static void ReclaimChildren(string directory, int depth, ref int entries, bool remove)
    {
        if (depth > 130) throw new WindowsIsolationException("projection_reclaim_limit");
        foreach (var item in Directory.EnumerateFileSystemEntries(NativeLocalPath(directory)))
        {
            if (++entries > 200_000) throw new WindowsIsolationException("projection_reclaim_limit");
            var name = Path.GetFileName(item);
            if (string.IsNullOrEmpty(name) || name is "." or ".." || name.Contains(':'))
                throw new WindowsIsolationException("projection_invalid");
            var child = Path.Combine(directory, name);
            using var handle = OpenForReclaim(child);
            var info = Validate(handle, child, null);
            if ((info.Attributes & 0x10) != 0) ReclaimChildren(child, depth + 1, ref entries, remove);
            if (remove) RemoveByHandle(handle);
        }
    }

    private static SafeFileHandle OpenForReclaim(string value)
    {
        const uint deleteAndReadAttributes = 0x00010080, openReparsePointAndBackupSemantics = 0x02200000;
        string local = NativeLocalPath(value);
        for (var retry = 0; ; retry++)
        {
            var handle = Native.CreateFileW(local, deleteAndReadAttributes, 1u,
                IntPtr.Zero, 3, openReparsePointAndBackupSemantics, IntPtr.Zero);
            if (!handle.IsInvalid) return handle;
            var error = Marshal.GetLastWin32Error(); handle.Dispose();
            // Windows can briefly retain file handles after a Job reports
            // empty, or an antivirus scanner can open a newly written file.
            if (error != 32 || retry >= 20) throw new WindowsIsolationException("projection_open_failed", error);
            Thread.Sleep(50);
        }
    }

    private static void RemoveByHandle(SafeFileHandle handle)
    {
        // FILE_DISPOSITION_INFO_EX: delete by handle, remove the link on close,
        // and permit removal of independent read-only projected bytes.
        uint disposition = 0x13;
        if (!Native.SetFileInformationByHandle(handle, 21, ref disposition, sizeof(uint)))
            throw new WindowsIsolationException("projection_reclaim_failed", Marshal.GetLastWin32Error());
    }
    private void ReleasePins()
    { foreach (var pin in pins.AsEnumerable().Reverse()) pin.Dispose(); pins.Clear(); directories.Clear(); }
    public void Dispose() { if (disposed) return; disposed = true; ReleasePins(); }

    private static class Native
    {
        [StructLayout(LayoutKind.Sequential, Pack = 4)] internal struct FileInfo
        {
            internal uint Attributes;
            internal long CreationTime, AccessTime, WriteTime;
            internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
        }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInfo info);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        internal static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
        [DllImport("kernel32.dll")] internal static extern uint GetFileType(SafeFileHandle handle);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)] internal static extern bool CreateDirectoryW(string path, IntPtr security);
        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool SetFileInformationByHandle(SafeFileHandle handle, int infoClass, ref uint information, uint size);
    }
}
