namespace ClaudeToImControlPanel;

internal static class ControlPanelDesktopOrigin
{
    internal const string Host = "control-panel.local";
    internal static readonly Uri Entry = new($"https://{Host}/index.html");

    internal static bool IsPanelDocument(string? source)
        => Uri.TryCreate(source, UriKind.Absolute, out var uri)
            && string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.Ordinal)
            && string.Equals(uri.Host, Host, StringComparison.OrdinalIgnoreCase)
            && uri.IsDefaultPort
            && string.IsNullOrEmpty(uri.UserInfo)
            && uri.AbsolutePath == Entry.AbsolutePath
            && string.IsNullOrEmpty(uri.Query);
}
