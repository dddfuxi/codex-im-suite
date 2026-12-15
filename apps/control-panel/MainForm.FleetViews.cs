using Microsoft.Web.WebView2.WinForms;

namespace ClaudeToImControlPanel;

internal sealed partial class MainForm
{
    // The original top-level window owns the API for its entire lifetime.
    // An embedded child has a separate immutable home, permissions, browser
    // profile, media mapping and command lifetime, and never owns the API.
    private readonly MainForm? _desktopOwner;
    private MainForm? _selectedChild;
    private bool _viewSwitchPending;
    private int _activeOperations;
    private bool IsSelectedView => _desktopOwner == null ? _selectedChild == null : _desktopOwner._selectedChild == this;
    private bool IsCurrentBrowser(WebView2 browser) =>
        !IsDisposed && !Disposing && _webReady && browser == _webView && !browser.IsDisposed;

    internal const string SharedActionReason = "此操作会更改本机共享组件，请切回主机器人。";

    // Switching views does not switch the installation. Skill management
    // goes through its own per-home Runtime gateway, never the raw installer.
    internal static bool SharedAction(string action, bool privateManifest = false, bool managedSkill = false)
        => action is "update" or "register" || (action == "install" && !managedSkill)
            || (action is "enable" or "disable" && !privateManifest && !managedSkill);

    private RuntimeActionContract[] ViewActions(IEnumerable<RuntimeActionContract> actions,
        string? manifestPath, bool managedSkill = false)
    {
        if (!_fleet.IsChild) return actions.ToArray();
        var personal = IsUserExtensionPath(manifestPath);
        return actions.Select(action => SharedAction(action.Id, personal, managedSkill)
            ? action with { Enabled = false, Reason = SharedActionReason } : action).ToArray();
    }

    private void RequireViewAction(string action, string? manifestPath = null)
    {
        if (!_fleet.IsChild) return;
        if (SharedAction(action, IsUserExtensionPath(manifestPath)))
            throw new InvalidOperationException(SharedActionReason);
        if (manifestPath != null && BotFleet.Bytes(manifestPath) == null)
            throw new InvalidOperationException("当前机器人的扩展清单不可用。");
    }

    // Only background reads may still be in flight when a view is retired.
    // New commands are guarded by default, including credential dialogs.
    internal static bool RequiresSettledView(string command) => command is not
        ("botFleet.list" or "botFleet.open" or "state.refresh" or "workflow.listRuns" or
        "settings.listReplyPresets" or "runtime.listUnits" or "scheduledTasks.status" or
        "scheduledTasks.list" or "extension.installJobs" or "permissions.groups.get");

    private async Task SwitchViewAsync(MainForm source, string id)
    {
        if (_desktopOwner != null || _fleet.IsChild || source != (_selectedChild ?? this) || source._viewSwitchPending)
            throw new InvalidOperationException("机器人视图已改变，请重试。");
        if (source._activeOperations != 0 || source._editingProject || source._showingLocalEditor)
            throw new InvalidOperationException("操作尚未完成，请稍后切换机器人。");
        lock (source._extensionInstallJobLock)
            if (source._extensionInstallJobs.Values.Any(job => job.Process != null || job.Status == "running"))
                throw new InvalidOperationException("模型仍在安装，请在完成或取消后切换。");
        if (source._fleet.CurrentId == id) throw new InvalidOperationException("已在当前机器人。");

        var target = _fleet.OpenView(id);
        var revision = target.Read(id).Revision;
        source._viewSwitchPending = true;
        var previous = source._webView;
        MainForm? next = null;
        try
        {
            // Leave the WebView2 callback before creating or closing a browser.
            await Task.Yield();
            previous.Enabled = false;
            if (target.IsChild)
            {
                next = new MainForm(target, this)
                {
                    TopLevel = false, FormBorderStyle = FormBorderStyle.None, ShowInTaskbar = false,
                    Dock = DockStyle.Fill, MinimumSize = Size.Empty,
                };
                Controls.Add(next);
                next.SendToBack();
                next.Show();
                next.InitializeManifestWatcher();
            }
            else
            {
                next = this;
                _webView = new WebView2 { Dock = DockStyle.Fill };
                _webShell.Controls.Add(_webView);
                _webView.BringToFront();
                _sessionDetailCache.Clear();
                _auditSummaryByMessageId = null;
            }
            next.LoadConfig();
            next.LoadManifests();
            next.RenderMcpList();
            await next.InitializeWebViewAsync(forSwitch: true);
            if (IsDisposed || source.IsDisposed || next.IsDisposed || source != (_selectedChild ?? this))
                throw new InvalidOperationException("窗口已关闭。");
            // Recheck the native binding after the asynchronous browser startup.
            if (_fleet.OpenView(id).Read(id).Revision != revision)
                throw new InvalidOperationException("目标配置在切换期间已变更，请重新选择。");
        }
        catch
        {
            if (next != null) next.RetireView();
            if (!previous.IsDisposed) previous.Enabled = true;
            source._viewSwitchPending = false;
            throw;
        }

        _selectedChild = next == this ? null : next;
        if (_selectedChild == null) _webShell.BringToFront();
        else _selectedChild.BringToFront();
        source.RetireView();
        source._viewSwitchPending = false;
        next._webView.Focus();
        _ = next.RefreshViewAsync(switched: true);
    }

    private async Task RefreshViewAsync(bool switched = false)
    {
        var browser = _webView;
        try
        {
            if (_bridgeStatusRefreshTimer == null) InitializeBridgeStatusRefresh();
            else _bridgeStatusRefreshTimer.Start();
            // Give settings its saved snapshot without waiting for the first
            // sweep of external services. The initial desktop navigation pushes
            // its own state; a switched view was kept behind the previous one.
            if (switched)
            {
                try { await PushWebStateAsync(); }
                catch (Exception ex)
                {
                    if (IsCurrentBrowser(browser)) AppendWebDiagnostics($"initial view state failed: {ex.GetType().Name}");
                }
                if (!IsCurrentBrowser(browser)) return;
            }
            await RefreshAllAsync();
            if (IsCurrentBrowser(browser)) await PushWebStateAsync();
        }
        catch (Exception ex)
        {
            if (!IsCurrentBrowser(browser)) return;
            AppendWebDiagnostics($"view refresh failed: {ex.GetType().Name}");
            AddWebActivity("warning", "刷新未完成", "请核对当前机器人的配置，稍后刷新。");
        }
    }

    private void RetireView()
    {
        _webReady = false;
        _bridgeStatusRefreshTimer?.Stop();
        _webView.Dispose();
        if (_desktopOwner != null) Dispose();
    }

    private void StopViewResources()
    {
        if (_panelCommandLifetime.IsCancellationRequested) return;
        _webReady = false;
        _panelCommandLifetime.Cancel();
        _bridgeStatusRefreshTimer?.Dispose();
        _manifestReloadTimer?.Dispose();
        foreach (var watcher in _manifestWatchers) watcher.Dispose();
        _manifestWatchers.Clear();
    }
}
