using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ClaudeToImControlPanel;

internal sealed class VersionedJsonFileException(string code) : Exception(code)
{
    internal string Code { get; } = code;
}

/// <summary>Strict single-file persistence. All cooperating writers must use the same lock.</summary>
internal sealed class VersionedJsonFile<T>(string path, JsonSerializerOptions options, Func<JsonElement, bool> validate)
    where T : class
{
    private const int MaxBytes = 4 * 1024 * 1024;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);
    private readonly string _path = Path.GetFullPath(path);
    private string? _observedHash;
    private bool _observed;
    internal string ObservedRevision => _observed ? _observedHash ?? "missing"
        : throw new VersionedJsonFileException("json_file_not_loaded");

    internal T Read(Func<T> missing)
    {
        _observed = false;
        try
        {
            var bytes = ReadBytes();
            var value = bytes is null ? missing() : Decode(bytes);
            _observedHash = Hash(bytes);
            _observed = true;
            return value;
        }
        catch (VersionedJsonFileException) { throw; }
        catch { throw new VersionedJsonFileException("json_file_read_failed"); }
    }

    internal void Write(T value)
    {
        if (!_observed) throw new VersionedJsonFileException("json_file_not_loaded");
        var lockPath = _path + ".write.lock";
        var tempPath = _path + $".{Environment.ProcessId}.{Guid.NewGuid():N}.tmp";
        var owner = JsonSerializer.SerializeToUtf8Bytes(new { pid = Environment.ProcessId, nonce = Guid.NewGuid().ToString("N") });
        FileStream? lease = null;
        var ownsTemporary = false;
        try
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(value, options);
            _ = Decode(bytes);
            CheckPath();
            Directory.CreateDirectory(Path.GetDirectoryName(_path)!);
            CheckPath();
            try { lease = new FileStream(lockPath, FileMode.CreateNew, FileAccess.Write, FileShare.None); }
            catch (IOException) when (Path.Exists(lockPath)) { throw new VersionedJsonFileException("json_file_locked"); }
            lease.Write(owner);
            lease.Flush(true);
            if (Hash(ReadBytes()) != _observedHash) throw new VersionedJsonFileException("json_file_conflict");
            using (var temp = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                ownsTemporary = true;
                temp.Write(bytes);
                temp.Flush(true);
            }
            CheckPath();
            if (Hash(ReadBytes()) != _observedHash) throw new VersionedJsonFileException("json_file_conflict");
            if (_observedHash is null) File.Move(tempPath, _path);
            else File.Replace(tempPath, _path, null);
            ownsTemporary = false;
            _observedHash = Hash(bytes);
        }
        catch (VersionedJsonFileException) { _observed = false; throw; }
        catch { _observed = false; throw new VersionedJsonFileException("json_file_write_failed"); }
        finally
        {
            lease?.Dispose();
            if (lease is not null)
            {
                try
                {
                    if ((File.GetAttributes(lockPath) & FileAttributes.ReparsePoint) == 0
                        && File.ReadAllBytes(lockPath).AsSpan().SequenceEqual(owner)) File.Delete(lockPath);
                }
                catch { /* Keep an uncertain lock for explicit recovery. */ }
            }
            if (ownsTemporary)
                try { File.Delete(tempPath); } catch { /* Keep a failed temporary file for inspection. */ }
        }
    }

    private byte[]? ReadBytes()
    {
        CheckPath();
        try
        {
            using var stream = new FileStream(_path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            if (stream.Length > MaxBytes) throw new VersionedJsonFileException("json_file_invalid");
            using var result = new MemoryStream();
            var buffer = new byte[8192];
            int count;
            while ((count = stream.Read(buffer)) != 0)
            {
                if (result.Length + count > MaxBytes) throw new VersionedJsonFileException("json_file_invalid");
                result.Write(buffer, 0, count);
            }
            return result.ToArray();
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }

    private T Decode(byte[] bytes)
    {
        if (bytes.Length > MaxBytes) throw new VersionedJsonFileException("json_file_invalid");
        try
        {
            var text = StrictUtf8.GetString(bytes);
            if (text.StartsWith('\uFEFF')) text = text[1..];
            using var document = JsonDocument.Parse(text);
            if (!validate(document.RootElement)) throw new VersionedJsonFileException("json_file_invalid");
            return JsonSerializer.Deserialize<T>(text, options) ?? throw new VersionedJsonFileException("json_file_invalid");
        }
        catch (VersionedJsonFileException) { throw; }
        catch { throw new VersionedJsonFileException("json_file_invalid"); }
    }

    private void CheckPath()
    {
        for (string? current = _path; current is not null; current = Path.GetDirectoryName(current))
        {
            try
            {
                var attributes = File.GetAttributes(current);
                if ((attributes & FileAttributes.ReparsePoint) != 0
                    || (current == _path && (attributes & FileAttributes.Directory) != 0))
                    throw new VersionedJsonFileException("json_file_read_failed");
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
    }

    private static string? Hash(byte[]? bytes) => bytes is null ? null : Convert.ToHexString(SHA256.HashData(bytes));
}
