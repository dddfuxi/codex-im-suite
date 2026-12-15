using ClaudeToImControlPanel;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class ProjectRegistryEditorTests : IDisposable
{
    private readonly string _folder = Directory.CreateTempSubdirectory("cti-project-test-").FullName;
    private string Home => Path.Combine(_folder, "state");
    private string FilePath => Path.Combine(Home, "project-registry.json");
    private string Old => Path.Combine(_folder, "unavailable");
    private string New => Path.Combine(_folder, "replacement");
    private string Other => Path.Combine(_folder, "other");

    public ProjectRegistryEditorTests()
    {
        Directory.CreateDirectory(Home);
        Directory.CreateDirectory(Path.Combine(New, "Game", "Assets"));
        Directory.CreateDirectory(Path.Combine(New, "Game", "ProjectSettings"));
        File.WriteAllText(Path.Combine(New, "Game", "ProjectSettings", "ProjectSettings.asset"), "fixture");
        File.WriteAllText(FilePath, JsonSerializer.Serialize(new {
            schema = "codex-im-suite/project-registry/v1", metadata = "preserve",
            projects = new object[] {
                new { id="unity", displayName="游戏", type="unity", enabled=true, workspaceRoot=Old,
                    accessMode="read_only", unityProjectRoot=Path.Combine(Old, "Game"), mcpProfileIds=new[]{"profile:a"}, other=73 },
                new { id="other", displayName="其他", type="generic", enabled=true, workspaceRoot=Other, accessMode="read_only" }
            }
        }));
    }
    public void Dispose() => Directory.Delete(_folder, recursive: true);
    private ProjectRegistryEditor Open(params string[] settings)
        => MainForm.ReadProjectEditor(Home, Path.Combine(_folder, "codex"), settings);

    [Fact]
    public void AUserClickFromTheLocalPanelCanOpenOnlyTheFixedDialog()
    {
        var origin = ControlPanelDesktopOrigin.Entry.AbsoluteUri;
        const string outside = "http://localhost:8788/index.html";
        const string link = MainForm.ProjectEditorLink;
        Assert.True(MainForm.MayOpenProjectEditor(true, origin, origin, link));
        Assert.False(MainForm.MayOpenProjectEditor(false, origin, origin, link));
        Assert.False(MainForm.MayOpenProjectEditor(true, origin, outside, link));
        Assert.False(MainForm.MayOpenProjectEditor(true, outside, origin, link));
        Assert.False(MainForm.MayOpenProjectEditor(true, origin, origin, link + "?path=C:/"));
    }

    [Fact]
    public void RepairPreservesUnitySuffixAndUnrelatedDataAndRequiresSeparateWriteChoice()
    {
        var raw = File.ReadAllText(FilePath);
        var editor = Open();
        var change = editor.Preview("unity", New, "read_only");
        Assert.Equal(raw, File.ReadAllText(FilePath));
        Assert.Equal(Path.Combine(New, "Game"), change.UnityProjectRoot);
        editor.Save(change);
        var actual = JsonNode.Parse(File.ReadAllText(FilePath))!;
        Assert.Equal("preserve", actual["metadata"]!.GetValue<string>());
        Assert.Equal(73, actual["projects"]![0]!["other"]!.GetValue<int>());
        Assert.Equal("read_only", actual["projects"]![0]!["accessMode"]!.GetValue<string>());
        Assert.True(JsonNode.DeepEquals(JsonNode.Parse(raw)!["projects"]![1], actual["projects"]![1]));
        var permissions = Open("CTI_ALLOWED_WORKSPACE_ROOTS=" + New);
        permissions.Save(permissions.Preview("unity", New, "read_write"));
        var saved = Open().Projects.Single(x => x.Id == "unity");
        Assert.Equal("read_write", saved.AccessMode);
        Assert.Equal("profile:a", Assert.Single(saved.McpProfileIds!));
        Assert.False(Directory.Exists(Old));
        Assert.False(Directory.Exists(Other));
    }

    [Fact]
    public void ARelocationCannotUnshadowALegacyRootOrMoveIntoADeniedOrRegisteredTree()
    {
        var raw = File.ReadAllText(FilePath);
        foreach (var settings in new[] { "CTI_DEFAULT_WORKDIR=" + Old, "CTI_ALLOWED_WORKSPACE_ROOTS='" + Other + "|" + Old + "'",
            "CTI_ALLOWED_WORKSPACE_ROOTS=" + Path.Combine(Old, "Game"), "CTI_PROJECT_DENIED_ROOTS=" + New,
            "CTI_MEMORY_REPO_DIR=" + New, "CTI_UPLOAD_CACHE_DIR=" + New })
            Assert.Throws<InvalidOperationException>(() => Open(settings).Preview("unity", New, "read_write"));
        var editor = Open();
        foreach (var invalid in new[] { Home, _folder, Path.GetPathRoot(New)!, Path.Combine(New,"..","replacement"),
            Old, @"\\server\share", "relative", @"C:\PROGRA~1", @"D:\file:stream" })
            Assert.ThrowsAny<Exception>(() => editor.Preview("other", invalid, "read_write"));
        Assert.ThrowsAny<Exception>(() => editor.Preview("unity", Path.Combine(New, "Game"), "read_write"));
        Assert.ThrowsAny<Exception>(() => editor.Preview("no-id", New, "read_write"));
        Assert.Equal(raw, File.ReadAllText(FilePath));
    }

    [Fact]
    public void RecheckUnityMarkersAndRejectConcurrentOrCorruptRegistry()
    {
        var first = Open();
        var change = first.Preview("unity", New, "read_write");
        var marker = Path.Combine(New, "Game", "ProjectSettings", "ProjectSettings.asset");
        File.Delete(marker);
        Assert.Throws<InvalidOperationException>(() => first.Save(change));
        File.WriteAllText(marker, "new fixture");
        var text = File.ReadAllText(FilePath) + "\n";
        File.WriteAllText(FilePath, text);
        Assert.Equal("json_file_conflict", Assert.Throws<VersionedJsonFileException>(() => first.Save(change)).Code);
        Assert.Equal(text, File.ReadAllText(FilePath));
        foreach (var invalid in new[] { "{", text.Replace("\"schema\":", "\"schema\":\"other\",\"schema\":"),
            text.Replace("\"other\",\"displayName\"", "\"unity\",\"displayName\""), text.Replace("read_only", "admin") })
        {
            File.WriteAllText(FilePath, invalid);
            Assert.Throws<VersionedJsonFileException>(() => Open());
            Assert.Equal(invalid, File.ReadAllText(FilePath));
        }
        File.Delete(FilePath);
        Assert.Throws<VersionedJsonFileException>(() => Open());
        Assert.False(File.Exists(FilePath));
    }

    [Fact]
    public void StoppedStateRejectsAmbiguousOutputActivePidsAndLiveSupervisors()
    {
        const string stopped = "Bridge is not running";
        bool Check(string output) => MainForm.ProjectBridgeStopped(0, output, "", Home);
        Assert.True(Check(stopped));
        Assert.True(Check("Windows Service 'fixture': Stopped\n" + stopped));
        Assert.False(Check("Supervisor process is running (PID: 42)\n" + stopped));
        Assert.False(Check("Windows Service 'fixture': Running\n" + stopped));
        Assert.False(Check("Bridge PID belongs to an unconfirmed Runtime; leaving state unchanged"));
        Assert.False(MainForm.ProjectBridgeStopped(1, stopped, "", Home));
        var runtime = Directory.CreateDirectory(Path.Combine(Home, "runtime")).FullName;
        var flag = Path.Combine(runtime, "bridge-supervisor.pid");
        File.WriteAllText(flag, "unknown");
        Assert.False(Check(stopped));
        File.Delete(flag);
        File.WriteAllText(Path.Combine(runtime, "status.json"), JsonSerializer.Serialize(new { running=false, pid=Environment.ProcessId }));
        Assert.False(Check(stopped));
    }
}
