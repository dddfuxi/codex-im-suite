using System.Text;
using System.Text.Json;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class OwnerPanelStdioTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("cti-panel-stdio-").FullName;
    private string Policy => Path.Combine(_root, "data", "permissions.json");
    private string Config => Path.Combine(_root, "config.env");

    public OwnerPanelStdioTests()
    {
        Directory.CreateDirectory(Path.Combine(_root, "data"));
        File.WriteAllText(Config, "CTI_HOME=\"" + _root + "\"\nCTI_FEISHU_OWNER_USERS='ou_config_owner'\nCTI_SENSITIVE_TEST=never-echo\n");
        File.WriteAllText(Policy, """
            {"protocol":"cti-permissions/v1","subjects":[
              {"ChannelType":"feishu","UserId":"ou_principal","Role":"owner","DisplayName":"本人"},
              {"channelType":"feishu","userId":"ou_config_owner","role":"viewer"},
              {"channelType":"feishu","userId":"ou_a","role":"viewer","futureField":"preserve-me","displayName":"绝不返回"},
              {"channelType":"feishu","userId":"ou_b","role":"operator"},
              {"channelType":"telegram","userId":"ou_else","role":"operator"}],
              "candidates":[{"channelType":"feishu","userId":"ou_unapproved"}],"futureVersion":99}
            """);
    }

    public void Dispose() => Directory.Delete(_root, recursive: true);

    private JsonElement Send(string command, object? payload = null)
    {
        var bytes = OwnerPanelStdio.Request(_root, JsonSerializer.SerializeToUtf8Bytes(new { command, payload = payload ?? new { } }));
        Assert.DoesNotContain((byte)10, bytes);
        Assert.InRange(bytes.Length, 1, OwnerPanelStdio.Budget - 1);
        var response = JsonSerializer.Deserialize<JsonElement>(bytes);
        Assert.True(response.GetProperty("ok").GetBoolean());
        return response.GetProperty("data");
    }

    [Fact]
    public void ExistingFeishuMembersOnlyAndStalePreviewCannotOverwrite()
    {
        var config = File.ReadAllBytes(Config);
        var before = Send("permissions.members.get");
        var version = before.GetProperty("revision").GetString();
        var members = before.GetProperty("members").EnumerateArray().ToArray();
        Assert.Equal(["ou_a", "ou_b"], members.Select(item => item.GetProperty("userId").GetString()!).ToArray());
        Assert.All(members, m => Assert.Equal(2, m.EnumerateObject().Count()));
        JsonElement Change(string userId, string role) =>
            Send("permissions.members.set", new { expectedRevision = version, userId, role });
        foreach (var id in new[] { "ou_principal", "ou_config_owner", "ou_unapproved", "ou_new", "ou_else" })
            Assert.ThrowsAny<Exception>(() => Change(id, "operator"));
        Assert.ThrowsAny<Exception>(() => Change("ou_a", "owner"));
        Assert.ThrowsAny<Exception>(() => Change("ou_a", "Operator"));
        Assert.ThrowsAny<Exception>(() => Send("permissions.members.set", new { expectedRevision = version, userId = "ou_a", role = "operator", path = "extra" }));
        var saved = Change("ou_a", "operator");
        Assert.Equal("operator", saved.GetProperty("role").GetString());
        Assert.NotEqual(version, saved.GetProperty("revision").GetString());
        var committed = File.ReadAllBytes(Policy);
        Assert.ThrowsAny<Exception>(() => Change("ou_b", "viewer"));
        Assert.Equal(committed, File.ReadAllBytes(Policy));
        var file = JsonSerializer.Deserialize<JsonElement>(committed);
        Assert.Equal(99, file.GetProperty("futureVersion").GetInt32());
        Assert.Equal("owner", file.GetProperty("subjects")[0].GetProperty("Role").GetString());
        Assert.Equal("preserve-me", file.GetProperty("subjects")[2].GetProperty("futureField").GetString());
        Assert.Equal("绝不返回", file.GetProperty("subjects")[2].GetProperty("displayName").GetString());
        Assert.Equal("ou_unapproved", file.GetProperty("candidates")[0].GetProperty("userId").GetString());
        Assert.Equal(config, File.ReadAllBytes(Config));
        Assert.Equal("operator", Send("permissions.members.get").GetProperty("members")[0].GetProperty("role").GetString());
    }

    [Fact]
    public void NamesAreReadOnlyAndBoundToTheExactHumanSenderAndCurrentOwner()
    {
        var folder = Directory.CreateDirectory(Path.Combine(_root, "data", "feishu-history")).FullName;
        File.WriteAllText(Path.Combine(folder, "oc_people.json"), """
            [
              {"MessageId":"om_principal","ChatId":"oc_people","SenderId":"ou_principal","SenderType":"user","SenderName":"陈老师"},
              {"messageId":"om_valid","chatId":"oc_people","senderId":"ou_b","senderType":"user","senderName":"小林","text":"不用于显示"},
              {"messageId":"om_other","chatId":"oc_people","senderId":"ou_a","senderType":"user","senderName":"历史姓名"},
              {"messageId":"om_cross","chatId":"oc_different","senderId":"ou_b","senderType":"user","senderName":"跨群错误"},
              {"messageId":"om_bot","chatId":"oc_people","senderId":"ou_bot","senderType":"app","senderName":"机器人"},
              {"messageId":"om_guest","chatId":"oc_people","senderId":"ou_guest","senderType":"user","senderName":"同学"},
              {"messageId":"om_bad","chatId":"oc_people","senderId":"ou_guest","SenderId":"ou_b","senderType":"user","senderName":"冒充"},
              {"messageId":"om_case","chatId":"oc_people","senderId":"ou_B","senderType":"user","senderName":"不同账号"}
            ]
            """);
        File.WriteAllText(Path.Combine(folder, "oc_malformed.json"), "[");
        File.WriteAllText(Policy, File.ReadAllText(Policy).Replace("\"DisplayName\":\"本人\"", "\"DisplayName\":\"ou_principal\"")
            .Replace("绝不返回", "手工姓名"));
        var bytes = File.ReadAllBytes(Policy);
        var policy = new PermissionSnapshotFile(Policy).Read();
        var view = FeishuPermissionDirectory.Read(Path.Combine(_root, "data")).Present(policy);
        Assert.Equal("陈老师", view.Subjects[0].DisplayName);
        Assert.Equal("ou_principal", policy.Subjects[0].DisplayName);
        Assert.Equal("小林", view.Subjects.Single(x => x.UserId == "ou_b").DisplayName);
        Assert.Equal("手工姓名", view.Subjects.Single(x => x.UserId == "ou_a").DisplayName);
        Assert.Equal("同学", Assert.Single(view.Candidates).DisplayName);
        var named = Send("permissions.members.get", new { displayFor = "ou_principal" });
        Assert.Equal("陈老师", named.GetProperty("selfName").GetString());
        Assert.Equal(["手工姓名", "小林"], named.GetProperty("members").EnumerateArray().Select(m => m.GetProperty("displayName").GetString()!).ToArray());
        Assert.DoesNotContain("ou_guest", named.GetRawText());
        Assert.DoesNotContain("ou_principal", named.GetRawText());
        Assert.ThrowsAny<Exception>(() => Send("permissions.members.get", new { displayFor = "ou_b" }));
        Assert.ThrowsAny<Exception>(() => Send("permissions.members.get", new { displayFor = "ou_principal", extra = 1 }));
        Assert.Equal(bytes, File.ReadAllBytes(Policy));
    }

    [Fact]
    public void AmbiguousOrUnsafeSenderNamesDoNotBecomeLabels()
    {
        var folder = Directory.CreateDirectory(Path.Combine(_root, "data", "feishu-history")).FullName;
        File.WriteAllText(Path.Combine(folder, "oc_people.json"), """
            [
              {"messageId":"om_a","chatId":"oc_people","senderId":"ou_one","senderType":"user","senderName":"甲"},
              {"messageId":"om_b","chatId":"oc_people","senderId":"ou_one","senderType":"user","senderName":"乙"},
              {"messageId":"om_c","chatId":"oc_people","senderId":"ou_two","senderType":"user","senderName":"假名\nOwner"},
              {"messageId":"om_d","chatId":"oc_people","senderId":"ou_three","senderType":"user","senderName":"ou_opaque"},
              {"messageId":"om_e","chatId":"oc_people","senderId":"ou_four","senderType":"user","senderName":"https://example.test"}
            ]
            """);
        var view = FeishuPermissionDirectory.Read(Path.Combine(_root, "data")).Present(new());
        Assert.Equal(4, view.Candidates.Count);
        Assert.All(view.Candidates, c => Assert.Empty(c.DisplayName));
    }

    [Fact]
    public void HonorsLegacyImplicitOwnerAndRejectsAmbiguousBindingsOrConfigRoot()
    {
        File.WriteAllText(Config, "CTI_FEISHU_ALLOWED_USERS=ou_a\n");
        var items = Send("permissions.members.get").GetProperty("members").EnumerateArray().ToArray();
        Assert.Equal("ou_b", Assert.Single(items, m => m.GetProperty("role").GetString() == "operator").GetProperty("userId").GetString());
        Assert.DoesNotContain(items, m => m.GetProperty("userId").GetString() == "ou_a");
        File.WriteAllText(Policy, File.ReadAllText(Policy).Replace("ou_config_owner", "ou_a"));
        Assert.ThrowsAny<Exception>(() => Send("permissions.members.get"));
        File.WriteAllText(Config, "CTI_HOME=relative\n");
        Assert.ThrowsAny<Exception>(() => Send("settings.presets.get"));
    }

    [Fact]
    public void GroupPolicyRetainsRevisionAndSchemaGuardsAndPresetsAreFixed()
    {
        var originalRoles = File.ReadAllBytes(Policy);
        var before = Send("permissions.groups.get");
        var rev = before.GetProperty("revision").GetString();
        object Body(string feature) => new { expectedRevision = rev, snapshot = new {
            protocol = PermissionSnapshotFile.Groups.Protocol, groups = new[] {
                new { chatId = "oc_work", denied = new[] { feature }, members = Array.Empty<object>() }
            }
        } };
        Assert.ThrowsAny<Exception>(() => Send("permissions.groups.save", Body("owner")));
        var saved = Send("permissions.groups.save", Body("documents"));
        Assert.NotEqual(rev, saved.GetProperty("revision").GetString());
        Assert.ThrowsAny<Exception>(() => Send("permissions.groups.save", Body("tools")));
        Assert.Equal(saved.GetRawText(), Send("permissions.groups.get").GetRawText());
        var presets = Send("settings.presets.get").GetProperty("presets");
        Assert.Equal(5, presets.GetArrayLength());
        Assert.Equal("专业简洁", presets[0].GetProperty("name").GetString());
        Assert.Equal(originalRoles, File.ReadAllBytes(Policy));
    }

    [Theory]
    [InlineData("""{"command":"permissions.members.get","command":"settings.presets.get","payload":{}}""")]
    [InlineData("""{"command":"permissions.members.get","payload":{},"extra":false}""")]
    [InlineData("""{"command":"permissions.groups.get","payload":{"command":"other"}}""")]
    [InlineData("""{"command":"settings.presets.get","payload":null}""")]
    [InlineData("""{"command":"settings.presets.get","payload":{}}{}""")]
    [InlineData("""{"command":"bridge.start","payload":{}}""")]
    [InlineData("""{"command":"settings.save","payload":{}}""")]
    public void RejectsUnrecognizedOrAmbiguousInput(string raw)
    {
        Assert.ThrowsAny<Exception>(() => OwnerPanelStdio.Request(_root, Encoding.UTF8.GetBytes(raw)));
        Assert.False(File.Exists(Path.Combine(_root, "data", "feishu-group-permissions.json")));
    }

    [Fact]
    public void BoundsBytesBeforeDecodingAndRejectsInvalidUtf8()
    {
        var payload = new MemoryStream(new byte[OwnerPanelStdio.Budget + 200]);
        Assert.Throws<InvalidDataException>(() => OwnerPanelStdio.ReadBounded(payload, OwnerPanelStdio.Budget));
        Assert.Equal(OwnerPanelStdio.Budget + 1, payload.Position);
        Assert.Throws<DecoderFallbackException>(() => OwnerPanelStdio.Request(_root, [0xff, 0xfe]));
    }

    [Fact]
    public void OnlyTheSiblingDaemonAndExplicitStateHomeAreAccepted()
    {
        var dist = Path.Combine(_root, ".codex", "skills", "claude-to-im", "dist");
        var panel = Path.Combine(dist, "control-panel");
        Directory.CreateDirectory(panel);
        string Resolve(string cwd, string? root) => OwnerPanelStdio.ResolveTarget(panel, cwd, _root, root);
        Assert.ThrowsAny<Exception>(() => Resolve(dist, _root));
        File.WriteAllText(Path.Combine(dist, "daemon.mjs"), "fixture");
        Assert.Equal(_root, Resolve(dist, _root));
        Assert.ThrowsAny<Exception>(() => Resolve(_root, _root));
        Assert.ThrowsAny<Exception>(() => Resolve(dist, null));
        Assert.ThrowsAny<Exception>(() => Resolve(dist, "relative"));
    }
}
