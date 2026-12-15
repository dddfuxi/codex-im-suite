using System.Text;
using System.Text.Json;

namespace ClaudeToImControlPanel;

/// <summary>Single local request from the companion Runtime. Never instantiate a form or a control API host.</summary>
internal static class OwnerPanelStdio
{
    internal const string Switch = "--owner-panel-stdio";
    internal const int Budget = 128 * 1024;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly JsonSerializerOptions Wire = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    internal static int Run(string[] args)
    {
        var exit = 1;
        byte[] response = "{\"ok\":false}"u8.ToArray();
        try
        {
            if (args is not [Switch] || !Console.IsInputRedirected || !Console.IsOutputRedirected) throw new InvalidOperationException();
            var root = ResolveTarget(AppContext.BaseDirectory, Environment.CurrentDirectory,
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), Environment.GetEnvironmentVariable("CTI_HOME"));
            var bytes = Task.Run(() => ReadBounded(Console.OpenStandardInput(), Budget))
                .WaitAsync(TimeSpan.FromSeconds(8)).GetAwaiter().GetResult();
            response = Request(root, bytes);
            exit = 0;
        }
        catch { /* Fixed negative receipt: no exception, payload, path, identity or credential text. */ }
        try
        {
            var output = Console.OpenStandardOutput();
            output.Write(response);
            output.WriteByte(10);
            output.Flush();
        }
        catch { return 1; }
        return exit;
    }

    internal static string ResolveTarget(string panelDir, string cwd, string profile, string? explicitHome)
    {
        if (string.IsNullOrWhiteSpace(explicitHome)) throw new InvalidOperationException();
        var root = SuiteTargetResolver.ResolveRuntimeHome(explicitHome, profile);
        var runtime = SuiteTargetResolver.ResolvePanelRuntime(panelDir, profile, "");
        var daemon = SuiteTargetResolver.RequirePanelRuntimeCli(runtime, "daemon.mjs", "Owner");
        var dist = Path.GetDirectoryName(daemon)!;
        if (!SamePath(cwd, dist) || !SamePath(panelDir, Path.Combine(dist, "control-panel"))) throw new InvalidOperationException();
        NoLinks(panelDir);
        NoLinks(daemon);
        NoLinks(root);
        return root;
    }

    internal static void NoLinks(string path)
    {
        if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\", StringComparison.Ordinal)) throw new InvalidOperationException();
        for (string? part = Path.GetFullPath(path); part is not null; part = Path.GetDirectoryName(part))
            if ((File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0) throw new InvalidOperationException();
    }

    private static bool SamePath(string a, string b) => Path.IsPathFullyQualified(a) && Path.IsPathFullyQualified(b)
        && string.Equals(Path.TrimEndingDirectorySeparator(Path.GetFullPath(a)),
            Path.TrimEndingDirectorySeparator(Path.GetFullPath(b)), StringComparison.OrdinalIgnoreCase);

    internal static byte[] ReadBounded(Stream stream, int max)
    {
        var buffer = new byte[max + 1];
        var length = stream.ReadAtLeast(buffer, buffer.Length, throwOnEndOfStream: false);
        if (length > max) throw new InvalidDataException();
        return buffer[..length];
    }

    internal static bool Exact(JsonElement payload, params string[] keys) =>
        payload.ValueKind == JsonValueKind.Object && payload.EnumerateObject().Count() == keys.Length
        && keys.All(key => payload.TryGetProperty(key, out _));

    private static byte[] Success(object data)
    {
        var result = JsonSerializer.SerializeToUtf8Bytes(new { ok = true, data }, Wire);
        if (result.Length >= Budget) throw new InvalidDataException();
        return result;
    }

    internal static byte[] Request(string root, byte[] bytes)
    {
        if (bytes.Length > Budget) throw new InvalidDataException();
        using var json = JsonDocument.Parse(Utf8.GetString(bytes), new JsonDocumentOptions { MaxDepth = 12 });
        var envelope = json.RootElement;
        if (!Exact(envelope, "command", "payload")) throw new InvalidDataException();
        var command = envelope.GetProperty("command").GetString();
        var payload = envelope.GetProperty("payload");
        if (payload.ValueKind != JsonValueKind.Object) throw new InvalidDataException();
        var config = Path.Combine(root, "config.env");
        NoLinks(config);
        // Keep the policy source open against concurrent writers/replacement through the versioned JSON write.
        using var file = new FileStream(config, FileMode.Open, FileAccess.Read, FileShare.Read);
        var owners = ProtectedOwners(root, Utf8.GetString(ReadBounded(file, 1024 * 1024)));
        var dataDir = Path.Combine(root, "data");
        switch (command)
        {
            case "permissions.members.get":
            case "permissions.members.set":
                return Success(PermissionSnapshotFile.Members(dataDir, command, payload, owners));
            case "permissions.groups.save":
                // Refuse a snapshot whose confirmation would exceed the protocol budget before changing the file.
                _ = Success(new { revision = new string('0', 64), snapshot = payload.GetProperty("snapshot") });
                goto case "permissions.groups.get";
            case "permissions.groups.get":
                return Success(PermissionSnapshotFile.Groups.Execute(dataDir, command, payload));
            case "settings.presets.get" when Exact(payload):
                return Success(new { presets = MainForm.ReplyStylePresets.Select(pair => new { name = pair.Key, value = pair.Value }) });
            default:
                throw new InvalidDataException();
        }
    }

    private static HashSet<string> ProtectedOwners(string root, string contents)
    {
        var owners = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var allowed = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var read = new HashSet<string>(StringComparer.Ordinal);
        foreach (var line in contents.TrimStart('\uFEFF').Split('\n'))
        {
            var eq = line.IndexOf('=');
            if (eq <= 0) continue;
            var key = line[..eq].Trim().ToUpperInvariant();
            if (key is not ("CTI_HOME" or "CTI_FEISHU_OWNER_USERS" or "CTI_FEISHU_ALLOWED_USERS")) continue;
            var value = line[(eq + 1)..].Trim();
            if (value.Length >= 2 && value[0] is ('\'' or '"') && value[0] == value[^1]) value = value[1..^1];
            if (key == "CTI_HOME")
            {
                if (!SamePath(root, value)) throw new InvalidDataException();
                continue;
            }
            if (!read.Add(key)) throw new InvalidDataException();
            var target = key == "CTI_FEISHU_OWNER_USERS" ? owners : allowed;
            target.UnionWith(value.Split([',', ';', '|'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));
        }
        if (owners.Count == 0 && allowed.Count == 1) owners.UnionWith(allowed);
        return owners;
    }
}
