using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

// Only the local panel selects these directories. Requests carry opaque ids,
// never homes, process arguments, endpoints, App Secrets or executable paths.
internal sealed class BotFleet
{
    internal const string DefaultId = "default";
    private const string Container = "bot-instances";
    private const int Limit = 16;
    private static readonly UTF8Encoding Utf8 = new(false, true);
    private static readonly JsonSerializerOptions Options = new() { PropertyNameCaseInsensitive = true };
    private readonly string _root;
    private readonly string _workspaces;
    internal string CurrentId { get; }
    internal bool IsChild => CurrentId != DefaultId;
    private string Folder => Path.Combine(_root, Container);
    private static bool Id(string value) => Regex.IsMatch(value, @"\A[0-9a-f]{32}\z");
    private static bool Same(string a, string b) => string.Equals(Path.TrimEndingDirectorySeparator(a),
        Path.TrimEndingDirectorySeparator(b), StringComparison.OrdinalIgnoreCase);
    private static bool Under(string a, string b) => Same(a, b)
        || a.StartsWith(Path.EndsInDirectorySeparator(b) ? b : b + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    private static string Digest(byte[] data) => Convert.ToHexStringLower(SHA256.HashData(data));
    internal static string ValidateName(string value)
    {
        if (value.Any(char.IsControl)) throw new InvalidOperationException("名称不能包含控制符。");
        value = value.Trim().Normalize();
        if (value.Length is < 1 or > 32 || Regex.IsMatch(value, @"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}#='""<>]"))
            throw new InvalidOperationException("名称须为 1–32 个字符，不能包含控制符、引号或 # = < >。");
        return value;
    }

    internal BotFleet(string home, string? workspaceRoot = null)
    {
        if (!Path.IsPathFullyQualified(home)) throw new InvalidOperationException("状态目录无效。");
        var current = new DirectoryInfo(home);
        var child = string.Equals(current.Parent?.Name, Container, StringComparison.OrdinalIgnoreCase);
        CurrentId = child ? current.Name : DefaultId;
        if (child && !Id(CurrentId)) throw new InvalidOperationException("机器人目录标识无效。");
        _root = child ? current.Parent!.Parent!.FullName : current.FullName;
        _workspaces = workspaceRoot ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            "Codex IM Workspaces", Digest(Utf8.GetBytes(_root.ToUpperInvariant()))[..12]);
        if (child)
        {
            var bot = Read(CurrentId);
            Guard(Path.Combine(bot.Home, "runtime", "webview2"));
            Guard(Path.Combine(bot.Home, "data"));
            Guard(Path.Combine(bot.Home, "memory-repo"));
            Guard(Path.Combine(bot.Home, "project-registry.json"));
            ValidateWorkspace(bot.Get("CTI_DEFAULT_WORKDIR"), bot.Get("CTI_MEMORY_REPO_DIR"));
        }
    }

    internal string Home(string id)
    {
        if (IsChild && CurrentId != id) throw new InvalidOperationException("请从主面板管理其他机器人。");
        if (id == DefaultId) return _root;
        if (!Id(id)) throw new InvalidOperationException("机器人标识无效。");
        return Path.Combine(Folder, id);
    }

    internal static void Guard(string path)
    {
        if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\") || path.IndexOfAny([';', ',']) >= 0)
            throw new InvalidOperationException("此目录不适合创建独立机器人。");
        for (string? at = path; at != null; at = Path.GetDirectoryName(at))
        {
            try
            {
                if ((File.GetAttributes(at) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidOperationException("机器人目录或文件存在重定向，已停止操作。");
            }
            catch (FileNotFoundException) { }
            catch (DirectoryNotFoundException) { }
        }
    }

    internal static byte[]? Bytes(string path, int limit = 1024 * 1024)
    {
        Guard(path);
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete);
            if (!SingleLinkFile.Check(stream.SafeFileHandle)) throw new InvalidOperationException("无法验证独立的机器人文件。");
            if (stream.Length > limit) throw new InvalidOperationException("机器人状态文件超出限制。");
            var data = new byte[(int)stream.Length];
            stream.ReadExactly(data);
            if (stream.ReadByte() >= 0) throw new IOException();
            return data;
        }
        catch (FileNotFoundException) { return null; }
        catch (DirectoryNotFoundException) { return null; }
    }

    internal sealed class Profile(string id, string home, byte[]? bytes)
    {
        public string Id => id;
        public bool Pinned => id != DefaultId || Get("CTI_BOT_PINNED_HARNESS") == "true";
        public string Home => home;
        public string Revision { get; } = bytes == null ? "missing" : Digest(bytes);
        internal List<string> Lines { get; } = bytes == null ? [] :
            Utf8.GetString(bytes).TrimStart('\uFEFF').Replace("\r\n", "\n").TrimEnd('\n').Split('\n').ToList();
        internal string Get(string key) => MainForm.ReadModelSetting(Lines, key) ?? "";
        internal void Set(string key, string value)
        {
            if (value.IndexOfAny(['\r', '\n', '\0']) >= 0) throw new InvalidOperationException("配置项必须为单行。");
            MainForm.SetUniqueEnv(Lines, key, value);
        }
        public string Name => Get("CTI_BOT_NAME") is { Length: > 0 } label ? ValidateName(label)
            : id == DefaultId ? "主机器人" : "机器人 " + id[..6];
        public string Harness => (Get("CTI_RUNTIME"), Get("CTI_DEFAULT_EXECUTOR_ID")) switch
        {
            ("codex", "deepseek") when Pinned => "deepseek",
            ("codex", "deepseek-harness") => "deepseek-harness",
            ("codex", "mavis-agent") => "minimax",
            ("codex", "codex") => "codex",
            ("claude", "claude-cli") => "claude",
            ("codex", "") when !Pinned => "codex",
            ("claude" or "", "" or "claude-cli") when !Pinned => "claude",
            _ => "custom"
        };
        internal void SetHarness(string harness)
        {
            if (harness is not ("codex" or "deepseek-harness" or "minimax" or "claude")) throw new InvalidOperationException("请选择支持的执行器。DeepSeek API 只能作为模型来源。");
            var next = harness switch { "claude" => "claude-cli", "minimax" => "mavis-agent", _ => harness };
            if (Get(ExecutorSettings.EnabledKey) is { Length: > 0 } existing)
            {
                var enabled = ExecutorSettings.ParseEnabled(existing);
                Set(ExecutorSettings.EnabledKey, enabled.Length == 1 ? next : string.Join(',', enabled.Append(next).Distinct()));
            }
            Set("CTI_BOT_PINNED_HARNESS", "true");
            Set("CTI_RUNTIME", harness == "claude" ? "claude" : "codex");
            Set("CTI_DEFAULT_EXECUTOR_ID", next);
            if (harness == "minimax") Set("CTI_MAVIS_ENABLED", "true");
        }
        internal bool UsesMiniMax => Harness == "minimax" || Get(ExecutorSettings.EnabledKey).Split(',').Contains("mavis-agent");
    }

    internal Profile Read(string id)
    {
        var home = Home(id);
        var bytes = Bytes(Path.Combine(home, "config.env"));
        var bot = new Profile(id, home, bytes);
        if (id != DefaultId && (bot.Get("CTI_BOT_ID") != id || bot.Get("CTI_MANAGED_BOT") != "true"
            || bot.Get("CTI_ENABLED_CHANNELS") != "feishu" || bot.Harness == "custom"
            || bot.Get("CTI_PROJECT_REGISTRY_PATH") is { Length: > 0 } registry && !Same(registry, Path.Combine(home, "project-registry.json"))
            || bot.Get("CTI_UPLOAD_CACHE_DIR") is { Length: > 0 } uploads && !Same(uploads, Path.Combine(home, "runtime", "uploads"))
            || !Same(bot.Get("CTI_MEMORY_REPO_DIR"), Path.Combine(home, "memory-repo"))
            || !Same(bot.Get("LARKSUITE_CLI_CONFIG_DIR"), Path.Combine(home, "runtime", "lark-cli"))
            || !bot.Get("CTI_PROJECT_DENIED_ROOTS").Split(';').Any(path => Same(path, _root))))
            throw new InvalidOperationException("机器人配置缺失或目录关联已变化，已保留原文件。");
        if (bot.Get("CTI_HOME") is { Length: > 0 } declared && !Same(declared, home))
            throw new InvalidOperationException("配置与当前面板的状态目录不一致。");
        if (id == DefaultId) ValidateMemoryRoot(bot.Get("CTI_MEMORY_REPO_DIR"));
        return bot;
    }

    private Profile[] All(List<BotFleetItem>? damaged = null)
    {
        if (IsChild) return [Read(CurrentId)];
        Guard(Folder);
        var bots = new List<Profile> { Read(DefaultId) };
        if (Directory.Exists(Folder))
        {
            foreach (var path in Directory.EnumerateDirectories(Folder).Order())
            {
                var id = Path.GetFileName(path);
                if (!Id(id)) continue;
                if (bots.Count + (damaged?.Count ?? 0) >= Limit) throw new InvalidOperationException("此面板最多管理 16 个机器人。");
                try { bots.Add(Read(id)); }
                catch when (damaged != null)
                {
                    damaged.Add(new(id, "机器人 " + id[..6], "custom", true, false, false, false, "配置无法核实，请检查该实例目录", "unavailable"));
                }
            }
        }
        return bots.ToArray();
    }

    private static bool Alive(int pid)
    {
        if (pid <= 0) return false;
        try { using var p = Process.GetProcessById(pid); return !p.HasExited; }
        catch (ArgumentException) { return false; }
    }
    internal static int Pid(string home, string file)
    {
        var raw = Bytes(Path.Combine(home, "runtime", file), 256);
        if (raw == null) return 0;
        if (int.TryParse(Utf8.GetString(raw).TrimStart('\uFEFF').Trim(), out var pid) && pid > 0) return pid;
        throw new InvalidOperationException("进程标识无法核实，请先检查对应机器人的服务状态。");
    }
    private static bool Busy(Profile bot)
    {
        var hash = Digest(Utf8.GetBytes(Path.TrimEndingDirectorySeparator(bot.Home).ToUpperInvariant()));
        foreach (var kind in new[] { "command", "supervisor", "spawn" })
            if (Mutex.TryOpenExisting($@"Global\CodexImSuite.Bridge.{kind}.{hash}", out var gate))
            {
                gate.Dispose();
                return true;
            }
        return Alive(Pid(bot.Home, "bridge.pid")) || Alive(Pid(bot.Home, "bridge-supervisor.pid"))
            || Alive(State<BridgeRuntimeStatus>(bot.Home, "status.json")?.Pid ?? 0)
            || Alive(State<BridgeRuntimeAuditRecord>(bot.Home, "bridge-runtime-audit.json")?.Pid ?? 0);
    }
    internal static T? State<T>(string home, string file) where T : class
        => Bytes(Path.Combine(home, "runtime", file)) is byte[] data
            ? JsonSerializer.Deserialize<T>(Utf8.GetString(data).TrimStart('\uFEFF'), Options) : null;
    private static string[] Members(Profile bot, string key) =>
        bot.Get(key).Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
    private static bool HasAccount(Profile bot)
    {
        var owners = Members(bot, "CTI_FEISHU_OWNER_USERS");
        var allowed = Members(bot, "CTI_FEISHU_ALLOWED_USERS");
        return bot.Get("CTI_FEISHU_APP_ID").Length > 0 && bot.Get("CTI_FEISHU_APP_SECRET").Length > 0
            && owners.Length > 0 && (bot.Id == DefaultId || owners.All(allowed.Contains))
            && Members(bot, "CTI_ENABLED_CHANNELS").Contains("feishu");
    }

    private static bool OwnerRolesMatch(Profile bot)
    {
        if (bot.Id == DefaultId) return true;
        var policy = new PermissionSnapshotFile(Path.Combine(bot.Home, "data", "permissions.json")).Read();
        var entries = policy.Subjects.Where(IsFeishu).ToArray();
        var owners = entries.Where(s => s.Role.Trim().Equals("owner", StringComparison.OrdinalIgnoreCase))
            .Select(s => s.UserId.Trim()).ToHashSet(StringComparer.Ordinal);
        return entries.Select(s => s.UserId.Trim()).Distinct().Count() == entries.Length
            && owners.SetEquals(Members(bot, "CTI_FEISHU_OWNER_USERS"));
    }

    private static bool IsFeishu(PermissionSubject subject) =>
        subject.ChannelType.Trim().ToLowerInvariant() is "feishu" or "lark";
    private static bool HasHarness(Profile bot) => bot.Harness switch
    {
        "deepseek" => DeepSeek.Blocker(bot) == null,
        "deepseek-harness" => DshModelAccess.Blocker(bot) == null,
        "minimax" => bot.Get("CTI_MAVIS_ENABLED") == "true" && ValidMavis(bot.Get("CTI_MAVIS_CLI_PATH")),
        _ => true
    };
    private static BotFleetItem Present(Profile bot)
    {
        var ready = false;
        var running = false;
        var connected = false;
        string detail;
        try
        {
            var account = HasAccount(bot) && OwnerRolesMatch(bot);
            ready = account && HasHarness(bot);
            var status = State<BridgeRuntimeStatus>(bot.Home, "status.json");
            var audit = State<BridgeRuntimeAuditRecord>(bot.Home, "bridge-runtime-audit.json");
            var pid = Pid(bot.Home, "bridge.pid");
            running = status?.Running == true && pid > 0 && pid == status.Pid && MainForm.IsBridgeProcessAlive(pid);
            connected = running && !string.IsNullOrWhiteSpace(status!.RunId) && status.Channels?.Contains("feishu") == true
                && BridgePanelStatus.Create(status, audit, true, DateTimeOffset.UtcNow).Connection == "connected";
            detail = !account ? "请先配置飞书应用并核对 Owner 权限"
                : bot.Harness == "deepseek" && DeepSeek.Blocker(bot) is string blocker ? blocker
                : bot.Harness == "deepseek-harness" && DshModelAccess.Blocker(bot) is string dshBlocker ? dshBlocker
                : !ready ? "请选择 MCode 命令行入口或兼容的 Mavis"
                : connected ? "飞书已连接" : running ? "等待飞书连接或新心跳" : Busy(bot) ? "服务正在切换或身份待核实" : "已停止";
            if (bot.Harness == "deepseek" && DeepSeek.Label(bot) is string label)
                detail = "Codex · 旧模型来源 " + label + " · " + detail;
            if (ready && bot.Harness == "deepseek-harness")
                detail += " · 已检测到 DeepSeek Harness，模型可用性以实际回执为准";
            if (bot.UsesMiniMax && bot.Harness != "minimax" && !ValidMavis(bot.Get("CTI_MAVIS_CLI_PATH")))
                detail += " · MiniMax Code 待配置命令行入口";
            if (ready && bot.Harness == "minimax")
                detail += Path.GetFileName(bot.Get("CTI_MAVIS_CLI_PATH")).StartsWith("mavis.", StringComparison.OrdinalIgnoreCase)
                    ? " · Mavis 可写项目开发" : " · MCode 轻量文字问答";
        }
        catch { detail = "运行状态暂时无法核实"; }
        return new(bot.Id, bot.Name, bot.Harness, bot.Pinned, running, connected, ready, detail, bot.Revision);
    }
    internal BotFleetSnapshot List()
    {
        var damaged = new List<BotFleetItem>();
        return new(CurrentId, !IsChild, All(damaged).Select(Present).Concat(damaged).ToArray());
    }


    internal static bool ValidMavis(string path)
    {
        try
        {
            Guard(path);
            if (!File.Exists(path)) return false;
            var name = Path.GetFileName(path).ToLowerInvariant();
            if (name == "mavis.exe") return true;
            if (name is "mavis.cmd" or "mavis.bat")
                return Bytes(path, 65536) is { } shim && Utf8.GetString(shim).Split('\n')
                    .Any(line => Regex.IsMatch(line.Trim(), @"\A(?!@|rem\b|set\b|chcp\b).+\s+%\*\z", RegexOptions.IgnoreCase));
            if (name is not ("mcode.cmd" or "cli.js")) return false;
            var package = Path.GetDirectoryName(path)!;
            if (name == "mcode.cmd")
            {
                if (Bytes(Path.Combine(package, "current"), 256) is { } marker)
                {
                    var release = Utf8.GetString(marker).TrimStart('\uFEFF').Trim();
                    if (!Regex.IsMatch(release, @"\A[A-Za-z0-9][A-Za-z0-9._-]{0,126}(?<!\.)\z")) return false;
                    package = Path.Combine(package, "releases", release);
                }
                package = Path.Combine(package, "node_modules", "@minimax-ai", "code");
            }
            var cli = Path.Combine(package, "cli.js");
            Guard(cli);
            if (!File.Exists(cli) || Bytes(Path.Combine(package, "package.json"), 262144) is not { } bytes) return false;
            using var document = JsonDocument.Parse(bytes);
            var root = document.RootElement;
            return root.GetProperty("name").GetString() == "@minimax-ai/code" &&
                Regex.IsMatch(root.GetProperty("version").GetString() ?? "", @"\A0\.8\.(0|[1-9][0-9]*)\z") &&
                root.GetProperty("bin").GetProperty("mcode").GetString() is "cli.js" or "./cli.js";
        }
        catch { return false; }
    }

    internal static string SuggestMiniMax(string saved)
    {
        var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return new[] { saved, Path.Combine(profile, ".minimax-code", "mcode.cmd"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "npm", "mcode.cmd"),
            Path.Combine(profile, ".mavis", "bin", "mavis.cmd") }.FirstOrDefault(ValidMavis) ?? "";
    }

    internal T Exclusive<T>(Func<T> action)
    {
        using var gate = new Mutex(false, @"Local\CodexImSuite.BotFleet." + Digest(Utf8.GetBytes(_root.ToUpperInvariant())));
        try { if (!gate.WaitOne(2000)) throw new InvalidOperationException("配置正在保存，请稍后刷新。"); }
        catch (AbandonedMutexException) { /* all files are re-read below */ }
        try { return action(); }
        finally { gate.ReleaseMutex(); }
    }

    private void RequireManager()
    {
        if (IsChild) throw new InvalidOperationException("请从主面板管理所有机器人。");
    }

    private static void CheckRevision(Profile bot, string revision)
    {
        if (bot.Revision != revision) throw new InvalidOperationException("此机器人配置已变化，请刷新后重试。");
    }

    private static void Unique(Profile bot, IEnumerable<Profile> others)
    {
        var app = bot.Get("CTI_FEISHU_APP_ID");
        foreach (var other in others.Where(o => o.Id != bot.Id))
        {
            if (string.Equals(other.Name, bot.Name, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("机器人名称已使用，请换一个名称。");
            if (app.Length > 0 && string.Equals(other.Get("CTI_FEISHU_APP_ID"), app, StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("此飞书应用已关联另一台机器人，请使用不同的应用。");
        }
    }

    internal void SaveCurrent(Profile bot) => Exclusive(() =>
    {
        if (bot.Id != CurrentId || !Same(bot.Home, Home(CurrentId)))
            throw new InvalidOperationException("不能跨机器人保存配置。");
        Save(bot);
        return true;
    });

    private void Save(Profile bot)
    {
        if (bot.Id == CurrentId) ValidateMemoryRoot(bot.Get("CTI_MEMORY_REPO_DIR"));
        if (bot.Lines.Any(line => line.IndexOfAny(['\r', '\n', '\0']) >= 0))
            throw new InvalidOperationException("配置项必须为单行。");
        var path = Path.Combine(bot.Home, "config.env");
        var current = Bytes(path);
        CheckRevision(bot, current == null ? "missing" : Digest(current));
        MainForm.WriteUtf8TextAtomic(path, string.Join(Environment.NewLine, bot.Lines) + Environment.NewLine);
    }

    internal string Create(string name, string harness) => Exclusive(() =>
    {
        RequireManager();
        var bots = All();
        if (bots.Length >= Limit) throw new InvalidOperationException("此面板最多管理 16 个机器人。");
        var id = Guid.NewGuid().ToString("N");
        var bot = new Profile(id, Home(id), null);
        bot.Set("CTI_BOT_NAME", ValidateName(name));
        bot.SetHarness(harness);
        Unique(bot, bots);
        var work = Path.Combine(_workspaces, id);
        var memory = bots[0].Get("CTI_MEMORY_REPO_DIR");
        if (memory.Length == 0) memory = @"E:\cli-md";
        if (!Path.IsPathFullyQualified(memory) || memory.IndexOfAny([';', ',']) >= 0)
            throw new InvalidOperationException("请先核实主机器人的记忆目录。");
        memory = ProjectRegistryEditor.LocalPath(memory);
        Guard(bot.Home);
        Guard(work);
        if (Under(work, _root) || Under(_root, work) || Under(work, memory) || Under(memory, work)
            || Directory.Exists(bot.Home) || Directory.Exists(work)) throw new InvalidOperationException("独立工作区与已有目录冲突。");
        bot.Set("CTI_MANAGED_BOT", "true");
        bot.Set("CTI_BOT_ID", id);
        bot.Set("CTI_ENABLED_CHANNELS", "feishu");
        bot.Set("CTI_CODEX_MODEL_SOURCE", "official");
        bot.Set("CTI_CODEX_ROUTING_MODE", "manual");
        bot.Set("CTI_DEFAULT_MODE", "code");
        bot.Set("CTI_MEMORY_REPO_DIR", Path.Combine(bot.Home, "memory-repo"));
        bot.Set("CTI_DEFAULT_WORKDIR", work);
        bot.Set("CTI_PROJECT_DENIED_ROOTS", _root + ";" + memory);
        bot.Set("LARKSUITE_CLI_CONFIG_DIR", Path.Combine(bot.Home, "runtime", "lark-cli"));
        bot.Set("CTI_CONTROL_API_ENABLED", "false");
        bot.Set("CTI_FORCE_RESTART_WITH_ACTIVE_WORKFLOWS", "false");
        var port = Enumerable.Range(17322, 79).First(n => bots.All(b => b.Get("CTI_FEISHU_OAUTH_CALLBACK_PORT") != n.ToString()));
        bot.Set("CTI_FEISHU_OAUTH_CALLBACK_PORT", port.ToString());
        Directory.CreateDirectory(work);
        Guard(work);
        // A failed creation is never picked up as a valid instance.
        var staging = Path.Combine(Folder, ".new-" + id);
        Guard(staging);
        if (Directory.Exists(staging)) throw new InvalidOperationException("创建位置已被占用。");
        Directory.CreateDirectory(staging);
        Guard(staging);
        MainForm.WriteUtf8TextAtomic(Path.Combine(staging, "config.env"), string.Join(Environment.NewLine, bot.Lines) + Environment.NewLine);
        // Register only the new empty workspace. The existing project editor can
        // now change its access without granting a broad legacy parent directory.
        MainForm.WriteUtf8TextAtomic(Path.Combine(staging, "project-registry.json"), JsonSerializer.Serialize(new
        {
            schema = "codex-im-suite/project-registry/v1",
            projects = new[] { new { id = "default", displayName = "独立工作区", type = "generic", enabled = true,
                workspaceRoot = work, accessMode = "read_write" } }
        }));
        Guard(bot.Home);
        Directory.Move(staging, bot.Home);
        return id;
    });

    internal void Edit(string id, string revision, string name, string harness) => Exclusive(() =>
    {
        RequireManager();
        var bot = Read(id);
        CheckRevision(bot, revision);
        if (bot.Harness != harness)
        {
            if (Busy(bot)) throw new InvalidOperationException("请先停止这台机器人，再切换执行后端。");
            bot.SetHarness(harness);
        }
        bot.Set("CTI_BOT_NAME", ValidateName(name));
        Unique(bot, All());
        Save(bot);
        return true;
    });

    internal record Account(string AppId, string Secret, string Owner, string Mavis,
        string DeepSeekModel = "", string DeepSeekKey = "", bool ClearDeepSeekKey = false);
    internal Profile ForSetup(string id, string revision)
    {
        RequireManager();
        var bot = Read(id);
        CheckRevision(bot, revision);
        if (Busy(bot)) throw new InvalidOperationException("请先停止这台机器人，再配置接入。");
        return bot;
    }
    private static void SetCredentials(Profile bot, string appId, string secret)
    {
        var app = appId.Trim();
        var old = bot.Get("CTI_FEISHU_APP_ID");
        if (old.Length > 0 && old != app) throw new InvalidOperationException("已有绑定不能改为其他应用，请添加新机器人。");
        if (secret.Length == 0 && old.Length > 0) secret = bot.Get("CTI_FEISHU_APP_SECRET");
        FeishuApplicationOwner.Validate(app, secret);
        bot.Set("CTI_FEISHU_APP_ID", app);
        if (secret != bot.Get("CTI_FEISHU_APP_SECRET")) bot.Set("CTI_FEISHU_APP_SECRET", secret);
    }

    internal async Task<FeishuOwnerCandidate> SuggestOwnerAsync(string id, string revision, string appId, string secret,
        CancellationToken ct, HttpMessageHandler? handler = null)
    {
        Profile Check()
        {
            ct.ThrowIfCancellationRequested();
            var profile = ForSetup(id, revision);
            if (profile.Get("CTI_FEISHU_OWNER_USERS").Length > 0)
                throw new InvalidOperationException("此机器人已有管理员，请到权限页管理。");
            SetCredentials(profile, appId, secret);
            Unique(profile, All());
            return profile;
        }
        var bot = Check();
        var result = await FeishuApplicationOwner.LookupAsync(bot.Get("CTI_FEISHU_APP_ID"),
            bot.Get("CTI_FEISHU_APP_SECRET"), ct, handler).ConfigureAwait(false);
        Check();
        return result;
    }

    internal void Configure(string id, string revision, Account input, FeishuOwnerCandidate? confirmed = null) => Exclusive(() =>
    {
        var bot = ForSetup(id, revision);
        SetCredentials(bot, input.AppId, input.Secret);
        if (confirmed != null && (bot.Get("CTI_FEISHU_OWNER_USERS").Length > 0 ||
            !confirmed.Matches(bot.Get("CTI_FEISHU_APP_ID"), bot.Get("CTI_FEISHU_APP_SECRET"), input.Owner)))
            throw new InvalidOperationException("应用或管理员已变更，请重新识别并核对。");
        PermissionSnapshotFile? bootstrap = null;
        PermissionSnapshot? snapshot = null;
        if (bot.Get("CTI_FEISHU_OWNER_USERS").Length == 0)
        {
            var owner = input.Owner.Trim();
            if (!FeishuApplicationOwner.IsOpenId(owner)) throw new InvalidOperationException("请自动识别，或填写此应用下本人的 Open ID（ou_…）。");
            bootstrap = new PermissionSnapshotFile(Path.Combine(bot.Home, "data", "permissions.json"));
            snapshot = bootstrap.Read();
            var existing = snapshot.Subjects.Where(IsFeishu).ToArray();
            if (bot.Get("CTI_FEISHU_ALLOWED_USERS").Length > 0 || (existing.Length > 0 &&
                !(existing.Length == 1 && existing[0].Role == "owner" && existing[0].UserId == owner &&
                  existing[0].Source == "fleet-bootstrap")))
                throw new InvalidOperationException("已有飞书成员，请先在这台机器人的权限页核对 Owner。");
            if (existing.Length == 0)
            {
                var now = DateTime.UtcNow.ToString("O");
                snapshot.UpdatedAt = now;
                snapshot.Subjects.Add(new PermissionSubject { ChannelType = "feishu", Role = "owner", UserId = owner,
                    DisplayName = confirmed?.Name ?? "", Source = "fleet-bootstrap", FirstSeenAt = now, LastSeenAt = now, UpdatedAt = now });
            }
            else bootstrap = null;
            bot.Set("CTI_FEISHU_OWNER_USERS", owner);
            bot.Set("CTI_FEISHU_ALLOWED_USERS", owner);
        }
        if (bot.UsesMiniMax && input.Mavis.Length > 0)
        {
            if (!ValidMavis(input.Mavis)) throw new InvalidOperationException("请选择 MCode CLI 0.8.x 的 mcode.cmd、官方 cli.js 或兼容的 Mavis；mcode-tools 不能执行对话。");
            bot.Set("CTI_MAVIS_CLI_PATH", input.Mavis);
            bot.Set("CTI_MAVIS_ENABLED", "true");
        }
        if (bot.Harness == "deepseek") DeepSeek.Configure(bot, input);
        else if (input.DeepSeekKey.Length > 0 || input.DeepSeekModel.Length > 0 || input.ClearDeepSeekKey)
            throw new InvalidOperationException("旧 DeepSeek API 密钥仅允许原有配置维护。新模型请在设置页接入。");
        if (!HasAccount(bot)) throw new InvalidOperationException("此实例未启用飞书渠道，请先核对渠道配置。");
        Unique(bot, All());
        // Validate all fields before writing either file. If writing config fails,
        // a retry must supply the identical Owner; no running app is rebound.
        if (bootstrap != null) bootstrap.Write(snapshot!);
        if (!OwnerRolesMatch(bot)) throw new InvalidOperationException("Owner 与权限记录不一致，请先在该机器人面板核对角色。");
        Save(bot);
        return true;
    });

    internal void AssertStart()
    {
        var bot = Read(CurrentId);
        var list = bot.Get(ExecutorSettings.EnabledKey);
        var enabled = list.Length == 0 ? Array.Empty<string>() : ExecutorSettings.ParseEnabled(list);
        if (enabled.Length > 0 && (!enabled.Contains(bot.Get("CTI_DEFAULT_EXECUTOR_ID")) || bot.Harness == "custom"))
            throw new InvalidOperationException("默认执行器或运行引擎与已启用列表不匹配，请在设置页核对。");
        if (!IsChild && !bot.Pinned) return;
        Unique(bot, new BotFleet(_root).All());
        if (bot.Harness == "deepseek") DeepSeek.AssertReady(bot);
        // An unavailable executor must not prevent other enabled routes from starting.
        if (!HasAccount(bot) || (bot.Harness != "deepseek-harness" && enabled.Length < 2 && !HasHarness(bot))
            || bot.Harness == "custom" || !OwnerRolesMatch(bot))
            throw new InvalidOperationException("请先在「机器人管理」中完成本机接入，再启动。");
        if (!IsChild) return;
        ValidateWorkspace(bot.Get("CTI_DEFAULT_WORKDIR"), bot.Get("CTI_MEMORY_REPO_DIR"));
        if (!Directory.Exists(bot.Get("CTI_DEFAULT_WORKDIR"))) throw new InvalidOperationException("工作区暂时不可用。");
    }

    internal void ValidateWorkspace(string work, string memory)
    {
        if (!IsChild) return;
        Guard(work);
        var path = ProjectRegistryEditor.LocalPath(work);
        var bot = Read(CurrentId);
        if (!Same(memory, Path.Combine(bot.Home, "memory-repo")) ||
            bot.Get("CTI_PROJECT_DENIED_ROOTS").Split(';', StringSplitOptions.RemoveEmptyEntries)
                .Any(root => Under(path, root) || Under(root, path)))
            throw new InvalidOperationException("请使用独立记忆目录，并把工作区设在受保护目录之外。");
    }

    internal void ValidateMemoryRoot(string configured)
    {
        var path = configured.Trim();
        if (IsChild)
        {
            if (!Path.IsPathFullyQualified(path) || !Same(Path.GetFullPath(path), Path.Combine(Home(CurrentId), "memory-repo")))
                throw new InvalidOperationException("请使用当前机器人的独立记忆目录。");
            return;
        }
        var memory = ProjectRegistryEditor.LocalPath(path.Length == 0 ? @"E:\cli-md" : path, allowDrive: true);
        if (Under(memory, Folder) || Under(Folder, memory))
            throw new InvalidOperationException("主机器人记忆目录不能位于子机器人目录内，也不能包含子机器人目录。");
    }

    // This capability belongs to the desktop that was opened at the primary
    // root. A panel launched directly at a child cannot acquire it by passing
    // "default", a sibling id or a path.
    internal BotFleet OpenView(string id)
    {
        RequireManager();
        var bot = Read(id);
        return id == DefaultId ? this : new BotFleet(bot.Home, _workspaces);
    }

    internal BotFleetSnapshot Switcher(BotFleet view)
    {
        RequireManager();
        if (!Same(view._root, _root)) throw new InvalidOperationException("机器人不属于当前面板。");
        return List() with { CurrentId = view.CurrentId, CanManage = !view.IsChild };
    }

    internal static bool IsChildHome(string? home) =>
        !string.IsNullOrWhiteSpace(home) && Path.IsPathFullyQualified(home) &&
        string.Equals(new DirectoryInfo(home).Parent?.Name, Container, StringComparison.OrdinalIgnoreCase);

    // Previously the second panel process had a clean environment. Keep that
    // boundary for every child CLI without mutating the desktop process.
    internal static void ApplyChildEnvironment(IDictionary<string, string?> variables, string home)
    {
        if (!IsChildHome(home) || !Id(new DirectoryInfo(home).Name))
            throw new InvalidOperationException("机器人状态目录无效。");
        Guard(Path.Combine(home, "runtime", "lark-cli"));
        variables.Clear();
        foreach (var key in new[] { "SystemRoot", "WINDIR", "USERPROFILE", "USERNAME", "USERDOMAIN", "APPDATA",
            "LOCALAPPDATA", "TEMP", "TMP", "PATH", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)", "ProgramData",
            "ComSpec", "SystemDrive", "HOMEDRIVE", "HOMEPATH", "PROCESSOR_ARCHITECTURE" })
            if (Environment.GetEnvironmentVariable(key) is { } value) variables[key] = value;
        variables["CTI_HOME"] = home;
        variables["LARKSUITE_CLI_CONFIG_DIR"] = Path.Combine(home, "runtime", "lark-cli");
    }

    internal static string WindowKey(string home) => @"Local\CodexImSuite.BotWindow." +
        Digest(Utf8.GetBytes(Path.TrimEndingDirectorySeparator(home).ToUpperInvariant()));
}
