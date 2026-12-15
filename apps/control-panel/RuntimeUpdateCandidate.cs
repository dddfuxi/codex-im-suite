using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

// A list entry describes local eligibility only. The check belongs to the
// explicit action and never grants a later, separately dispatched update.
internal sealed class RuntimeUpdateCandidate
{
    private readonly ResolvedUpdatePlan _plan;
    private readonly string _package;
    private readonly string _installRoot;
    internal bool CanUpdate => _plan.CanUpdate;
    internal string Reason => CanUpdate ? "确认后检查版本，仅在有更新时执行。" : _plan.Reason;

    private RuntimeUpdateCandidate(ResolvedUpdatePlan plan, string package, string installRoot)
        => (_plan, _package, _installRoot) = (plan, package, installRoot);

    internal static RuntimeUpdateCandidate Disabled(string reason)
        => new(new(false, "", reason, "", [], "", []), "", "");

    internal static RuntimeUpdateCandidate Resolve(UpdatePolicyDefinition policy, UpdateResolutionInputs input, bool child)
    {
        if (child) return Disabled(MainForm.SharedActionReason);
        if (policy.Kind == "npm_global_package" && (policy.PackageName.Length > 214 ||
            !Regex.IsMatch(policy.PackageName, @"\A(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*\z")))
            return Disabled("无效的 npm 软件包名称。");
        var plan = RuntimeUpdateSupport.ResolveUpdatePlan(policy, input);
        if (plan.TemplateKind == "suite_live_sync") return Disabled("请使用主面板更新中心安装已验证的运行版。");
        return new(plan, policy.PackageName, input.InstallRoot);
    }

    internal async Task<string> CheckAndApplyAsync(Func<ResolvedUpdatePlan, CancellationToken, Task> apply,
        CancellationToken cancellation, Func<RuntimeCliInvocation, Task<RuntimeCliExecutionResult>>? execute = null)
    {
        cancellation.ThrowIfCancellationRequested();
        if (!CanUpdate) throw new InvalidOperationException(Reason);
        var root = _plan.EffectiveSourceRoot;
        if (!Path.IsPathFullyQualified(root) || !Directory.Exists(root))
            throw new InvalidOperationException("未找到更新源目录，已停止更新。");

        async Task<string> ReadAsync(string file, string[] arguments)
        {
            cancellation.ThrowIfCancellationRequested();
            try
            {
                var command = new RuntimeCliInvocation(file, arguments, root,
                    new Dictionary<string, string?> { ["GIT_TERMINAL_PROMPT"] = "0", ["GCM_INTERACTIVE"] = "never" },
                    15_000, CancellationToken: cancellation, StrictUtf8: true);
                var result = await (execute ?? RuntimeCliProcess.ExecuteAsync)(command);
                cancellation.ThrowIfCancellationRequested();
                if (result.ExitCode == 0 && !string.IsNullOrWhiteSpace(result.Stdout))
                    return result.Stdout.Trim();
            }
            catch (OperationCanceledException) { throw; }
            catch (TimeoutException) { throw new InvalidOperationException("检查更新超时，未执行更新。"); }
            catch (Exception) { /* Do not expose remote responses, repository URLs or process details. */ }
            cancellation.ThrowIfCancellationRequested();
            throw new InvalidOperationException("无法确认更新版本，请检查安装来源和网络连接。");
        }

        switch (_plan.TemplateKind)
        {
            case "npm_global_package":
                var packageRoot = Path.Combine(root, "node_modules", _package.Replace('/', Path.DirectorySeparatorChar));
                var current = StableVersion(MainForm.TryReadPackageVersion(packageRoot));
                var (node, npm) = ResolveNpm();
                var latest = StableVersion(await ReadAsync(node, [npm, "view", _package, "version"]));
                if (latest == current) return $"已是最新版本 v{current}。";
                if (latest < current) return $"当前版本 v{current} 高于发布版本，未降级。";
                break;
            case "skill_git_repo":
                var branch = await ReadAsync("git.exe", ["symbolic-ref", "--quiet", "--short", "HEAD"]);
                if (branch.Contains('\n') || branch.Contains('\r') ||
                    await ReadAsync("git.exe", ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]) != $"origin/{branch}")
                    throw new InvalidOperationException("当前分支未跟踪 origin 同名分支，未执行更新。");
                var local = await ReadAsync("git.exe", ["rev-parse", "--verify", "HEAD"]);
                var reference = $"refs/heads/{branch}";
                var remote = (await ReadAsync("git.exe", ["ls-remote", "--exit-code", "--heads", "origin", reference])).Split('\t');
                if (remote.Length != 2 || remote[1] != reference || local.Length != remote[0].Length ||
                    !IsGitHash(local) || !IsGitHash(remote[0]))
                    throw new InvalidOperationException("无法核对远端提交，未执行更新。");
                if (local.Equals(remote[0], StringComparison.OrdinalIgnoreCase)) return $"已是最新提交 {local[..7]}。";
                break;
            case "skill_codex_copy":
                if (!await Task.Run(() => MainForm.CopyInstallNeedsUpdate(root, _installRoot, cancellation), cancellation))
                    return "源目录与复制安装内容一致，无需更新。";
                break;
            default:
                throw new InvalidOperationException("面板不支持此更新方式。");
        }
        cancellation.ThrowIfCancellationRequested();
        await apply(_plan, cancellation);
        return "更新步骤已完成，请核对当前版本。";
    }

    private static bool IsGitHash(string value)
        => value.Length is 40 or 64 && value.All(char.IsAsciiHexDigit);

    private static Version StableVersion(string text)
    {
        if (text.Length < 64 && Regex.IsMatch(text, @"\A[0-9]+\.[0-9]+\.[0-9]+\z")
            && Version.TryParse(text, out var result)) return result;
        throw new InvalidOperationException("无法核对 npm 稳定版本，未执行更新。");
    }

    // npm.cmd cannot be passed to CreateProcess with shell execution disabled.
    // Use the Node distribution's CLI directly, preserving each literal argument.
    private static (string Node, string Npm) ResolveNpm()
    {
        foreach (var entry in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator))
        {
            var root = entry.Trim().Trim('"');
            if (!Path.IsPathFullyQualified(root)) continue;
            var node = Path.Combine(root, "node.exe");
            var npm = Path.Combine(root, "node_modules", "npm", "bin", "npm-cli.js");
            if (File.Exists(node) && File.Exists(npm)) return (node, npm);
        }
        throw new InvalidOperationException("找不到配套的 Node 和 npm，未执行更新。");
    }
}
