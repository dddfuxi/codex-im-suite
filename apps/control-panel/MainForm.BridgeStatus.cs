using System.Text;
using System.Text.Json;

namespace ClaudeToImControlPanel;

internal sealed partial class MainForm
{
    private System.Windows.Forms.Timer? _bridgeStatusRefreshTimer;
    private bool _bridgeStatusPushPending;
    private string? _lastBridgeStatusChangeKey;

    private BridgePanelStatusSnapshot ReadCurrentBridgePanelStatus()
    {
        try
        {
            var raw = File.Exists(_statusJsonPath) ? File.ReadAllText(_statusJsonPath, Encoding.UTF8) : "";
            var status = string.IsNullOrWhiteSpace(raw) ? null : JsonSerializer.Deserialize<BridgeRuntimeStatus>(raw, JsonOptions);
            var alive = status is not null && status.Pid > 0 && IsBridgeProcessAlive(status.Pid);
            return BridgePanelStatus.Create(status, ReadBridgeRuntimeAudit(), alive, DateTimeOffset.UtcNow);
        }
        catch
        {
            return new("状态读取失败，等待下一次刷新", "unreadable");
        }
    }

    private void InitializeBridgeStatusRefresh()
    {
        _lastBridgeStatusChangeKey = ReadCurrentBridgePanelStatus().ChangeKey;
        _bridgeStatusRefreshTimer = new System.Windows.Forms.Timer { Interval = 5000 };
        _bridgeStatusRefreshTimer.Tick += async (_, _) =>
        {
            if (_bridgeStatusPushPending || IsDisposed) return;
            var snapshot = ReadCurrentBridgePanelStatus();
            if (snapshot.ChangeKey == _lastBridgeStatusChangeKey) return;
            _bridgeStatusPushPending = true;
            try
            {
                _bridgeStatus.Text = snapshot.Text;
                await PushWebStateAsync();
                _lastBridgeStatusChangeKey = snapshot.ChangeKey;
            }
            catch (Exception ex)
            {
                AppendWebDiagnostics($"bridge state refresh failed: {ex.GetType().Name}");
            }
            finally
            {
                _bridgeStatusPushPending = false;
            }
        };
        _bridgeStatusRefreshTimer.Start();
    }
}
