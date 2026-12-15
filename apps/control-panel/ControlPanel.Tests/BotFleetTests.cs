using ClaudeToImControlPanel;
using System.Text.Json;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class BotFleetTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("cti-fleet-").FullName;
    private string Primary => Path.Combine(_dir, "state");
    private BotFleet Fleet => new(Primary, Path.Combine(_dir, "workspace"));
    private static readonly BotFleet.Account Account = new("cli_instance1", "test-secret-123", "ou_instance1", "");
    private string Add(string harness = "codex", string name = "开发一号") => Fleet.Create(name, harness);
    private string LegacyDeepSeek(string name = "开发一号")
    {
        var bot = Fleet.Read(Add("codex", name));
        bot.Set("CTI_DEFAULT_EXECUTOR_ID", "deepseek");
        bot.Set(DeepSeek.ModelKey, DeepSeek.Flash);
        new BotFleet(bot.Home).SaveCurrent(bot);
        return bot.Id;
    }
    private string Configure(string id, BotFleet.Account? account = null)
    {
        Fleet.Configure(id, Fleet.Read(id).Revision, account ?? Account);
        return Fleet.Read(id).Revision;
    }

    [Fact]
    public void EmptyPrimaryDoesNotCreateStateWhenListing()
    {
        var row = Assert.Single(Fleet.List().Bots);
        Assert.False(row.Configured);
        Assert.False(Directory.Exists(Primary));
        Assert.Throws<InvalidOperationException>(() => Fleet.Home("../outside"));
        Assert.Throws<InvalidOperationException>(() => Fleet.Create("bad\r\nCTI_HOME=evil", "codex"));
        Assert.Throws<InvalidOperationException>(() => Fleet.Create("x", "arbitrary.exe"));
    }

    [Fact]
    public void MainRenameKeepsLegacyRoutingUntilExplicitSwitch()
    {
        Directory.CreateDirectory(Primary);
        File.WriteAllText(Path.Combine(Primary, "config.env"), "CTI_RUNTIME=codex\nCTI_DEFAULT_EXECUTOR_ID=codex\n");
        var row = Assert.Single(Fleet.List().Bots);
        Fleet.Edit(row.Id, row.Revision, "主账号", "codex");
        row = Assert.Single(Fleet.List().Bots);
        Assert.False(row.Pinned);
        Fleet.Edit(row.Id, row.Revision, row.Name, "minimax");
        row = Assert.Single(Fleet.List().Bots);
        Assert.True(row.Pinned);
        Assert.Equal("minimax", row.Harness);
        Assert.Throws<InvalidOperationException>(() => Fleet.AssertStart());
    }

    [Fact]
    public void NewBotsHaveSeparateStateAndNoPrimaryCredentialsOrExtensions()
    {
        Directory.CreateDirectory(Primary);
        File.WriteAllText(Path.Combine(Primary, "config.env"), "CTI_FEISHU_APP_SECRET=primary-test-secret\nCTI_CODEX_API_KEY=private\nCTI_DEFAULT_EXECUTOR_ID=codex\nCTI_RUNTIME=codex\n");
        var one = Fleet.Read(Add());
        var two = Fleet.Read(Add("claude", "助理"));
        foreach (var key in new[] { "CTI_MEMORY_REPO_DIR", "CTI_DEFAULT_WORKDIR", "CTI_FEISHU_OAUTH_CALLBACK_PORT", "LARKSUITE_CLI_CONFIG_DIR" })
            Assert.NotEqual(one.Get(key), two.Get(key));
        Assert.DoesNotContain("primary-test-secret", string.Join(",", one.Lines));
        Assert.Empty(one.Get("CTI_CODEX_API_KEY"));
        Assert.Equal("claude-cli", two.Get("CTI_DEFAULT_EXECUTOR_ID"));
        var child = new BotFleet(one.Home);
        Assert.True(Directory.Exists(one.Get("CTI_DEFAULT_WORKDIR")));
        var project = Assert.Single(MainForm.ReadProjectEditor(one.Home, Path.Combine(_dir, "codex"), one.Lines.ToArray()).Projects);
        Assert.Equal(one.Get("CTI_DEFAULT_WORKDIR"), project.WorkspaceRoot);
        Assert.Equal("read_write", project.AccessMode);
        Assert.False(child.List().CanManage);
        Assert.Equal(one.Id, Assert.Single(child.List().Bots).Id);
        Assert.Throws<InvalidOperationException>(() => child.Read(two.Id));
        Assert.Throws<InvalidOperationException>(() => child.StartInfo(two.Id));
        Assert.Throws<InvalidOperationException>(() => child.Create("nested", "codex"));
        Assert.Throws<InvalidOperationException>(() => child.AssertStart());
        var launch = Fleet.StartInfo(one.Id);
        Assert.Equal(one.Home, launch.Environment["CTI_HOME"]);
        Assert.Equal(new[] { "CTI_HOME" }, launch.Environment.Keys.Where(k => k.StartsWith("CTI_")));
        Assert.False(launch.Environment.ContainsKey("NODE_OPTIONS"));
        Assert.False(launch.UseShellExecute);
    }

    [Fact]
    public void SetupRequiresUniqueApplicationPreservesExistingSecretAndRefusesStaleWrites()
    {
        var first = Add();
        var second = Add("codex", "其他");
        var stale = Fleet.Read(first);
        var revision = Configure(first);
        var child = new BotFleet(stale.Home);
        child.AssertStart();
        Assert.Throws<InvalidOperationException>(() => child.ValidateWorkspace(Path.GetPathRoot(Primary)!, stale.Get("CTI_MEMORY_REPO_DIR")));
        var owner = Assert.Single(new PermissionSnapshotFile(Path.Combine(stale.Home, "data", "permissions.json")).Read().Subjects);
        Assert.Equal(Account.Owner, owner.UserId);
        Assert.Equal("owner", owner.Role);
        Assert.Throws<InvalidOperationException>(() => child.ValidateWorkspace(Primary, stale.Get("CTI_MEMORY_REPO_DIR")));
        Assert.Throws<InvalidOperationException>(() => child.SaveCurrent(stale));
        Assert.Throws<InvalidOperationException>(() => Fleet.Configure(first, stale.Revision, Account));
        Assert.Throws<InvalidOperationException>(() => Configure(second));
        Assert.Throws<InvalidOperationException>(() => Configure(first, Account with { AppId = "cli_another" }));
        Assert.Throws<InvalidOperationException>(() => Configure(first, Account with { Secret = "fake\nCTI_HOME=changed" }));
        Configure(first, Account with { Secret = "", Owner = "ou_other" });
        var saved = Fleet.Read(first);
        Assert.Equal(Account.Secret, saved.Get("CTI_FEISHU_APP_SECRET"));
        Assert.Equal(Account.Owner, saved.Get("CTI_FEISHU_OWNER_USERS"));
        Assert.Equal(revision, saved.Revision);
        Assert.DoesNotContain(Account.Secret, JsonSerializer.Serialize(Fleet.List()));
        Assert.DoesNotContain(Account.Owner, JsonSerializer.Serialize(Fleet.List()));
        Assert.DoesNotContain(_dir, JsonSerializer.Serialize(Fleet.List()));
        Assert.True(Assert.Single(child.List().Bots).Configured);
        Assert.False(Assert.Single(child.List().Bots).Connected);
    }

    [Fact]
    public void ManagedStartRejectsMissingAllowListExecutorAndStaleOwner()
    {
        var id = Add();
        Configure(id);
        var bot = Fleet.Read(id);
        var child = new BotFleet(bot.Home);
        var config = Path.Combine(bot.Home, "config.env");
        File.WriteAllLines(config, bot.Lines.Where(line => !line.StartsWith("CTI_FEISHU_ALLOWED_USERS=")));
        Assert.False(Assert.Single(child.List().Bots).Configured);
        Assert.Throws<InvalidOperationException>(() => child.AssertStart());
        File.WriteAllLines(config, bot.Lines.Where(line => !line.StartsWith("CTI_DEFAULT_EXECUTOR_ID=")));
        Assert.Throws<InvalidOperationException>(() => child.AssertStart());
        File.WriteAllLines(config, bot.Lines);
        var file = new PermissionSnapshotFile(Path.Combine(bot.Home, "data", "permissions.json"));
        var policy = file.Read();
        policy.Subjects[0].Role = "viewer";
        file.Write(policy);
        Assert.Throws<InvalidOperationException>(() => child.AssertStart());
        Assert.Throws<InvalidOperationException>(() => Configure(id));
        Assert.Equal("viewer", Assert.Single(file.Read().Subjects).Role);
    }

    [Fact]
    public void MCodeChecksOfficialNpmAndVersionedLauncherLayout()
    {
        var cmd = Path.Combine(_dir, "mcode.cmd");
        File.WriteAllText(cmd, "fixture");
        var tools = Path.Combine(_dir, "mcode-tools.cmd");
        File.WriteAllText(tools, "not a harness");
        Assert.False(BotFleet.ValidMavis(tools));
        Assert.False(BotFleet.ValidMavis(cmd));
        string MakePackage(string root)
        {
            var folder = Directory.CreateDirectory(Path.Combine(root, "node_modules", "@minimax-ai", "code")).FullName;
            File.WriteAllText(Path.Combine(folder, "package.json"), """{"name":"@minimax-ai/code","version":"0.8.8","bin":{"mcode":"./cli.js"}}""");
            File.WriteAllText(Path.Combine(folder, "cli.js"), "fixture");
            return folder;
        }
        var npm = MakePackage(_dir);
        Assert.True(BotFleet.ValidMavis(cmd));
        Assert.True(BotFleet.ValidMavis(Path.Combine(npm, "cli.js")));
        var id = Add("minimax");
        Configure(id, Account with { Mavis = cmd });
        Assert.Contains("文字问答", Fleet.List().Bots.Single(item => item.Id == id).Detail);
        new BotFleet(Fleet.Home(id)).AssertStart();
        File.WriteAllText(Path.Combine(_dir, "current"), "../escape");
        Assert.False(BotFleet.ValidMavis(cmd));
        File.WriteAllText(Path.Combine(_dir, "current"), "0.8.8-win");
        Assert.False(BotFleet.ValidMavis(cmd));
        var release = MakePackage(Path.Combine(_dir, "releases", "0.8.8-win"));
        Assert.True(BotFleet.ValidMavis(cmd));
        File.WriteAllText(Path.Combine(release, "package.json"), """{"name":"other","version":"0.8.8","bin":{"mcode":"cli.js"}}""");
        Assert.False(BotFleet.ValidMavis(cmd));
    }

    [Fact]
    public void InUseProfileAllowsRenameOnlyAndStaysAttachedToSameHome()
    {
        var bot = Fleet.Read(Add());
        var runtime = Directory.CreateDirectory(Path.Combine(bot.Home, "runtime"));
        File.WriteAllText(Path.Combine(runtime.FullName, "bridge.pid"), Environment.ProcessId.ToString());
        Assert.Throws<InvalidOperationException>(() => Configure(bot.Id));
        Assert.Throws<InvalidOperationException>(() => Fleet.Edit(bot.Id, bot.Revision, "开发", "minimax"));
        Fleet.Edit(bot.Id, bot.Revision, "新名称", "codex");
        Assert.Equal("新名称", Fleet.Read(bot.Id).Name);
        Assert.Throws<InvalidOperationException>(() => Add("claude", "新名称"));
        Assert.Throws<InvalidOperationException>(() => Fleet.Edit(bot.Id, bot.Revision, "过时", "codex"));
        Assert.False(Fleet.List().Bots.Single(item => item.Id == bot.Id).Running);
    }

    [Fact]
    public void MiniMaxRequiresLocalLauncherAndRetainsOwnAccountAfterBackendChange()
    {
        var id = Add("minimax");
        Configure(id);
        Assert.False(Fleet.List().Bots.Single(item => item.Id == id).Configured);
        Assert.Throws<InvalidOperationException>(() => new BotFleet(Fleet.Home(id)).AssertStart());
        var cli = Path.Combine(_dir, "mavis.cmd");
        File.WriteAllText(cli, "fixture only");
        Assert.False(BotFleet.ValidMavis(cli));
        File.WriteAllText(cli, "@echo off\r\n\"fixture.exe\" %*\r\n");
        var revision = Configure(id, Account with { Mavis = cli });
        Assert.Equal("mavis-agent", Fleet.Read(id).Get("CTI_DEFAULT_EXECUTOR_ID"));
        new BotFleet(Fleet.Home(id)).AssertStart();
        Fleet.Edit(id, revision, "开发一号", "codex");
        Assert.Equal("codex", Fleet.Read(id).Get("CTI_DEFAULT_EXECUTOR_ID"));
        Assert.Equal(Account.AppId, Fleet.Read(id).Get("CTI_FEISHU_APP_ID"));
    }

    [Fact]
    public void DeepSeekIsExplicitPerBotAndCredentialsNeverReachTheWebOrLauncher()
    {
        const string key = "sk-test_only_secret_123456";
        Assert.Throws<InvalidOperationException>(() => Add("deepseek"));
        var first = LegacyDeepSeek();
        var second = LegacyDeepSeek("助理");
        var child = new BotFleet(Fleet.Home(first));
        Configure(first);
        var pending = Assert.Single(child.List().Bots);
        Assert.False(pending.Configured);
        Assert.Contains("API Key", pending.Detail);
        Assert.Throws<InvalidOperationException>(() => child.AssertStart());
        Configure(first, Account with { DeepSeekKey = key });
        var bot = Fleet.Read(first);
        Assert.Equal("deepseek", bot.Harness);
        Assert.Equal("deepseek-flash", bot.Get(DeepSeek.ModelKey));
        Assert.DoesNotContain(key, string.Join("\n", bot.Lines));
        var cipher = bot.Get(DeepSeek.ProtectedKey);
        Assert.NotEmpty(cipher);
        var web = JsonSerializer.Serialize(Fleet.List());
        Assert.DoesNotContain(key, web);
        Assert.DoesNotContain(cipher, web);
        Assert.DoesNotContain(DeepSeek.ProtectedKey, Fleet.StartInfo(first).Environment.Keys);
        child.AssertStart();
        Configure(first, Account with { DeepSeekModel = "deepseek-v4-pro", Secret = "" });
        var pro = Fleet.Read(first);
        Assert.Equal(cipher, pro.Get(DeepSeek.ProtectedKey));
        Assert.Contains("V4 Pro", Assert.Single(child.List().Bots).Detail);
        child.AssertStart();
        Configure(second, Account with { AppId = "cli_instance2", DeepSeekKey = key });
        var other = Fleet.Read(second);
        Assert.NotEqual(cipher, other.Get(DeepSeek.ProtectedKey));
        other.Set(DeepSeek.ProtectedKey, cipher);
        Assert.Throws<InvalidOperationException>(() => DeepSeek.AssertReady(other));
        other.Set("CTI_FEISHU_APP_ID", Account.AppId);
        Assert.Throws<InvalidOperationException>(() => DeepSeek.AssertReady(other));
        bot.Set("CTI_FEISHU_APP_ID", "cli_instance2");
        Assert.Throws<InvalidOperationException>(() => DeepSeek.AssertReady(bot));
        Configure(first, Account with { ClearDeepSeekKey = true });
        Assert.Empty(Fleet.Read(first).Get(DeepSeek.ProtectedKey));
        Assert.Throws<InvalidOperationException>(() => child.AssertStart());
        Configure(first, Account with { DeepSeekKey = key });
        var legacy = Fleet.Read(first);
        Fleet.Edit(first, legacy.Revision, pro.Name, "codex");
        Assert.Equal("codex", Fleet.Read(first).Harness);
        Assert.Equal(legacy.Get(DeepSeek.ProtectedKey), Fleet.Read(first).Get(DeepSeek.ProtectedKey));
        Assert.Throws<InvalidOperationException>(() => Configure(first, Account with { DeepSeekKey = key }));
        Assert.Throws<InvalidOperationException>(() => Fleet.Edit(first, Fleet.Read(first).Revision, pro.Name, "deepseek"));
        child.AssertStart();
    }

    [Fact]
    public void DeepSeekRejectsUnknownModelsInvalidSecretsAndLocalOnly()
    {
        var id = LegacyDeepSeek();
        var before = Fleet.Read(id);
        Assert.Throws<InvalidOperationException>(() => Configure(id, Account with { DeepSeekModel = "other-model" }));
        Assert.Throws<InvalidOperationException>(() => Configure(id, Account with { DeepSeekKey = "sk-test_invalid\nCTI_HOME=other" }));
        Assert.Throws<InvalidOperationException>(() => Configure(id, Account with { DeepSeekKey = "sk-test_secret_fixture", ClearDeepSeekKey = true }));
        Assert.Equal(before.Revision, Fleet.Read(id).Revision);
        Assert.False(File.Exists(Path.Combine(before.Home, "data", "permissions.json")));
        Configure(id, Account with { DeepSeekKey = "sk-test_secret_fixture" });
        var bot = Fleet.Read(id);
        bot.Set("CTI_LOCAL_LLM_ROUTER_MODE", "local_only");
        var child = new BotFleet(bot.Home);
        child.SaveCurrent(bot);
        Assert.Contains("仅本地", Assert.Single(child.List().Bots).Detail);
        Assert.Throws<InvalidOperationException>(() => child.AssertStart());
    }

    [Fact]
    public void CorruptSiblingCannotMasqueradeAsAnotherBotOrBeOverwritten()
    {
        var a = Fleet.Read(Add());
        var b = Fleet.Read(Add("claude", "另一个"));
        File.WriteAllLines(Path.Combine(a.Home, "config.env"), b.Lines);
        Assert.Throws<InvalidOperationException>(() => new BotFleet(a.Home));
        Assert.Throws<InvalidOperationException>(() => Fleet.StartInfo(a.Id));
        Assert.Equal("unavailable", Fleet.List().Bots.Single(bot => bot.Id == a.Id).Revision);
        Assert.Equal("另一个", Fleet.List().Bots.Single(bot => bot.Id == b.Id).Name);
        Assert.Throws<InvalidOperationException>(() => Fleet.Edit(b.Id, b.Revision, "修改", "codex"));
    }

    [Theory]
    [InlineData("botFleet.list", "{}", false, false)]
    [InlineData("botFleet.create", "{\"name\":\"dev\",\"harness\":\"codex\"}", true, true)]
    [InlineData("botFleet.list", "{\"path\":\"C:\"}", true, false)]
    [InlineData("botFleet.open", "{\"id\":\"a\",\"id\":\"b\"}", true, false)]
    [InlineData("botFleet.configure", "{\"id\":\"default\",\"revision\":\"fake\",\"secret\":\"not-web\"}", true, false)]
    public void RefusesUntrustedOrAmbiguousRequests(string command, string json, bool local, bool child)
    {
        var payload = JsonDocument.Parse(json).RootElement;
        Assert.Throws<InvalidOperationException>(() => MainForm.FleetRequest(command, payload, local, child));
        Assert.Equal("", MainForm.ControlApiAuditPayloadSummary(command, payload));
    }

    public void Dispose() => Directory.Delete(_dir, true);
}
