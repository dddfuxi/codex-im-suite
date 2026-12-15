namespace ClaudeToImControlPanel;

internal sealed record BridgePanelStatusSnapshot(string Text, string ChangeKey, string? Connection = null, string? LastMessageEventAt = null);

internal static class BridgePanelStatus
{
    internal static bool IsCurrent(BridgeRuntimeStatus? status, BridgeRuntimeAuditRecord? audit,
        bool processAlive, DateTimeOffset observedAt) =>
        status?.Running == true && status.Pid > 0 && processAlive && audit is not null
            && audit.Pid == status.Pid
            && (string.IsNullOrWhiteSpace(status.RunId)
                || string.Equals(status.RunId, audit.RunId, StringComparison.Ordinal))
            && DateTimeOffset.TryParse(audit.LastHeartbeatAt, out var heartbeat)
            && heartbeat <= observedAt.AddSeconds(5)
            && heartbeat >= observedAt.AddSeconds(-30);

    public static BridgePanelStatusSnapshot Create(
        BridgeRuntimeStatus? status,
        BridgeRuntimeAuditRecord? audit,
        bool processAlive,
        DateTimeOffset observedAt)
    {
        var running = status?.Running == true && status.Pid > 0 && processAlive;
        var channels = status?.Channels is { Length: > 0 } ? string.Join(", ", status.Channels) : "(none)";
        var lines = new List<string> { running ? "运行中" : "未运行" };
        if (running)
        {
            lines.Add($"PID {status!.Pid}");
            lines.Add($"Channels: {channels}");
        }

        var auditCurrent = IsCurrent(status, audit, processAlive, observedAt);
        if (audit is not null)
        {
            var suffix = auditCurrent ? "" : "（历史记录）";
            var active = audit.LastActiveRequest is null
                ? "(none)"
                : $"{audit.LastActiveRequest.DisplayName} / {audit.LastActiveRequest.Stage}";
            lines.Add($"最近阶段: {audit.LastStage ?? "(none)"}{suffix}");
            lines.Add($"最近活跃请求: {active}{suffix}");
            lines.Add($"最近 WS 状态: {audit.FeishuWs?.State ?? "(unknown)"}{suffix}");
            lines.Add($"私聊补捞状态: {audit.FeishuP2pPoll?.State ?? "(unknown)"}{suffix}");
            lines.Add($"最近退出原因: {audit.LastExitReason ?? "(none)"}{suffix}");
        }

        // 心跳时间与 polling/idle 每几秒变化，不应触发整页 Git/历史重建。
        // Recovery polling can also register a message. This is observation, not proof of WS delivery.
        string? lastMessageEventAt = auditCurrent && audit!.FeishuWs?.LastEventType == "im.message.receive_v1"
            && DateTimeOffset.TryParse(audit.StartedAt, out var start)
            && DateTimeOffset.TryParse(audit.FeishuWs.LastEventAt, out var received)
            && received >= start && received <= observedAt.AddSeconds(5)
            ? received.ToString("o") : null;
        var key = string.Join("|", running, status?.Pid, status?.RunId, channels,
            auditCurrent, audit?.LastStage, audit?.FeishuWs?.State, lastMessageEventAt, audit?.LastExitReason);
        var connection = auditCurrent ? audit?.FeishuWs?.State switch
        {
            "connected" => "connected",
            "connecting" or "reconnecting" => "connecting",
            "closed" or "disconnected" or "error" => "disconnected",
            _ => null
        } : null;
        return new(string.Join(Environment.NewLine, lines), key, connection, lastMessageEventAt);
    }
}
