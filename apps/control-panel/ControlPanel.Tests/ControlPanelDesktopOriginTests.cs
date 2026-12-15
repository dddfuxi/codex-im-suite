using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class ControlPanelDesktopOriginTests
{
    [Theory]
    [InlineData("https://control-panel.local/index.html", true)]
    [InlineData("https://control-panel.local/index.html#runtime", true)]
    [InlineData("http://127.0.0.1:8788/index.html", false)]
    [InlineData("https://control-panel.local:444/index.html", false)]
    [InlineData("https://control-panel.local.attacker.invalid/index.html", false)]
    [InlineData("https://example.invalid/index.html", false)]
    [InlineData("https://control-panel.local/media/download.html", false)]
    [InlineData("https://control-panel.local/index.html?token=fake", false)]
    [InlineData("https://user@control-panel.local/index.html", false)]
    [InlineData(null, false)]
    public void NativeCommandsAndStateRequireThePackagedPanelDocument(string? source, bool expected)
        => Assert.Equal(expected, ControlPanelDesktopOrigin.IsPanelDocument(source));
}
