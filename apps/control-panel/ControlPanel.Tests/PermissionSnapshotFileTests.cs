using System.Diagnostics;
using System.Text;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class PermissionSnapshotFileTests
{
    [Fact]
    public void MissingFileCanBeCreatedAndChineseIdentitySurvivesReload()
    {
        using var fixture = new Fixture();
        var file = new PermissionSnapshotFile(fixture.Path);
        var snapshot = file.Read();
        Assert.Empty(snapshot.Subjects);
        snapshot.Subjects.Add(Owner());
        file.Write(snapshot);

        var actual = new PermissionSnapshotFile(fixture.Path).Read();
        Assert.Equal("测试管理员 😀", Assert.Single(actual.Subjects).DisplayName);
        Assert.Equal("owner", actual.Subjects[0].Role);
        Assert.False(File.Exists(fixture.Path + ".write.lock"));
    }

    [Theory]
    [InlineData("")]
    [InlineData("{")]
    [InlineData("null")]
    [InlineData("[]")]
    [InlineData("{}")]
    [InlineData("{\"Protocol\":\"cti-permissions/v2\",\"Subjects\":[]}")]
    [InlineData("{\"Protocol\":\"cti-permissions/v1\",\"Subjects\":null}")]
    [InlineData("{\"Protocol\":\"cti-permissions/v1\",\"Subjects\":[null]}")]
    [InlineData("{\"Protocol\":\"cti-permissions/v1\",\"Subjects\":[{}]}")]
    [InlineData("{\"Protocol\":\"cti-permissions/v1\",\"Subjects\":[{\"ChannelType\":\"feishu\",\"UserId\":\"u\",\"Role\":\"root\"}]}")]
    [InlineData("{\"Protocol\":\"cti-permissions/v1\",\"Subjects\":[{\"ChannelType\":\"unknown\",\"UserId\":\"u\",\"Role\":\"owner\"}]}")]
    [InlineData("{\"Protocol\":\"cti-permissions/v1\",\"Subjects\":[],\"subjects\":[{}]}")]
    [InlineData("{\"Protocol\":\"cti-permissions/v1\",\"Subjects\":[],\"Candidates\":[null]}")]
    public void CorruptOrInvalidSnapshotsNeverBecomeEmptyOrWritable(string text)
    {
        using var fixture = new Fixture();
        File.WriteAllText(fixture.Path, text, new UTF8Encoding(false));
        var before = File.ReadAllBytes(fixture.Path);
        var file = new PermissionSnapshotFile(fixture.Path);

        Assert.Equal("json_file_invalid", Assert.Throws<VersionedJsonFileException>(() => file.Read()).Code);
        Assert.Equal("json_file_not_loaded", Assert.Throws<VersionedJsonFileException>(() => file.Write(new())).Code);
        Assert.Equal(before, File.ReadAllBytes(fixture.Path));
    }

    [Fact]
    public void InvalidUtf8IsPreservedAndBomUtf8RemainsCompatible()
    {
        using var fixture = new Fixture();
        byte[] invalid = [0x7b, 0xff, 0x7d];
        File.WriteAllBytes(fixture.Path, invalid);
        Assert.Throws<VersionedJsonFileException>(() => new PermissionSnapshotFile(fixture.Path).Read());
        Assert.Equal(invalid, File.ReadAllBytes(fixture.Path));

        File.WriteAllText(fixture.Path, "{\"protocol\":\"cti-permissions/v1\",\"subjects\":[]}", new UTF8Encoding(true));
        Assert.Empty(new PermissionSnapshotFile(fixture.Path).Read().Subjects);
    }

    [Fact]
    public void UnreadableOrDirectoryTargetsAreNotMissingFiles()
    {
        using var fixture = new Fixture();
        File.WriteAllText(fixture.Path, "{}", new UTF8Encoding(false));
        var file = new PermissionSnapshotFile(fixture.Path);
        using (var held = new FileStream(fixture.Path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        {
            Assert.Equal("json_file_read_failed", Assert.Throws<VersionedJsonFileException>(() => file.Read()).Code);
            Assert.Throws<VersionedJsonFileException>(() => file.Write(new()));
        }
        File.Delete(fixture.Path);
        Directory.CreateDirectory(fixture.Path);
        Assert.Throws<VersionedJsonFileException>(() => file.Read());
        Assert.True(Directory.Exists(fixture.Path));
    }

    [Fact]
    public void AStaleWriterCannotOverwriteAnotherWriterAndMustReload()
    {
        using var fixture = new Fixture();
        var first = new PermissionSnapshotFile(fixture.Path);
        var second = new PermissionSnapshotFile(fixture.Path);
        var a = first.Read();
        var b = second.Read();
        a.Subjects.Add(Owner());
        first.Write(a);
        var committed = File.ReadAllBytes(fixture.Path);
        b.Subjects.Add(new PermissionSubject { ChannelType = "feishu", UserId = "other", Role = "viewer" });

        Assert.Equal("json_file_conflict", Assert.Throws<VersionedJsonFileException>(() => second.Write(b)).Code);
        Assert.Equal(committed, File.ReadAllBytes(fixture.Path));
        Assert.Throws<VersionedJsonFileException>(() => second.Write(b));
        var reloaded = second.Read();
        reloaded.Subjects.Add(b.Subjects[0]);
        second.Write(reloaded);
        Assert.Equal(2, new PermissionSnapshotFile(fixture.Path).Read().Subjects.Count);
    }

    [Fact]
    public void PostReadCorruptionAndDeletionCannotBeOverwritten()
    {
        using var fixture = new Fixture();
        var file = new PermissionSnapshotFile(fixture.Path);
        var snapshot = file.Read();
        file.Write(snapshot);
        snapshot = file.Read();
        File.WriteAllText(fixture.Path, "damaged", new UTF8Encoding(false));
        Assert.Equal("json_file_conflict", Assert.Throws<VersionedJsonFileException>(() => file.Write(snapshot)).Code);
        Assert.Equal("damaged", File.ReadAllText(fixture.Path, Encoding.UTF8));

        File.Delete(fixture.Path);
        snapshot = file.Read();
        file.Write(snapshot);
        snapshot = file.Read();
        File.Delete(fixture.Path);
        Assert.Throws<VersionedJsonFileException>(() => file.Write(snapshot));
        Assert.False(File.Exists(fixture.Path));
    }

    [Fact]
    public void ExistingLockIsPreservedAndNeverReclaimedByAge()
    {
        using var fixture = new Fixture();
        var file = new PermissionSnapshotFile(fixture.Path);
        var snapshot = file.Read();
        var lockPath = fixture.Path + ".write.lock";
        File.WriteAllText(lockPath, "unconfirmed owner", new UTF8Encoding(false));
        File.SetLastWriteTimeUtc(lockPath, DateTime.UtcNow.AddDays(-30));
        Assert.Equal("json_file_locked", Assert.Throws<VersionedJsonFileException>(() => file.Write(snapshot)).Code);
        Assert.Equal("unconfirmed owner", File.ReadAllText(lockPath, Encoding.UTF8));
        Assert.False(File.Exists(fixture.Path));
    }

    [Fact]
    public void InvalidMutationDoesNotReplaceValidSnapshot()
    {
        using var fixture = new Fixture();
        var file = new PermissionSnapshotFile(fixture.Path);
        var snapshot = file.Read();
        file.Write(snapshot);
        var before = File.ReadAllBytes(fixture.Path);
        snapshot.Subjects.Add(new PermissionSubject { ChannelType = "feishu", UserId = "u", Role = "administrator" });
        Assert.Equal("json_file_invalid", Assert.Throws<VersionedJsonFileException>(() => file.Write(snapshot)).Code);
        Assert.Equal(before, File.ReadAllBytes(fixture.Path));
    }

    [Fact]
    public void JunctionRedirectionAfterReadCannotWriteOutsideTheAdmittedDirectory()
    {
        if (!OperatingSystem.IsWindows()) return;
        using var fixture = new Fixture();
        var admitted = System.IO.Path.Combine(fixture.Root, "admitted");
        var external = System.IO.Path.Combine(fixture.Root, "external");
        Directory.CreateDirectory(admitted);
        Directory.CreateDirectory(external);
        var file = new PermissionSnapshotFile(System.IO.Path.Combine(admitted, "permissions.json"));
        var snapshot = file.Read();
        Directory.Delete(admitted);
        using var command = Process.Start(new ProcessStartInfo
        {
            FileName = "cmd.exe", UseShellExecute = false, CreateNoWindow = true,
            ArgumentList = { "/c", "mklink", "/J", admitted, external },
            RedirectStandardOutput = true, RedirectStandardError = true,
        })!;
        command.WaitForExit();
        Assert.Equal(0, command.ExitCode);
        try
        {
            Assert.Throws<VersionedJsonFileException>(() => file.Write(snapshot));
            Assert.Throws<VersionedJsonFileException>(() => file.Read());
            Assert.Empty(Directory.GetFileSystemEntries(external));
        }
        finally { Directory.Delete(admitted); }
    }

    private static PermissionSubject Owner() => new()
    {
        ChannelType = "feishu", UserId = "owner-id", Role = "owner", DisplayName = "测试管理员 😀",
    };

    private sealed class Fixture : IDisposable
    {
        internal string Root { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "permission-file-" + Guid.NewGuid().ToString("N"));
        internal string Path => System.IO.Path.Combine(Root, "permissions.json");
        internal Fixture() => Directory.CreateDirectory(Root);
        public void Dispose() => Directory.Delete(Root, true);
    }
}
