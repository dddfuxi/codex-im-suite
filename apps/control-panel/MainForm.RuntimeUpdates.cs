using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;

namespace ClaudeToImControlPanel;

internal sealed partial class MainForm
{
    private string RuntimeManifestDir => _catalogTarget is null ? "" : Path.Combine(_catalogTarget.ConfigRoot, "runtime.d");

    private Dictionary<string, RuntimeUnitManifestDefinition> LoadRuntimeUnitManifestMap()
    {
        var manifests = new Dictionary<string, RuntimeUnitManifestDefinition>(StringComparer.OrdinalIgnoreCase);
        if (!Directory.Exists(RuntimeManifestDir))
        {
            return manifests;
        }

        foreach (var file in Directory.GetFiles(RuntimeManifestDir, "*.json").OrderBy(path => path, StringComparer.OrdinalIgnoreCase))
        {
            try
            {
                var root = JsonNode.Parse(File.ReadAllText(file, Encoding.UTF8)) as JsonObject;
                if (root is null) continue;
                var manifest = RuntimeUpdateSupport.ParseRuntimeUnitManifest(file, root);
                if (!string.IsNullOrWhiteSpace(manifest.Id))
                {
                    manifests[manifest.Id] = manifest;
                }
            }
            catch (Exception ex)
            {
                AddWebActivity("warning", "Runtime manifest 读取失败", $"{Path.GetFileName(file)}: {ex.Message}");
            }
        }

        return manifests;
    }

    private RuntimeUnitManifestDefinition GetRuntimeManifestOrFallback(
        Dictionary<string, RuntimeUnitManifestDefinition> manifests,
        string id,
        string displayName,
        string kind,
        string category,
        string installState,
        string source,
        string cwd,
        string version,
        string description)
    {
        if (manifests.TryGetValue(id, out var manifest))
        {
            return manifest;
        }

        return new RuntimeUnitManifestDefinition(
            "",
            id,
            displayName,
            kind,
            category,
            true,
            installState,
            source,
            cwd,
            version,
            description,
            null);
    }

    private RuntimeUpdateCandidate? ResolveRuntimeUpdatePlan(RuntimeUnitManifestDefinition manifest)
    {
        if (manifest.Id.Equals("service.feishuCli", StringComparison.OrdinalIgnoreCase)
            && SuiteUpdateLauncher.IsTarget(AppContext.BaseDirectory, _skillDir, _ctiHome))
            return RuntimeUpdateCandidate.Disabled("请使用顶部更新中心，安装已验证的运行版。");
        if (!RuntimeUpdateSupport.SupportsSurface(manifest.Update, "service"))
        {
            return null;
        }

        var installRoot = ExpandManifestValue(string.IsNullOrWhiteSpace(manifest.Cwd) ? manifest.Source : manifest.Cwd);
        var source = ExpandManifestValue(manifest.Source);
        var sourceHint = ExpandManifestValue(manifest.Update?.SourceRootHint ?? "");
        return RuntimeUpdateCandidate.Resolve(
            manifest.Update!,
            new UpdateResolutionInputs(
                manifest.Id,
                manifest.DisplayName,
                installRoot,
                source,
                _suiteRoot,
                sourceHint,
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)), _fleet.IsChild);
    }

    private RuntimeUpdateCandidate? ResolveManifestUpdatePlan(string manifestPath, string installRoot, string source)
    {
        if (string.IsNullOrWhiteSpace(manifestPath) || !File.Exists(manifestPath))
        {
            return null;
        }

        JsonObject root;
        try
        {
            root = LoadManifestNode(manifestPath);
        }
        catch
        {
            return null;
        }

        var update = RuntimeUpdateSupport.ParseUpdateDefinition(root);
        if (!RuntimeUpdateSupport.SupportsSurface(update, "extension"))
        {
            return null;
        }

        return RuntimeUpdateCandidate.Resolve(
            update!,
            new UpdateResolutionInputs(
                $"extension.{manifestPath}",
                root["displayName"]?.GetValue<string?>()?.Trim() ?? "",
                installRoot,
                source,
                _suiteRoot,
                ExpandManifestValue(update!.SourceRootHint),
                Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)), _fleet.IsChild);
    }

    private RuntimeUnitContract BuildCodexRuntimeUnit(RuntimeUnitManifestDefinition manifest)
    {
        var updatePlan = ResolveRuntimeUpdatePlan(manifest);
        var version = ResolveRuntimeVersion(
            manifest,
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "npm", "node_modules", "@openai", "codex"));
        return new RuntimeUnitContract(
            manifest.Id,
            manifest.Id,
            manifest.DisplayName,
            manifest.Kind,
            manifest.Category,
            ClassifyStatus("codex", _codexStatus),
            _codexStatus,
            manifest.Enabled,
            manifest.InstallState,
            ExpandManifestValue(manifest.Source),
            ExpandManifestValue(manifest.Cwd),
            version,
            manifest.Description,
            false,
            [
                new RuntimeActionContract("check", "检查", true),
                new RuntimeActionContract("update", "检查并更新", updatePlan?.CanUpdate == true, updatePlan?.Reason ?? ""),
                new RuntimeActionContract("openLocation", "打开位置", true)
            ]);
    }

    private RuntimeUnitContract BuildBridgeRuntimeUnit(RuntimeUnitManifestDefinition manifest)
    {
        var version = ResolveRuntimeVersion(manifest, _skillDir);
        return new(
            manifest.Id,
            manifest.Id,
            manifest.DisplayName,
            manifest.Kind,
            manifest.Category,
            ClassifyStatus("bridge", _bridgeStatus),
            _bridgeStatus,
            manifest.Enabled,
            manifest.InstallState,
            ExpandManifestValue(manifest.Source),
            ExpandManifestValue(manifest.Cwd),
            version,
            manifest.Description,
            false,
            [
                new RuntimeActionContract("status", "状态", true),
                new RuntimeActionContract("logs", "日志", true),
                new RuntimeActionContract("start", "启动", true),
                new RuntimeActionContract("stop", "停止", true),
                new RuntimeActionContract("restart", "重启", true),
                new RuntimeActionContract("openLocation", "打开位置", true)
            ]);
    }

    private RuntimeUnitContract BuildLocalLlmRuntimeUnit(RuntimeUnitManifestDefinition manifest)
    {
        var version = ResolveRuntimeVersion(manifest, _skillDir);
        return new(
            manifest.Id,
            manifest.Id,
            manifest.DisplayName,
            manifest.Kind,
            manifest.Category,
            ClassifyStatus("localLlm", _localLlmStatus),
            _localLlmStatus,
            manifest.Enabled,
            File.Exists(_localLlmStartScript) ? manifest.InstallState : "missing",
            ExpandManifestValue(manifest.Source),
            ExpandManifestValue(manifest.Cwd),
            version,
            manifest.Description,
            false,
            [
                new RuntimeActionContract("check", "检查", true),
                new RuntimeActionContract("start", "启动", File.Exists(_localLlmStartScript)),
                new RuntimeActionContract("stop", "停止", File.Exists(_localLlmStopScript)),
                new RuntimeActionContract("openLocation", "打开位置", true)
            ]);
    }

    private RuntimeUnitContract BuildManagedToolRuntimeUnit(RuntimeUnitManifestDefinition manifest)
    {
        var updatePlan = ResolveRuntimeUpdatePlan(manifest);
        var isLark = manifest.Id.Equals("tool.larkCli", StringComparison.OrdinalIgnoreCase);
        var commandPath = isLark ? ResolveLarkCliCommandPath() : "";
        var installRoot = ResolveManagedToolInstallRoot(manifest, commandPath);
        var packageRoot = ResolveManagedToolPackageRoot(manifest, installRoot);
        var version = ResolveRuntimeVersion(manifest, packageRoot, installRoot);
        var detail = BuildManagedToolDetail(manifest, installRoot, version, updatePlan);
        var status = ManagedToolStatus(manifest.Id, installRoot, packageRoot, commandPath);
        var actions = new List<RuntimeActionContract>
        {
            new("check", "检查", true),
        };
        if (isLark)
        {
            // A configured command name can still be resolved by the CLI launcher.
            var canLogin = status == "ok" || (!Path.IsPathFullyQualified(commandPath) && Directory.Exists(installRoot));
            actions.Add(new RuntimeActionContract("login", "登录/授权", canLogin, canLogin ? "打开官方 lark-cli 登录窗口" : "尚未检测到 lark-cli 程序"));
        }
        actions.Add(new RuntimeActionContract("update", "检查并更新", updatePlan?.CanUpdate == true, updatePlan?.Reason ?? ""));
        actions.Add(new RuntimeActionContract("openLocation", "打开位置", Directory.Exists(installRoot)));
        return new RuntimeUnitContract(
            manifest.Id,
            manifest.Id,
            manifest.DisplayName,
            manifest.Kind,
            manifest.Category,
            status,
            detail,
            manifest.Enabled,
            manifest.InstallState,
            ExpandManifestValue(manifest.Source),
            installRoot,
            version,
            manifest.Description,
            false,
            actions.ToArray());
    }

    private string ResolveManagedToolInstallRoot(RuntimeUnitManifestDefinition manifest, string? commandPath = null)
    {
        var installRoot = ExpandManifestValue(string.IsNullOrWhiteSpace(manifest.Cwd) ? manifest.Source : manifest.Cwd);
        if (string.Equals(manifest.Id, "tool.larkCli", StringComparison.OrdinalIgnoreCase))
        {
            commandPath ??= ResolveLarkCliCommandPath();
            if (Path.IsPathFullyQualified(commandPath) && File.Exists(commandPath))
            {
                installRoot = Path.GetDirectoryName(commandPath) ?? installRoot;
            }
        }
        return installRoot;
    }

    private Task<string> StartLarkCliLoginAsync()
    {
        var commandPath = ResolveLarkCliCommandPath().Trim();
        if (string.IsNullOrWhiteSpace(commandPath))
        {
            throw new InvalidOperationException("未找到官方 lark-cli，无法打开登录入口。");
        }

        var startInfo = new ProcessStartInfo
        {
            WorkingDirectory = Directory.Exists(_ctiHome)
                ? _ctiHome
                : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            UseShellExecute = true,
            WindowStyle = ProcessWindowStyle.Normal,
        };
        var extension = Path.GetExtension(commandPath);
        if (extension.Equals(".ps1", StringComparison.OrdinalIgnoreCase))
        {
            startInfo.FileName = "powershell.exe";
            startInfo.Arguments = $"-NoLogo -NoProfile -ExecutionPolicy Bypass -Command \"& {QuotePowerShellLiteral(commandPath)} 'auth' 'login'\"";
        }
        else if (extension.Equals(".cmd", StringComparison.OrdinalIgnoreCase)
                 || extension.Equals(".bat", StringComparison.OrdinalIgnoreCase))
        {
            startInfo.FileName = "cmd.exe";
            startInfo.Arguments = $"/d /k \"\"{commandPath.Replace("\"", "\\\"")}\" auth login\"";
        }
        else if (Path.IsPathFullyQualified(commandPath))
        {
            startInfo.FileName = commandPath;
            startInfo.Arguments = "auth login";
        }
        else
        {
            startInfo.FileName = "cmd.exe";
            startInfo.Arguments = "/d /k lark-cli auth login";
        }

        if (_fleet.IsChild)
        {
            startInfo.UseShellExecute = false;
            BotFleet.ApplyChildEnvironment(startInfo.Environment, _ctiHome);
        }
        var process = Process.Start(startInfo)
            ?? throw new InvalidOperationException("无法打开官方 lark-cli 登录窗口。");
        AddWebActivity("info", "飞书授权", $"已打开官方 lark-cli 登录窗口（PID={process.Id}）。完成后点击“检查”确认身份。");
        return Task.FromResult("已打开官方 lark-cli 登录窗口；完成授权后点击“检查”。");
    }

    private string BuildManagedToolDetail(
        RuntimeUnitManifestDefinition manifest,
        string installRoot,
        string version,
        RuntimeUpdateCandidate? updatePlan,
        string? runtimeProbe = null)
    {
        var lines = new List<string>
        {
            Directory.Exists(installRoot) ? $"已检测到 {manifest.DisplayName} 安装目录。" : $"未检测到 {manifest.DisplayName} 安装目录。",
            $"版本: {FormatRuntimeVersionLabel(version)}",
            $"路径: {installRoot}"
        };

        if (!string.IsNullOrWhiteSpace(runtimeProbe))
        {
            lines.Add(runtimeProbe.Trim());
        }

        if (updatePlan is not null) lines.Add(updatePlan.Reason);

        return string.Join(Environment.NewLine, lines);
    }

    private static string ResolveManagedToolPackageRoot(RuntimeUnitManifestDefinition manifest, string installRoot)
    {
        var packageName = manifest.Update?.PackageName?.Trim() ?? "";
        if (string.IsNullOrWhiteSpace(packageName)) return installRoot;
        return Path.Combine(
            installRoot,
            "node_modules",
            packageName.Replace('/', Path.DirectorySeparatorChar));
    }

    private async Task<string> RunUpdatePlanAsync(RuntimeUpdateCandidate candidate, CancellationToken requestCancellation)
    {
        RequireViewAction("update");
        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(requestCancellation, _panelCommandLifetime.Token);
        return await candidate.CheckAndApplyAsync(ApplyCheckedUpdateAsync, cancellation.Token);
    }

    private async Task ApplyCheckedUpdateAsync(ResolvedUpdatePlan plan, CancellationToken cancellation)
    {
        RequireViewAction("update");
        cancellation.ThrowIfCancellationRequested();
        foreach (var step in plan.Steps)
        {
            var result = await RunProcessAsync(step.FileName, step.Arguments, step.WorkingDirectory, timeoutMs: 300000);
            AppendCommand(step.Description, result);
            if (result.ExitCode != 0)
            {
                throw new InvalidOperationException(FirstNonEmptyLine(result.Stderr) ?? FirstNonEmptyLine(result.Stdout) ?? $"更新步骤失败：{step.Description}");
            }
        }

        foreach (var unitId in plan.PostCheckUnitIds)
        {
            await RunPostUpdateCheckAsync(unitId);
        }
    }

    private async Task RunPostUpdateCheckAsync(string unitId)
    {
        if (string.IsNullOrWhiteSpace(unitId))
        {
            return;
        }

        switch (unitId)
        {
            case "service.codex":
                await CheckCodexAsync(true);
                return;
            case "service.bridge":
                await CheckBridgeAsync();
                return;
            case "service.localLlm":
                await CheckLocalLlmAsync(true);
                return;
        }
    }

    private string ResolveRuntimeVersion(RuntimeUnitManifestDefinition manifest, params string[] packageCandidates)
    {
        if (!string.IsNullOrWhiteSpace(manifest.Version))
        {
            return manifest.Version.Trim();
        }

        foreach (var candidate in packageCandidates)
        {
            var version = TryReadPackageVersion(candidate);
            if (!string.IsNullOrWhiteSpace(version))
            {
                return version;
            }
        }

        return "";
    }

    internal static string TryReadPackageVersion(string pathOrDirectory)
    {
        if (string.IsNullOrWhiteSpace(pathOrDirectory))
        {
            return "";
        }

        try
        {
            var packageJsonPath = pathOrDirectory;
            if (Directory.Exists(pathOrDirectory))
            {
                packageJsonPath = Path.Combine(pathOrDirectory, "package.json");
            }

            if (!File.Exists(packageJsonPath))
            {
                return "";
            }

            var root = JsonNode.Parse(File.ReadAllText(packageJsonPath, Encoding.UTF8)) as JsonObject;
            return root?["version"]?.GetValue<string?>()?.Trim() ?? "";
        }
        catch
        {
            return "";
        }
    }

    private static string FormatRuntimeVersionLabel(string version)
        => string.IsNullOrWhiteSpace(version)
            ? "未标注版本"
            : $"v{version.Trim()}";

    internal static string ManagedToolStatus(string id, string installRoot, string packageRoot, string commandPath)
    {
        if (id.Equals("tool.larkCli", StringComparison.OrdinalIgnoreCase))
            return Path.IsPathFullyQualified(commandPath) && File.Exists(commandPath) ? "ok" : "warning";
        if (!Directory.Exists(installRoot)) return "error";
        if (id.Equals("service.feishuCli", StringComparison.OrdinalIgnoreCase))
            return File.Exists(Path.Combine(installRoot, "dist", "daemon.mjs")) ? "ok" : "warning";
        return File.Exists(Path.Combine(packageRoot, "package.json")) ? "ok" : "warning";
    }

    internal static bool CopyInstallNeedsUpdate(string sourceRoot, string installRoot, CancellationToken cancellation)
    {
        if (!Directory.Exists(sourceRoot) || !Path.IsPathFullyQualified(installRoot) || !Directory.Exists(installRoot))
            throw new InvalidOperationException("无法定位复制安装的源目录或目标目录，未执行更新。");
        foreach (var relativePath in new[] { "package.json", "package-lock.json", "SKILL.md", Path.Combine("dist", "daemon.mjs"), Path.Combine("scripts", "daemon.ps1"), Path.Combine("scripts", "workflow-drain.ps1"), Path.Combine("scripts", "supervisor-windows.ps1") })
        {
            cancellation.ThrowIfCancellationRequested();
            var sourcePath = Path.Combine(sourceRoot, relativePath);
            var targetPath = Path.Combine(installRoot, relativePath);
            if (!File.Exists(sourcePath) && !File.Exists(targetPath))
            {
                continue;
            }

            if (!File.Exists(sourcePath) || !File.Exists(targetPath))
            {
                return true;
            }

            if (!string.Equals(ComputeUpdateProbeSha256(sourcePath), ComputeUpdateProbeSha256(targetPath), StringComparison.OrdinalIgnoreCase))
            {
                return true;
            }
        }

        return false;
    }

    private static string ComputeUpdateProbeSha256(string path)
    {
        using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var sha = System.Security.Cryptography.SHA256.Create();
        return Convert.ToHexString(sha.ComputeHash(stream));
    }
}
