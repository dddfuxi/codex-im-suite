using ClaudeToImControlPanel;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class ExecutorSettingsTests : IDisposable
{
    private readonly string _dir = Directory.CreateTempSubdirectory("cti-harness-").FullName;
    private BotFleet Fleet => new(Path.Combine(_dir, "state"), Path.Combine(_dir, "work"));
    private static readonly BotFleet.Account Account = new("cli_fixture", "not-a-real-secret", "ou_fixture", "");
    private static void Save(BotFleet fleet, string json, bool local = true)
    {
        using var doc = JsonDocument.Parse(json);
        var bot = fleet.Read(fleet.CurrentId);
        var current = new SettingsSnapshot("", "", "", "", "", bot.Get("CTI_DEFAULT_EXECUTOR_ID"),
            RuntimeBackend: bot.Get("CTI_RUNTIME"), EnabledExecutorIds: bot.Get(ExecutorSettings.EnabledKey),
            DshModel: bot.Get(ExecutorSettings.ModelKey));
        ExecutorSettings.Apply(bot, MainForm.ReadSettingsPayload(doc.RootElement, current), doc.RootElement, local);
        fleet.SaveCurrent(bot);
    }

    [Fact]
    public void HarnessUsesIndependentNativeModelCredentialBoundToBotAndApplication()
    {
        var id = Fleet.Create("DSH", "deepseek-harness");
        var child = new BotFleet(Fleet.Home(id));
        var unbound = Fleet.Read(id);
        Assert.Throws<InvalidOperationException>(() => DshModelAccess.Configure(unbound, "sk-fixture_key_only", false));
        Fleet.Configure(id, unbound.Revision, Account);
        child.AssertStart(); // Bridge can receive commands before the model is set up.
        var bot = Fleet.Read(id);
        Assert.Equal("deepseek-harness", bot.Harness);
        Assert.Empty(bot.Get(DeepSeek.ProtectedKey));
        Assert.Empty(bot.Get(DeepSeek.ModelKey));
        Assert.Throws<InvalidOperationException>(() => Fleet.Configure(id, bot.Revision, Account with { DeepSeekKey = "sk-fixture_key_only" }));
        const string key = "sk-fixture_model_only";
        Assert.Throws<InvalidOperationException>(() => DshModelAccess.Configure(bot, key + "\n", false));
        Assert.Throws<InvalidOperationException>(() => DshModelAccess.Configure(bot, key, true));
        Assert.True(DshModelAccess.Configure(bot, key, false));
        child.SaveCurrent(bot);
        var cipher = bot.Get(DshModelAccess.ProtectedKey);
        Assert.NotEmpty(cipher);
        Assert.DoesNotContain(key, string.Join("\n", bot.Lines));
        Assert.DoesNotContain(cipher, JsonSerializer.Serialize(Fleet.List()));
        var childEnvironment = new Dictionary<string, string?> { [DshModelAccess.ProtectedKey] = cipher };
        BotFleet.ApplyChildEnvironment(childEnvironment, Fleet.OpenView(id).Home(id));
        Assert.DoesNotContain(DshModelAccess.ProtectedKey, childEnvironment.Keys);
        string Recover(string scope, string user, string app) => Encoding.UTF8.GetString(ProtectedData.Unprotect(
            Convert.FromBase64String(cipher), Encoding.UTF8.GetBytes($"codex-im-suite/{scope}/v1\n{user}\n{app}"),
            DataProtectionScope.CurrentUser));
        Assert.Equal(key, Recover("dsh", id, Account.AppId));
        Assert.Throws<CryptographicException>(() => Recover("deepseek", id, Account.AppId));
        Assert.Throws<CryptographicException>(() => Recover("dsh", "default", Account.AppId));
        Assert.Throws<CryptographicException>(() => Recover("dsh", id, "cli_other"));
        Save(child, """{"dshModel":"deepseek-v4-pro"}""");
        bot = Fleet.Read(id);
        Assert.False(DshModelAccess.Configure(bot, "", false));
        Assert.Equal(cipher, bot.Get(DshModelAccess.ProtectedKey));
        Assert.Equal(DeepSeek.Pro, bot.Get(ExecutorSettings.ModelKey));
        Assert.True(DshModelAccess.Configure(bot, "", true));
        child.SaveCurrent(bot);
        Assert.Empty(Fleet.Read(id).Get(DshModelAccess.ProtectedKey));
    }

    [Fact]
    public void LocalCredentialCheckRejectsWrongBotApplicationAndInvalidRecord()
    {
        var id = Fleet.Create("DSH", "deepseek-harness");
        Fleet.Configure(id, Fleet.Read(id).Revision, Account);
        var bot = Fleet.Read(id);
        Assert.False(DshModelAccess.CanReuse(bot));
        DshModelAccess.Configure(bot, "sk-fixture_model_only", false);
        Assert.True(DshModelAccess.CanReuse(bot));
        var cipher = bot.Get(DshModelAccess.ProtectedKey);
        var other = Fleet.Read("default");
        other.Set("CTI_FEISHU_APP_ID", Account.AppId);
        other.Set(DshModelAccess.ProtectedKey, cipher);
        Assert.False(DshModelAccess.CanReuse(other));
        bot.Set("CTI_FEISHU_APP_ID", "cli_other");
        Assert.False(DshModelAccess.CanReuse(bot));
        bot.Set("CTI_FEISHU_APP_ID", Account.AppId);
        bot.Set(DshModelAccess.ProtectedKey, cipher.Insert(16, " "));
        Assert.False(DshModelAccess.CanReuse(bot));
        bot.Set(DshModelAccess.ProtectedKey, DeepSeek.Protect("not-a-key",
            Encoding.UTF8.GetBytes($"codex-im-suite/dsh/v1\n{id}\n{Account.AppId}")));
        Assert.False(DshModelAccess.CanReuse(bot));
    }

    [Fact]
    public void OfflineOnlyPolicyMatchesExplicitAndLegacyRouting()
    {
        var bot = Fleet.Read("default");
        Assert.False(DshModelAccess.IsLocalOnly(bot));
        bot.Set("CTI_LOCAL_LLM_FALLBACK_TO_CODEX", "0");
        Assert.True(DshModelAccess.IsLocalOnly(bot));
        bot.Set("CTI_LOCAL_LLM_ROUTER_MODE", "hybrid");
        Assert.False(DshModelAccess.IsLocalOnly(bot));
        bot.Set("CTI_LOCAL_LLM_ROUTER_MODE", "local_only");
        Assert.True(DshModelAccess.IsLocalOnly(bot));
    }

    [Fact]
    public void StatusStripsUntrustedFlagsAndNeverTreatsAnOldReportAsCurrent()
    {
        var id = Fleet.Create("DSH", "deepseek-harness");
        Fleet.Configure(id, Fleet.Read(id).Revision, Account);
        var child = new BotFleet(Fleet.Home(id));
        var bot = child.Read(id);
        DshModelAccess.Configure(bot, "sk-fixture_model_only", false);
        child.SaveCurrent(bot);
        var report = JsonNode.Parse("""
            {"protocol":"executor-runtime/v1","updatedAt":"2025-01-01T00:00:00Z","executors":[
                {"id":"deepseek-harness","configSchema":{"protocol":"dsh_headless","configured":false,
                    "credentialRestartRequired":false,"credentialReadable":true}}]}
            """)!.AsObject();
        var schema = report["executors"]![0]!["configSchema"]!.AsObject();
        DshModelAccess.ProjectStatus(report, null);
        Assert.False(schema.ContainsKey("credentialReadable"));
        Assert.False(schema.ContainsKey("credentialRestartRequired"));
        var folder = Directory.CreateDirectory(Path.Combine(bot.Home, "runtime")).FullName;
        File.WriteAllBytes(Path.Combine(folder, "status.json"), [0xff, 0xff]);
        DshModelAccess.ProjectStatus(report, child);
        Assert.True(schema["credentialReadable"]!.GetValue<bool>());
        Assert.False(schema["configured"]!.GetValue<bool>());
        Assert.False(schema.ContainsKey("credentialRestartRequired"));
        Assert.DoesNotContain("sk-fixture", report.ToJsonString());
        Assert.DoesNotContain(bot.Get(DshModelAccess.ProtectedKey), report.ToJsonString());
        DshModelAccess.ProjectStatus(report, null);
        Assert.False(schema.ContainsKey("credentialReadable"));
        Assert.False(schema.ContainsKey("credentialLocalOnly"));
    }

    [Fact]
    public void KeyEntryUsesOnlyTheLocalEmptyRequestAndNoAuditPayload()
    {
        var empty = JsonSerializer.SerializeToElement(new { });
        var bad = JsonSerializer.SerializeToElement(new { key = "web-must-not-supply-keys" });
        DshModelAccess.RequireLocal(empty, true);
        Assert.Throws<InvalidOperationException>(() => DshModelAccess.RequireLocal(empty, false));
        Assert.Throws<InvalidOperationException>(() => DshModelAccess.RequireLocal(bad, true));
        Assert.Throws<InvalidOperationException>(() => DshModelAccess.RequireLocal(default, true));
        foreach (var name in new[] { DshModelAccess.Command, "executor.setSessionDefault" })
        {
            Assert.Equal("owner", MainForm.RequiredRoleForControlCommand(name));
            Assert.Empty(MainForm.ControlApiAuditPayloadSummary(name, bad));
        }
        var initial = new SettingsSnapshot("", "", "", "", "", DshApiKeySet: true);
        var forged = JsonSerializer.SerializeToElement(new { dshApiKeySet = false });
        Assert.True(MainForm.ReadSettingsPayload(forged, initial).DshApiKeySet);
    }

    [Fact]
    public void HarnessModelChangesDoNotProbeOrStartAnUnrelatedCodexApi()
    {
        var mixed = new SettingsSnapshot("", "", "", "", "", "deepseek-harness", CodexModelSource: "local_api",
            RuntimeBackend: "codex", EnabledExecutorIds: "deepseek-harness,codex");
        var harness = JsonSerializer.SerializeToElement(new { dshModel = DeepSeek.Pro });
        var codex = JsonSerializer.SerializeToElement(new { localAiModel = "fixture" });
        Assert.False(MainForm.ShouldPrepareLocalApi(mixed, harness));
        Assert.False(MainForm.ShouldPrepareLocalApi(mixed, JsonSerializer.SerializeToElement(new { })));
        Assert.True(MainForm.ShouldPrepareLocalApi(mixed, codex));
        Assert.False(MainForm.ShouldPrepareLocalApi(mixed with { EnabledExecutorIds = "deepseek-harness" }, codex));
        Assert.False(MainForm.ShouldPrepareLocalApi(mixed with { EnabledExecutorIds = "" }, codex));
        Assert.False(MainForm.ShouldPrepareLocalApi(mixed with { EnabledExecutorIds = "", DefaultExecutorId = "codex" }, harness));
        Assert.True(MainForm.ShouldPrepareLocalApi(mixed with { EnabledExecutorIds = "", DefaultExecutorId = "codex" }, codex));
    }

    [Theory]
    [InlineData("""{"enabledExecutorIds":""}""")]
    [InlineData("""{"enabledExecutorIds":"deepseek-harness"}""")]
    [InlineData("""{"enabledExecutorIds":"codex,codex"}""")]
    [InlineData("""{"enabledExecutorIds":"codex,deepseek"}""")]
    [InlineData("""{"enabledExecutorIds":"codex","enabledExecutorIds":"codex,claude-cli"}""")]
    [InlineData("""{"enabledExecutorIds":null}""")]
    [InlineData("""{"enabledExecutorIds":"codex,claude-cli","defaultExecutorId":"claude-cli"}""")]
    [InlineData("""{"enabledExecutorIds":"codex,deepseek-harness","runtimeBackend":"claude"}""")]
    [InlineData("""{"defaultExecutorId":"deepseek"}""")]
    [InlineData("""{"defaultExecutorId":"deepseek-harness"}""")]
    [InlineData("""{"dshModel":"other-model"}""")]
    [InlineData("""{"dshModel":null}""")]
    public void InvalidSettingsDoNotChangeTheCurrentBot(string json)
    {
        Directory.CreateDirectory(Fleet.Home("default"));
        Save(Fleet, """{"defaultExecutorId":"codex","runtimeBackend":"codex"}""");
        var before = Fleet.Read("default").Revision;
        Assert.Throws<InvalidOperationException>(() => Save(Fleet, json));
        Assert.Equal(before, Fleet.Read("default").Revision);
    }

    [Fact]
    public void MultiExecutorListsStayPerBotAndPinnedDefaultIsChangedOnlyThroughTheFleet()
    {
        var id = Fleet.Create("服务", "codex");
        var child = new BotFleet(Fleet.Home(id));
        const string list = """{"enabledExecutorIds":"codex,mavis-agent,deepseek-harness","dshModel":"deepseek-flash"}""";
        Assert.Throws<InvalidOperationException>(() => Save(child, list, false));
        Assert.Throws<InvalidOperationException>(() => Save(child, """{"dshModel":"deepseek-flash"}""", false));
        Save(child, list);
        Assert.Throws<InvalidOperationException>(() => Save(child, """{"defaultExecutorId":"deepseek-harness"}"""));
        Assert.Throws<InvalidOperationException>(() => Save(child, """{"defaultExecutorId":"codex"}""", false));
        Save(Fleet, """{"enabledExecutorIds":"claude-cli,deepseek-harness","defaultExecutorId":"claude-cli","runtimeBackend":"claude"}""");
        Assert.Equal("claude", Fleet.Read("default").Harness);
        Assert.Empty(Fleet.Read("default").Get(ExecutorSettings.ModelKey));
        var bot = Fleet.Read(id);
        Assert.Equal("codex,mavis-agent,deepseek-harness", bot.Get(ExecutorSettings.EnabledKey));
        Assert.True(bot.UsesMiniMax);
        var cli = Path.Combine(_dir, "mavis.cmd");
        File.WriteAllText(cli, "@echo off\r\n\"fixture.exe\" %*\r\n");
        Fleet.Configure(id, bot.Revision, Account with { Mavis = cli });
        bot = Fleet.Read(id);
        Assert.Equal(cli, bot.Get("CTI_MAVIS_CLI_PATH"));
        Fleet.Edit(id, bot.Revision, bot.Name, "claude");
        bot = Fleet.Read(id);
        Assert.Equal("codex,mavis-agent,deepseek-harness,claude-cli", bot.Get(ExecutorSettings.EnabledKey));
        child.AssertStart();
        Save(child, """{"enabledExecutorIds":"claude-cli"}""");
        Assert.Equal(cli, Fleet.Read(id).Get("CTI_MAVIS_CLI_PATH"));
        Assert.Equal(DeepSeek.Flash, Fleet.Read(id).Get(ExecutorSettings.ModelKey));
        bot = Fleet.Read(id);
        bot.Set(ExecutorSettings.EnabledKey, "codex");
        child.SaveCurrent(bot);
        Assert.Throws<InvalidOperationException>(() => child.AssertStart());
    }

    [Fact]
    public async Task SessionOverridesAreIsolatedAtomicAndClearableAfterDisabling()
    {
        var id = Fleet.Create("服务", "codex");
        var child = new BotFleet(Fleet.Home(id));
        var runtime = Directory.CreateDirectory(Path.Combine(Fleet.Home(id), "runtime")).FullName;
        var data = Directory.CreateDirectory(Path.Combine(Fleet.Home(id), "data")).FullName;
        var file = Path.Combine(runtime, "executor-session-defaults-v2.json");
        var legacy = Path.Combine(runtime, "executor-session-defaults.json");
        File.WriteAllText(legacy, """{"a":"claude-cli"}""");
        File.WriteAllText(Path.Combine(data, "sessions.json"), """{"a":{"id":"a"},"b":{"id":"b"},"bad":{"id":4},"wrong":{"id":"a"}}""");
        var a = JsonSerializer.SerializeToElement(new { sessionId = "a", executorId = "deepseek-harness" });
        var b = JsonSerializer.SerializeToElement(new { sessionId = "b", executorId = "codex" });
        var clear = JsonSerializer.SerializeToElement(new { sessionId = "a", executorId = "" });
        void Change(JsonElement p) => ExecutorSessionDefaults.Change(child, p, true);
        Assert.Throws<InvalidOperationException>(() => Change(a));
        Save(child, """{"enabledExecutorIds":"codex,deepseek-harness"}""");
        Save(Fleet, """{"enabledExecutorIds":"codex,deepseek-harness","defaultExecutorId":"codex","runtimeBackend":"codex"}""");
        Assert.Empty(ExecutorSessionDefaults.ReadForDisplay(child)!);
        Assert.Throws<InvalidOperationException>(() => ExecutorSessionDefaults.Change(Fleet, a, true));
        Assert.Throws<InvalidOperationException>(() => ExecutorSessionDefaults.Change(child, a, false));
        foreach (var sessionId in new[] { "missing", "bad", "wrong" })
            Assert.Throws<InvalidOperationException>(() => Change(JsonSerializer.SerializeToElement(new { sessionId, executorId = "codex" })));
        Assert.Throws<InvalidOperationException>(() => Change(JsonSerializer.SerializeToElement(new { sessionId = "a", executorId = "claude-cli" })));
        await Task.WhenAll(Task.Run(() => Change(a)), Task.Run(() => Change(b)));
        var saved = ExecutorSessionDefaults.ReadForDisplay(child)!;
        Assert.Equal("deepseek-harness", saved["a"]!.GetValue<string>());
        Assert.Equal("codex", saved["b"]!.GetValue<string>());
        Assert.Empty(ExecutorSessionDefaults.ReadForDisplay(Fleet)!);
        Save(child, """{"enabledExecutorIds":"codex"}""");
        Assert.Equal("deepseek-harness", ExecutorSessionDefaults.ReadForDisplay(child)!["a"]!.GetValue<string>());
        Assert.Throws<InvalidOperationException>(() => Change(a));
        Change(clear);
        Assert.False(ExecutorSessionDefaults.ReadForDisplay(child)!.ContainsKey("a"));
        Assert.Equal("""{"a":"claude-cli"}""", File.ReadAllText(legacy));
        foreach (var damaged in new[] { "{", """{"a":"codex","a":"codex"}""", """{"b":"deepseek"}""", """{"":"codex"}""" })
        {
            File.WriteAllText(file, damaged);
            Assert.Null(ExecutorSessionDefaults.ReadForDisplay(child));
            Assert.Throws<VersionedJsonFileException>(() => Change(clear));
            Assert.Equal(damaged, File.ReadAllText(file));
        }
    }

    public void Dispose() => Directory.Delete(_dir, true);
}
