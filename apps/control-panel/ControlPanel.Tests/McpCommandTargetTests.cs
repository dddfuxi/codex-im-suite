using System.Diagnostics;
using ClaudeToImControlPanel;
using Xunit;

namespace ControlPanel.Tests;

public sealed class McpCommandTargetTests
{
    [Fact]
    public void StaleOrAmbiguousRequestsCannotFallBackToTheLastTool()
    {
        var a = new McpManifest { Id = "first" };
        var b = new McpManifest { Id = "second" };
        Assert.Same(b, MainForm.ResolveMcpTarget([a, b], "second"));
        Assert.Throws<InvalidOperationException>(() => MainForm.ResolveMcpTarget([a], "second"));
        Assert.Throws<InvalidOperationException>(() => MainForm.ResolveMcpTarget([a], ""));
        Assert.Throws<InvalidOperationException>(() => MainForm.ResolveMcpTarget([a, new() { Id = "FIRST" }], "first"));
    }

    [Fact]
    public void AStaleCommandCannotDiscardAnotherServiceAndMalformedLedgersStayIntact()
    {
        var path = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N") + ".json");
        try
        {
            var original = MainForm.OpenMcpLedger(path);
            var stale = MainForm.OpenMcpLedger(path);
            var first = original.Read(() => new());
            var second = stale.Read(() => new());
            first.Add("a", new() { Id = "a", ProcessId = 123 });
            second.Add("b", new() { Id = "b", ProcessId = 456 });
            original.Write(first);
            Assert.Throws<VersionedJsonFileException>(() => stale.Write(second));
            Assert.Equal("a", Assert.Single(original.Read(() => new())).Key);
            File.WriteAllText(path, """{"a":{"Id":"a","ProcessId":1,"processId":2}}""");
            var prior = File.ReadAllBytes(path);
            Assert.Throws<VersionedJsonFileException>(() => original.Read(() => new()));
            Assert.Throws<VersionedJsonFileException>(() => original.Write(second));
            Assert.Equal(prior, File.ReadAllBytes(path));
        }
        finally { File.Delete(path); }
    }

    [Fact]
    public void StopRequiresTheSameLauncherProcessAndManifest()
    {
        var utf8 = "$OutputEncoding=[Console]::InputEncoding=[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);";
        using var process = Process.Start(new ProcessStartInfo(McpPanelProcessEnvironment.PowerShellPath)
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            ArgumentList = { "-NoProfile", "-NonInteractive", "-Command", utf8 + "[Console]::ReadLine() | Out-Null" },
        })!;
        try
        {
            var manifest = new McpManifest { Id = "tool" };
            var record = new McpServiceState { Id = manifest.Id, ProcessId = process.Id,
                Launcher = "test.ps1", WorkingDirectory = "root" };
            Assert.False(record.Owns(manifest, process, "test.ps1", "root"));
            record.StartedUtcTicks = process.StartTime.ToUniversalTime().Ticks;
            Assert.True(record.Owns(manifest, process, "test.ps1", "root"));
            Assert.False(record.Owns(manifest, process, "replacement.ps1", "root"));
            Assert.False(record.Owns(new() { Id = "other" }, process, "test.ps1", "root"));
            record.StartedUtcTicks--;
            Assert.False(record.Owns(manifest, process, "test.ps1", "root"));
        }
        finally
        {
            process.StandardInput.Close();
            if (!process.WaitForExit(5000)) process.Kill(entireProcessTree: true);
        }
    }
}
