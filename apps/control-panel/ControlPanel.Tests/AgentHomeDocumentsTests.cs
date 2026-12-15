using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class AgentHomeDocumentsTests : IDisposable
{
    private readonly string _root = Directory.CreateTempSubdirectory("cti-agent-home-").FullName;
    private string Document(string id = "guide") => Path.Combine(_root, AgentHomeDocuments.Names[id]);
    private string? _opened;
    private AgentHomePreview? Request(string json = """{"id":"guide"}""", bool local = true,
        string command = AgentHomeDocuments.Preview, string? root = null)
    {
        using var payload = JsonDocument.Parse(json);
        return AgentHomeDocuments.Execute(command, payload.RootElement, local, new BotFleet(_root), _root, root ?? _root,
            path => _opened = path);
    }
    public void Dispose() => Directory.Delete(_root, true);

    [Fact]
    public void OnlyExplicitPreviewReadsThePlainTextIntoTheResponse()
    {
        const string privateText = "私有记忆 <script>doNotExecute()</script>\r\n𠮷";
        File.WriteAllText(Document(), privateText, Encoding.UTF8);
        var snapshot = MemoryLayoutInspector.Inspect(_root);
        Assert.Equal("utf8", snapshot.AgentHome.Single(e => e.Id == "guide").Health);
        Assert.Equal(4, snapshot.AgentHome.Count(e => e.Health == "missing"));
        Assert.DoesNotContain("doNotExecute", JsonSerializer.Serialize(snapshot, JsonSerializerOptions.Web));
        Assert.Equal(new AgentHomePreview("guide", privateText), Request());
        Assert.Null(_opened);
        Assert.Null(Request(command: AgentHomeDocuments.Open));
        Assert.Equal(Document(), _opened);
    }

    [Theory]
    [InlineData("invalid_utf8")]
    [InlineData("empty")]
    [InlineData("nul")]
    [InlineData("replacement")]
    [InlineData("too_large")]
    public void InvalidInputPreservesTheExactFileAndRefusesPreview(string defect)
    {
        byte[] bytes = defect switch
        {
            "invalid_utf8" => [0xff, 0xfe, 0x61],
            "empty" => Encoding.UTF8.GetBytes("\uFEFF \r\n"),
            "nul" => Encoding.UTF8.GetBytes("abc\0def"),
            "replacement" => Encoding.UTF8.GetBytes("abc\uFFFDdef"),
            _ => new byte[AgentHomeDocuments.MaxBytes + 1]
        };
        File.WriteAllBytes(Document(), bytes);
        Assert.Equal(defect, AgentHomeDocuments.Inspect(_root).Single(e => e.Id == "guide").Health);
        Assert.Throws<InvalidOperationException>(() => Request());
        Assert.True(bytes.AsSpan().SequenceEqual(File.ReadAllBytes(Document())));
    }

    [Fact]
    public void SuspectTextIsNotSilentlyRepairedAndUnreadableIsNotMissing()
    {
        var text = "这是之前损坏的标题：" + new string('?', 7);
        File.WriteAllText(Document(), text);
        Assert.Equal("suspect", AgentHomeDocuments.Inspect(_root).Single(e => e.Id == "guide").Health);
        Assert.Equal(text, Request()!.Text);
        using var locked = new FileStream(Document(), FileMode.Open, FileAccess.Write, FileShare.None);
        Assert.Equal("unreadable", AgentHomeDocuments.Inspect(_root).Single(e => e.Id == "guide").Health);
        Assert.Throws<InvalidOperationException>(() => Request());
    }

    [Theory]
    [InlineData("""{"id":"guide"}""", false)]
    [InlineData("""{"id":"../private"}""", true)]
    [InlineData("""{"id":"guide","path":"outside"}""", true)]
    [InlineData("""{"id":"identity","id":"guide"}""", true)]
    [InlineData("""{"ID":"guide"}""", true)]
    [InlineData("""{"id":"记忆库说明.md"}""", true)]
    public void NoRemoteOrArbitraryPathFallback(string payload, bool local)
    {
        File.WriteAllText(Document(), "must-not-leak");
        foreach (var command in new[] { AgentHomeDocuments.Open, AgentHomeDocuments.Preview })
        {
            Assert.Throws<InvalidOperationException>(() => Request(payload, local, command));
            Assert.Equal("owner", MainForm.RequiredRoleForControlCommand(command));
            using var doc = JsonDocument.Parse(payload);
            Assert.Empty(MainForm.ControlApiAuditPayloadSummary(command, doc.RootElement));
        }
        Assert.Null(_opened);
    }

    [Fact]
    public void RechecksCurrentBindingAndRejectsHardLinksAfterLayoutWasRead()
    {
        File.WriteAllText(Document(), "private");
        Assert.Equal("utf8", AgentHomeDocuments.Inspect(_root).Single(e => e.Id == "guide").Health);
        Assert.Throws<InvalidOperationException>(() => Request(root: Path.Combine(_root, "wrong")));
        Assert.True(CreateHardLinkW(Path.Combine(_root, "another"), Document(), IntPtr.Zero));
        Assert.Equal("redirected", AgentHomeDocuments.Inspect(_root).Single(e => e.Id == "guide").Health);
        Assert.Throws<InvalidOperationException>(() => Request());
        Assert.Throws<InvalidOperationException>(() => Request(command: AgentHomeDocuments.Open));
        Assert.Null(_opened);
    }

    [Fact]
    public void MissingCorruptAndUnsupportedMetricsStayUnknownButARealZeroIsShown()
    {
        var history = Directory.CreateDirectory(Path.Combine(_root, ".cti-self-history")).FullName;
        var file = Path.Combine(history, "metrics.json");
        Assert.Null(MemoryLayoutInspector.Inspect(_root).SelfMaintenance.ClassifierCalls);
        File.WriteAllText(file, "{");
        Assert.Null(MemoryLayoutInspector.Inspect(_root).SelfMaintenance.ClassifierCalls);
        File.WriteAllText(file, """{"protocol":"v999","totalCalls":14}""");
        Assert.Null(MemoryLayoutInspector.Inspect(_root).SelfMaintenance.ClassifierCalls);
        File.WriteAllText(file, """{"protocol":"cti-self-maintenance-metrics/v1","totalCalls":0,"errors":-1}""");
        var metrics = MemoryLayoutInspector.Inspect(_root).SelfMaintenance;
        Assert.Equal(0, metrics.ClassifierCalls);
        Assert.Null(metrics.ClassifierErrors);
        Assert.Null(metrics.LastUpdatedAt);
        Assert.Null(metrics.TrialRuleCount);
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool CreateHardLinkW(string newName, string existingName, IntPtr reserved);
}
