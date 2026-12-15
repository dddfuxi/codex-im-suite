using System.Text;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

/// <summary>Panel MCP launchers receive host essentials and literal manifest overrides only.</summary>
internal static class McpPanelProcessEnvironment
{
    private static readonly string[] HostVariables = [
        "PATH", "PATHEXT", "SystemRoot", "windir", "ComSpec", "TEMP", "TMP", "TMPDIR",
        "USERPROFILE", "HOME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)",
        "ProgramW6432", "CommonProgramFiles", "LANG", "LC_ALL",
    ];
    private static readonly Regex Placeholder = new(@"\$\{(?<key>[A-Z_]+)\}", RegexOptions.CultureInvariant);
    private static readonly Regex EnvName = new(@"\A[A-Za-z_][A-Za-z0-9_]*\z", RegexOptions.CultureInvariant);
    private static readonly HashSet<string> BlockedOverrides = new(StringComparer.OrdinalIgnoreCase)
    {
        "CTI_HOME", "CODEX_IM_SUITE_ROOT", "NODE_OPTIONS", "NODE_PATH", "ELECTRON_RUN_AS_NODE", "DOTNET_STARTUP_HOOKS", "DOTNET_ADDITIONAL_DEPS", "DOTNET_SHARED_STORE",
    };

    internal static Dictionary<string, string?> Create(string home, string? resourceRoot)
    {
        if (!Path.IsPathFullyQualified(home)) throw new InvalidOperationException("MCP 状态目录无效。");
        var environment = HostVariables.ToDictionary(key => key, key => Environment.GetEnvironmentVariable(key), StringComparer.OrdinalIgnoreCase);
        environment["CTI_HOME"] = Path.GetFullPath(home);
        environment["CODEX_IM_SUITE_ROOT"] = resourceRoot;
        environment["PYTHONUTF8"] = "1";
        environment["PYTHONIOENCODING"] = "utf-8";
        return environment;
    }

    internal static string Expand(string? text, string resourceRoot, string home, string userProfile, string unityProject, string workDir, string memoryRoot)
        => Placeholder.Replace(text ?? "", match => match.Groups["key"].Value switch
        {
            "SUITE_ROOT" => string.IsNullOrEmpty(resourceRoot) ? match.Value : resourceRoot,
            "CTI_HOME" => home,
            "USERPROFILE" => userProfile,
            "CTI_UNITY_PROJECT_PATH" => unityProject,
            "CTI_DEFAULT_WORKDIR" => workDir,
            "CTI_MEMORY_REPO_DIR" => memoryRoot,
            _ => match.Value,
        });

    internal static void AddOverrides(Dictionary<string, string?> environment, IReadOnlyDictionary<string, string>? overrides, Func<string, string> expand)
    {
        if (overrides is null) return;
        var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var (name, source) in overrides)
        {
            if (!EnvName.IsMatch(name) || BlockedOverrides.Contains(name) || !names.Add(name) || source is null)
                throw new InvalidOperationException("MCP 清单包含无效的进程环境声明。");
            var value = expand(source);
            if (value.Contains('\0')) throw new InvalidOperationException("MCP 清单包含无效的进程环境声明。");
            environment[name] = value;
        }
        if (names.Count > 128 || environment.Where(pair => pair.Value is not null)
            .Sum(pair => Encoding.UTF8.GetByteCount($"{pair.Key}={pair.Value}\0")) > 64 * 1024)
            throw new InvalidOperationException("MCP 进程环境超出限制。");
    }

    internal static string PowerShellPath => Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");

    internal static string[] PowerShellScriptArguments(string scriptPath)
    {
        var invocation = "$OutputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::InputEncoding=$OutputEncoding;[Console]::OutputEncoding=$OutputEncoding;$ErrorActionPreference='Stop';" +
            "& '" + scriptPath.Replace("'", "''", StringComparison.Ordinal) + "';if($LASTEXITCODE -ne $null){exit $LASTEXITCODE}";
        return ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Convert.ToBase64String(Encoding.Unicode.GetBytes(invocation))];
    }
}
