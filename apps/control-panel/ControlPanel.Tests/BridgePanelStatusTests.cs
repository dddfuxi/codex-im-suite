using ClaudeToImControlPanel;
using Xunit;

namespace ControlPanel.Tests;

public sealed class BridgePanelStatusTests
{
    private static readonly DateTimeOffset Now = DateTimeOffset.Parse("2026-11-03T09:30:00Z");

    private static BridgeRuntimeStatus RunningStatus() => new() { Running = true, Pid = 123, RunId = "current", Channels = ["feishu"] };
    private static BridgeRuntimeAuditRecord ConnectedAudit() => new()
    {
        Pid = 123, RunId = "current", LastHeartbeatAt = Now.ToString("o"),
        FeishuWs = new() { State = "connected" }, FeishuP2pPoll = new() { State = "idle" },
    };

    [Fact]
    public void ConnectionDoesNotImplyReceiptAndOldOrFutureMessagesAreNotCurrent()
    {
        var audit = ConnectedAudit();
        audit.StartedAt = Now.AddMinutes(-1).ToString("o");
        BridgePanelStatusSnapshot Read() => BridgePanelStatus.Create(RunningStatus(), audit, true, Now);
        var fresh = Read();
        Assert.Null(fresh.LastMessageEventAt);
        audit.FeishuWs!.LastEventType = "im.message.receive_v1";
        audit.FeishuWs.LastEventAt = Now.AddMinutes(-2).ToString("o");
        Assert.Null(Read().LastMessageEventAt);
        audit.FeishuWs.LastEventAt = Now.AddMinutes(1).ToString("o");
        Assert.Null(Read().LastMessageEventAt);
        audit.FeishuWs.LastEventAt = Now.ToString("o");
        Assert.Equal(audit.FeishuWs.LastEventAt, Read().LastMessageEventAt);
        Assert.NotEqual(fresh.ChangeKey, Read().ChangeKey);
        audit.RunId = "old";
        Assert.Null(Read().LastMessageEventAt);
    }

    [Fact]
    public void DeadProcessCannotBeShownAsRunningBecauseOfOldConnectedAudit()
    {
        var snapshot = BridgePanelStatus.Create(RunningStatus(), ConnectedAudit(), false, Now);
        Assert.StartsWith("未运行", snapshot.Text);
        Assert.Contains("connected（历史记录）", snapshot.Text);
    }

    [Theory]
    [InlineData("previous", 0)]
    [InlineData("current", -60)]
    [InlineData("current", 60)]
    public void AuditRequiresSameRunAndRecentHeartbeat(string runId, int heartbeatOffset)
    {
        var audit = ConnectedAudit();
        audit.RunId = runId;
        audit.LastHeartbeatAt = Now.AddSeconds(heartbeatOffset).ToString("o");
        var snapshot = BridgePanelStatus.Create(RunningStatus(), audit, true, Now);
        Assert.StartsWith("运行中", snapshot.Text);
        Assert.Contains("connected（历史记录）", snapshot.Text);
    }

    [Fact]
    public void CurrentConnectedProcessIsLiveAndPollingChangesDoNotRebuildWholePage()
    {
        var audit = ConnectedAudit();
        var before = BridgePanelStatus.Create(RunningStatus(), audit, true, Now);
        audit.LastHeartbeatAt = Now.AddSeconds(2).ToString("o");
        audit.FeishuP2pPoll!.State = "polling";
        var after = BridgePanelStatus.Create(RunningStatus(), audit, true, Now.AddSeconds(2));
        Assert.DoesNotContain("历史记录", before.Text);
        Assert.Equal(before.ChangeKey, after.ChangeKey);
        Assert.NotEqual(before.ChangeKey, BridgePanelStatus.Create(RunningStatus(), audit, false, Now).ChangeKey);
    }
}
