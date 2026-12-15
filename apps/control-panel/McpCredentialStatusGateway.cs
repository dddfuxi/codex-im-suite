using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

/// <summary>Read-only projection of same-version Runtime metadata. Credential values never enter the panel.</summary>
internal sealed class McpCredentialStatusGateway(
    SuiteTargetResolver.PanelRuntimeTarget? target, string ctiHome, string nodeExecutable = "node",
    Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>>? executor = null)
{
    private const string CliName = "mcp-credential-status-cli.mjs";
    private const string Protocol = "cti-mcp-credential-status/v1";
    private static readonly Regex UnitId = new(@"\A[A-Za-z0-9._-]{1,128}\z", RegexOptions.CultureInvariant);
    private static readonly Regex Name = new(@"\A[A-Za-z_][A-Za-z0-9_]{0,127}\z", RegexOptions.CultureInvariant);

    internal sealed record Snapshot(IReadOnlyDictionary<string, RuntimeCredentialStatusContract[]> Items, string? Error = null);

    internal async Task<Snapshot> ReadAsync(CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        string cli;
        try { cli = SuiteTargetResolver.RequirePanelRuntimeCli(target, CliName, "MCP 凭证状态"); }
        catch { return new(new Dictionary<string, RuntimeCredentialStatusContract[]>(), "runtime_unavailable"); }

        try
        {
            if (!Path.IsPathFullyQualified(ctiHome)) throw new InvalidOperationException();
            var env = McpPanelProcessEnvironment.Create(ctiHome, Environment.GetEnvironmentVariable("CODEX_IM_SUITE_ROOT"));
            env["NODE_OPTIONS"] = null;
            env["NODE_PATH"] = null;
            var execute = executor ?? RuntimeCliProcess.ExecuteAsync;
            var output = await execute(new(nodeExecutable, [cli], Path.GetDirectoryName(cli)!, env, 12_000,
                CancellationToken: cancellationToken, InheritEnvironment: false, StrictUtf8: true));
            cancellationToken.ThrowIfCancellationRequested();
            if (output.ExitCode != 0 || !string.IsNullOrWhiteSpace(output.Stderr)) throw new InvalidOperationException();
            return new(Parse(output.Stdout));
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch { return new(new Dictionary<string, RuntimeCredentialStatusContract[]>(), "read_failed"); }
    }

    private static IReadOnlyDictionary<string, RuntimeCredentialStatusContract[]> Parse(string text)
    {
        using var document = JsonDocument.Parse(text, new() { MaxDepth = 8 });
        var root = document.RootElement;
        RequireFields(root, "protocol", "items");
        if (root.GetProperty("protocol").GetString() != Protocol) throw new JsonException();
        var result = new Dictionary<string, RuntimeCredentialStatusContract[]>(StringComparer.Ordinal);
        foreach (var row in root.GetProperty("items").EnumerateArray())
        {
            RequireFields(row, "id", "credentials");
            var id = row.GetProperty("id").GetString() ?? "";
            if (!UnitId.IsMatch(id)) throw new JsonException();
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var credentials = row.GetProperty("credentials").EnumerateArray().Select(item =>
            {
                RequireFields(item, "name", "status", "source");
                var name = item.GetProperty("name").GetString() ?? "";
                var status = item.GetProperty("status").GetString();
                var source = item.GetProperty("source").GetString();
                if (!Name.IsMatch(name) || !names.Add(name)
                    || !(status == "available" ? source is "bridge_config" or "windows_user" or "user_vault"
                        : (status is "missing" or "blocked") && source is null)) throw new JsonException();
                return new RuntimeCredentialStatusContract(name, status!, source);
            }).ToArray();
            if (credentials.Length == 0 || !result.TryAdd(id, credentials)) throw new JsonException();
        }
        return result;
    }

    private static void RequireFields(JsonElement element, params string[] names)
    {
        var remaining = new HashSet<string>(names, StringComparer.Ordinal);
        foreach (var property in element.EnumerateObject())
            if (!remaining.Remove(property.Name)) throw new JsonException();
        if (remaining.Count != 0) throw new JsonException();
    }
}
