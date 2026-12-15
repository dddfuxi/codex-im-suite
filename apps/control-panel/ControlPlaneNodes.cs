namespace ClaudeToImControlPanel;

internal sealed partial class MainForm
{
    private WebNodeSnapshot BuildNodeSnapshot(
        string suiteVersion,
        WebServiceItem[] services,
        WebMcpItem[] mcpItems,
        (int Total, int Enabled, int Disabled, int MissingSources) extensions)
        => LocalPanelNode.Create(suiteVersion, services, mcpItems, extensions, File.Exists(_workflowStatusPath),
            Directory.Exists(_mediaCacheDir), DateTimeOffset.Now);
}

internal static class LocalPanelNode
{
    // A local panel read proves the node answered. Optional tools, installed files and
    // the selected bot's process are separate observations, not node heartbeats.
    internal static WebNodeSnapshot Create(
        string suiteVersion, WebServiceItem[] services, WebMcpItem[] mcpItems,
        (int Total, int Enabled, int Disabled, int MissingSources) extensions,
        bool hasLedger, bool hasMediaDirectory, DateTimeOffset observedAt)
    {
        var generatedAt = observedAt.ToString("O");
        var bridge = services.FirstOrDefault(item => item.Id == "bridge");
        var running = bridge?.Status == "ok";
        var stopped = bridge?.Status == "warning";
        var ws = running ? bridge?.Connection : null;
        WebNodeCapability[] capabilities =
        [
            new("bridge", "Bridge 进程", "bridge", running ? "online" : stopped ? "offline" : "unknown",
                running ? "当前机器人正在运行" : stopped ? "当前机器人未运行" : "未确认进程状态", "medium"),
            new("feishu.ws", "飞书长连接", "bridge", ws switch
                {
                    "connected" => "online", "connecting" => "degraded", "disconnected" => "offline", _ => "unknown",
                },
                ws switch
                {
                    "connected" => "已连接，消息收发以任务回执为准", "connecting" => "正在连接",
                    "disconnected" => "连接已断开", _ => "尚无当前进程的连接状态",
                }, "medium"),
            new("mcp.inventory", "MCP 清单", "mcp", "unknown",
                $"已启用 {mcpItems.Count(item => item.Enabled)} / 共 {mcpItems.Length}，检测到 {mcpItems.Count(item => item.IsRunning)} 个进程", "medium"),
            new("extension.inventory", "扩展目录", "extension", extensions.MissingSources > 0 ? "degraded" : "unknown",
                $"已启用 {extensions.Enabled} / 共 {extensions.Total}，缺少来源 {extensions.MissingSources}", "medium"),
            new("workflow.trace", "任务记录", "executor", "unknown", hasLedger ? "已找到记录文件" : "未发现记录文件", "low"),
            new("media.proxy", "媒体缓存", "media", "unknown", hasMediaDirectory ? "已找到缓存目录" : "未发现缓存目录", "low"),
        ];
        var local = new WebNodeAgent("local", "本机 Windows", "local", "online", suiteVersion, "", generatedAt, capabilities,
            "当前机器人的服务和任务在这台电脑上管理。", true, true);
        return new WebNodeSnapshot("codex-im-suite/control-plane-state/v1", generatedAt, local.NodeId, [local]);
    }
}
