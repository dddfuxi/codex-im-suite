using ClaudeToImControlPanel;
using System.Text.Json;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class GroupPermissionsTests : IDisposable
{
    private readonly string _folder = Directory.CreateTempSubdirectory("cti-group-test-").FullName;
    private string FilePath => Path.Combine(_folder, "feishu-group-permissions.json");
    public void Dispose() => Directory.Delete(_folder, recursive: true);
    private static JsonElement Save(string revision, string denied = "tools") => JsonSerializer.SerializeToElement(new {
        expectedRevision = revision, snapshot = new {
            protocol = PermissionSnapshotFile.Groups.Protocol, groups = new[] {
                new { chatId = "oc_work", denied = new[] { denied }, members = new[] {
                    new { userId = "ou_one", denied = new[] { "cancel", "redeliver" } }
                } }
            }
        }
    });
    private GroupPermissionRead Read() => PermissionSnapshotFile.Groups.Execute(_folder, "permissions.groups.get", default);
    private GroupPermissionRead Write(JsonElement payload) => PermissionSnapshotFile.Groups.Execute(_folder, "permissions.groups.save", payload);

    [Fact]
    public void GroupCommandsUseOwnerAccessAndDoNotLogPayload()
    {
        Assert.Equal("owner", MainForm.RequiredRoleForControlCommand("permissions.groups.get"));
        Assert.Equal("owner", MainForm.RequiredRoleForControlCommand("permissions.groups.save"));
        Assert.Empty(MainForm.ControlApiAuditPayloadSummary("permissions.groups.save", Save("missing")));
    }

    [Fact]
    public void ConcurrentEditorsCannotEraseMemberLimitsOrTouchLegacyRoles()
    {
        var roles = Path.Combine(_folder, "permissions.json");
        File.WriteAllText(roles, "existing user data");
        var first = Read();
        var second = Read();
        Assert.Empty(first.Snapshot.Groups);
        Assert.False(File.Exists(FilePath));
        var saved = Write(Save(first.Revision));
        Assert.Equal(64, saved.Revision.Length);
        Assert.Equal(saved.Revision, Read().Revision);
        Assert.Equal("json_file_conflict", Assert.Throws<VersionedJsonFileException>(() => Write(Save(second.Revision, "cancel"))).Code);
        Assert.Equal("ou_one", Assert.Single(Assert.Single(Read().Snapshot.Groups).Members).UserId);
        Assert.Equal("existing user data", File.ReadAllText(roles));
        Assert.Equal("json_file_locked", WithHeldLock(saved.Revision));
        Assert.Equal(saved.Revision, Read().Revision);
    }

    private string WithHeldLock(string revision)
    {
        File.WriteAllText(FilePath + ".write.lock", "another owner");
        var code = Assert.Throws<VersionedJsonFileException>(() => Write(Save(revision, "ask"))).Code;
        Assert.Equal("another owner", File.ReadAllText(FilePath + ".write.lock"));
        return code;
    }

    [Fact]
    public void DuplicateAndUnknownFieldsAreNotPermissionChanges()
    {
        var valid = Save("missing");
        Assert.Throws<VersionedJsonFileException>(() => Write(Save("missing", "owner")));
        var raw = valid.GetRawText();
        foreach (var candidate in new[] {
            raw.Replace("\"groups\":", "\"groups\":[],\"groups\":"),
            raw.Replace("\"ou_one\"", "\"someone\""),
            raw.Replace("\"tools\"", "\"tools\",\"tools\""),
            raw.Replace("\"chatId\":", "\"allow\":true,\"chatId\":"),
            raw.Replace("\"expectedRevision\":", "\"expectedRevision\":\"bad\",\"expectedRevision\":")
        })
        {
            using var doc = JsonDocument.Parse(candidate);
            Assert.Throws<VersionedJsonFileException>(() => Write(doc.RootElement));
        }
        Assert.False(File.Exists(FilePath));
        File.WriteAllText(FilePath, "{");
        Assert.Throws<VersionedJsonFileException>(() => Write(valid));
        Assert.Equal("{", File.ReadAllText(FilePath));
    }
}
