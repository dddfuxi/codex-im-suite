using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace ClaudeToImControlPanel;

internal sealed record ControlPanelDeploymentInspection(bool HasReceipt, string GeneratedAt, string Error);

internal static class ControlPanelDeploymentReceipt
{
    internal const string FileName = "control-panel-deployment-receipt.json";

    internal static string ResolveStatus(bool panelMismatch, bool bridgeMismatch, ControlPanelDeploymentInspection receipt)
        => panelMismatch ? "outdated" : !string.IsNullOrWhiteSpace(receipt.Error) ? "error" : bridgeMismatch ? "diverged" : "current";

    internal static ControlPanelDeploymentInspection Inspect(string publishedRoot, string liveRoot)
    {
        var receiptPath = Path.Combine(liveRoot, FileName);
        if (!File.Exists(receiptPath)) return new(false, "", "");
        try
        {
            using var stream = new FileStream(receiptPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            using var doc = JsonDocument.Parse(stream);
            var root = doc.RootElement;
            string Read(string name) => root.TryGetProperty(name, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() ?? "" : "";
            var generatedAt = Read("generatedAt");
            if (Read("schema") != "codex-im-suite/control-panel-deployment/v1" || Read("mode") != "control-panel-only")
                return new(true, generatedAt, "面板部署回执 schema 或 mode 无效");
            var sourceHash = Read("sourceHash");
            var deployedHash = Read("deployedHash");
            if (sourceHash.Length != 64 || !sourceHash.All(Uri.IsHexDigit) || deployedHash.Length != 64 || !deployedHash.All(Uri.IsHexDigit))
                return new(true, generatedAt, "面板部署回执 hash 无效");
            if (!string.Equals(sourceHash, ComputeHash(publishedRoot), StringComparison.OrdinalIgnoreCase))
                return new(true, generatedAt, "面板部署回执与当前发布目录不一致");
            if (!string.Equals(sourceHash, deployedHash, StringComparison.OrdinalIgnoreCase)
                || !string.Equals(deployedHash, ComputeHash(liveRoot), StringComparison.OrdinalIgnoreCase))
                return new(true, generatedAt, "面板部署回执与当前 live 文件不一致");
            return new(true, generatedAt, "");
        }
        catch (Exception ex)
        {
            return new(true, "", $"面板部署回执校验失败：{ex.Message}");
        }
    }

    // Keep identical to Get-ControlPanelDeploymentHash in sync-live-skill.ps1:
    // relative path + LF + uppercase file SHA-256, culture-sorted, LF-joined.
    internal static string ComputeHash(string root)
    {
        var entries = EnumeratePayloadFiles(root)
            .Select(file =>
            {
                using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                return Path.GetRelativePath(root, file).Replace('\\', '/') + "\n" + Convert.ToHexString(SHA256.HashData(stream));
            })
            .OrderBy(entry => entry, StringComparer.CurrentCultureIgnoreCase);
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\n", entries)))).ToLowerInvariant();
    }

    private static IEnumerable<string> EnumeratePayloadFiles(string root)
    {
        foreach (var file in Directory.EnumerateFiles(root))
            if (!string.Equals(Path.GetFileName(file), FileName, StringComparison.OrdinalIgnoreCase))
                yield return file;
        foreach (var dir in Directory.EnumerateDirectories(root))
        {
            // Exclude before traversal: WebView cache subtrees can be locked or ACL-restricted.
            if (string.Equals(Path.GetFileName(dir), "CodexImSuiteControlPanel.exe.WebView2", StringComparison.OrdinalIgnoreCase)) continue;
            foreach (var file in EnumeratePayloadFiles(dir)) yield return file;
        }
    }
}
