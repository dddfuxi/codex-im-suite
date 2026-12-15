using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

// Local edit session. The document, including fields unknown to the panel, stays
// in the native process. Never reconstruct it from the web snapshot or a DTO.
internal sealed class ProjectRegistryEditor
{
    private static readonly JsonSerializerOptions Options = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase, WriteIndented = true };
    private readonly VersionedJsonFile<JsonObject> _file;
    private readonly JsonObject _document;
    private readonly string[] _denied, _legacy;
    internal IReadOnlyList<RegisteredProjectContract> Projects { get; }

    internal ProjectRegistryEditor(string registry, IEnumerable<string> denied, IEnumerable<string> legacy)
    {
        registry = LocalPath(registry);
        _denied = denied.Append(registry).Select(p => LocalPath(p, true)).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
        _legacy = legacy.Select(p => LocalPath(p, true)).ToArray();
        _file = new(registry, Options, ValidDocument);
        _document = _file.Read(() => throw new VersionedJsonFileException("registry_missing"));
        Projects = _document["projects"]!.Deserialize<RegisteredProjectContract[]>(Options)!;
    }

    private static bool UniqueProperties(JsonElement node) => node.ValueKind switch
    {
        JsonValueKind.Object => node.EnumerateObject().Select(p => p.Name).Distinct(StringComparer.OrdinalIgnoreCase).Count()
            == node.EnumerateObject().Count() && node.EnumerateObject().All(p => UniqueProperties(p.Value)),
        JsonValueKind.Array => node.EnumerateArray().All(UniqueProperties),
        _ => true,
    };

    private bool ValidDocument(JsonElement root)
    {
        if (!UniqueProperties(root) || root.GetProperty("schema").GetString() != "codex-im-suite/project-registry/v1"
            || root.GetProperty("projects").GetArrayLength() > 500) return false;
        var ids = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var item in root.GetProperty("projects").EnumerateArray())
        {
            var p = item.Deserialize<RegisteredProjectContract>(Options)!;
            if (!Regex.IsMatch(p.Id, @"\A[a-z0-9][a-z0-9._-]{0,63}\z") || !ids.Add(p.Id)
                || string.IsNullOrWhiteSpace(p.DisplayName) || p.DisplayName.Length > 160 || p.DisplayName.Any(char.IsControl)
                || p.Type is not ("unity" or "node" or "dotnet" or "generic") || p.AccessMode is not ("read_only" or "read_write")
                || item.GetProperty("enabled").ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return false;
            var path = LocalPath(p.WorkspaceRoot);
            if (!paths.Add(path) || _denied.Any(d => Within(path, d))) return false;
            if (p.Type == "unity")
            {
                var unity = LocalPath(p.UnityProjectRoot!);
                if (!Within(unity, path) || _denied.Any(d => Within(unity, d))) return false;
            }
            else if (item.TryGetProperty("unityProjectRoot", out _)) return false;
            if (item.TryGetProperty("mcpProfileIds", out _) && (p.McpProfileIds is null ||
                p.McpProfileIds.Any(id => !Regex.IsMatch(id, @"\A[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\z")))) return false;
        }
        return true;
    }

    internal static string LocalPath(string value, bool allowDrive = false)
    {
        if (string.IsNullOrWhiteSpace(value) || value.Length > 1024 || !Regex.IsMatch(value, @"\A[A-Za-z]:[\\/]")
            || value[2..].Contains(':') || value.Any(char.IsControl) || value.Contains('%')
            || value[3..].Split(['\\', '/'], StringSplitOptions.RemoveEmptyEntries).Any(part =>
                part.EndsWith('.') || part.EndsWith(' ') || part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                Regex.IsMatch(part, @"(?:~[0-9]+(?:\.|\z)|\A(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|\z))", RegexOptions.IgnoreCase)))
            throw new InvalidOperationException("项目或配置路径无效。请使用完整的本机目录。");
        var path = Path.TrimEndingDirectorySeparator(Path.GetFullPath(value));
        if (!allowDrive && path.Length <= 3) throw new InvalidOperationException("不能选择磁盘根目录。");
        return path;
    }

    private static bool Within(string child, string root) =>
        child.Equals(root, StringComparison.OrdinalIgnoreCase) ||
        child.StartsWith(Path.EndsInDirectorySeparator(root) ? root : root + "\\", StringComparison.OrdinalIgnoreCase);
    private static bool Overlaps(string a, string b) => Within(a, b) || Within(b, a);

    internal static void RequirePhysicalPath(string path, bool file = false)
    {
        if (new DriveInfo(Path.GetPathRoot(path)!).DriveType != DriveType.Fixed)
            throw new InvalidOperationException("只支持本机固定磁盘。");
        for (string? current = path; current != null; current = Path.GetDirectoryName(current))
        {
            var attributes = File.GetAttributes(current);
            if (attributes.HasFlag(FileAttributes.ReparsePoint) || attributes.HasFlag(FileAttributes.Directory) == file)
                throw new InvalidOperationException("路径包含链接、重定向或无效目录。");
            file = false;
        }
    }

    internal RegisteredProjectContract Preview(string id, string directory, string access)
    {
        var project = Projects.SingleOrDefault(p => p.Id == id && p.Enabled);
        if (project is null || access is not ("read_only" or "read_write"))
            throw new InvalidOperationException("请选择已启用的注册项目及有效权限。");
        var old = LocalPath(project.WorkspaceRoot);
        var next = LocalPath(directory);
        var moving = !next.Equals(old, StringComparison.OrdinalIgnoreCase);
        if (!moving && project.AccessMode == access) throw new InvalidOperationException("目录和权限没有变化。");
        if (_denied.Any(d => Overlaps(d, next))) throw new InvalidOperationException("所选目录与受保护路径重叠。");
        if (Projects.Any(p => p.Id != id && Overlaps(LocalPath(p.WorkspaceRoot), next)))
            throw new InvalidOperationException("所选目录与其他注册项目重叠。请为每个项目选择独立目录。");
        if (moving && _legacy.Any(d => Overlaps(d, old)))
            throw new InvalidOperationException("旧目录仍与默认工作区或允许目录重叠，迁移后可能恢复读写权限。请先在“设置 → 路径”移除重叠项并保存。");
        if (moving && Projects.Any(p => p.Id != id && Overlaps(LocalPath(p.WorkspaceRoot), old)))
            throw new InvalidOperationException("旧目录与其他注册项目重叠，无法安全迁移。");
        RequirePhysicalPath(next);
        string? unity = null;
        if (project.Type == "unity")
        {
            var suffix = Path.GetRelativePath(old, LocalPath(project.UnityProjectRoot!));
            unity = LocalPath(Path.GetFullPath(suffix, next));
            if (!Within(unity, next)) throw new InvalidOperationException("Unity 工程必须位于项目目录内。");
            try
            {
                RequirePhysicalPath(Path.Combine(unity, "Assets"));
                RequirePhysicalPath(Path.Combine(unity, "ProjectSettings", "ProjectSettings.asset"), file: true);
            }
            catch (IOException) { throw new InvalidOperationException($"未找到有效的 Unity 工程：{unity}。请选择包含原相对子目录的项目根目录。"); }
        }
        return project with { WorkspaceRoot = next, AccessMode = access, UnityProjectRoot = unity };
    }

    internal void Save(RegisteredProjectContract approved)
    {
        // Revalidate real directories after the native confirmation; the file
        // checks its original hash under its own exclusive lock.
        if (Preview(approved.Id, approved.WorkspaceRoot, approved.AccessMode) != approved)
            throw new InvalidOperationException("确认内容已变化，请重新选择项目。");
        var edited = _document.DeepClone().AsObject();
        var node = edited["projects"]!.AsArray().Single(item => item!["id"]!.GetValue<string>() == approved.Id)!;
        node["workspaceRoot"] = approved.WorkspaceRoot;
        node["accessMode"] = approved.AccessMode;
        if (approved.UnityProjectRoot is not null) node["unityProjectRoot"] = approved.UnityProjectRoot;
        _file.Write(edited);
    }
}
