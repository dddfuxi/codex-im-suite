using System.Drawing;
using System.Net;
using System.Net.Http.Json;
using System.Windows.Forms;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class FeishuOwnerPickerTests : IDisposable
{
    private const string App = "cli_new_app";
    private const string Key = "fixture-one";
    private const string Owner = "ou_account";
    private readonly string _dir = Directory.CreateTempSubdirectory("cti-owner-").FullName;
    private BotFleet Fleet => new(Path.Combine(_dir, "state"), Path.Combine(_dir, "workspace"));
    private static string Policy(BotFleet.Profile bot) => Path.Combine(bot.Home, "data", "permissions.json");
    private sealed class Service(Action? beforeReply = null) : HttpMessageHandler
    {
        internal int Calls;
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
        {
            Calls++;
            var auth = request.Method == HttpMethod.Post;
            if (!auth) beforeReply?.Invoke();
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) {
                Content = auth ? JsonContent.Create(new { code = 0, tenant_access_token = "tenant-fixture" })
                    : JsonContent.Create(new { code = 0, data = new { app = new { app_id = App, scene_type = 0,
                        owner = new { type = 2, name = "王小明", owner_id = Owner } } } })
            });
        }
    }

    [Fact]
    public async Task LookupDoesNotGrantAccessAndChangedInputsCannotBeConfirmed()
    {
        var fleet = Fleet;
        var bot = fleet.Read(fleet.Create("虾", "deepseek-harness"));
        using var service = new Service();
        var candidate = await fleet.SuggestOwnerAsync(bot.Id, bot.Revision, App, Key, default, service);
        var account = new BotFleet.Account(App, Key, Owner, "");
        Assert.Equal(bot.Revision, fleet.Read(bot.Id).Revision);
        Assert.Throws<InvalidOperationException>(() => fleet.Configure(bot.Id, bot.Revision, account with { Secret = Key + "x" }, candidate));
        Assert.Throws<InvalidOperationException>(() => fleet.Configure(bot.Id, bot.Revision, account with { Owner = "ou_other" }, candidate));
        Assert.False(File.Exists(Policy(bot)));
        fleet.Configure(bot.Id, bot.Revision, account, candidate);
        var saved = fleet.Read(bot.Id);
        var subject = Assert.Single(new PermissionSnapshotFile(Policy(bot)).Read().Subjects);
        Assert.Equal("王小明", subject.DisplayName);
        Assert.Equal("owner", subject.Role);
        Assert.Equal(Owner, subject.UserId);
        Assert.Equal(Owner, saved.Get("CTI_FEISHU_ALLOWED_USERS"));
        Assert.Equal(Owner, saved.Get("CTI_FEISHU_OWNER_USERS"));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            fleet.SuggestOwnerAsync(bot.Id, saved.Revision, App, "", default, service));
        var other = fleet.Read(fleet.Create("二号", "codex"));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            fleet.SuggestOwnerAsync(other.Id, other.Revision, App, Key, default, service));
        Assert.Equal(2, service.Calls);
    }

    [Fact]
    public async Task NoImplicitUseOfOrphanedSecretAndStaleResultIsDiscarded()
    {
        var fleet = Fleet;
        var bot = fleet.Read(fleet.Create("虾", "codex"));
        bot.Set("CTI_FEISHU_APP_SECRET", Key);
        new BotFleet(bot.Home).SaveCurrent(bot);
        bot = fleet.Read(bot.Id);
        using var service = new Service(() => fleet.Edit(bot.Id, bot.Revision, "更名", "codex"));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            fleet.SuggestOwnerAsync(bot.Id, bot.Revision, App, "", default, service));
        Assert.Equal(0, service.Calls);
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            fleet.SuggestOwnerAsync(bot.Id, bot.Revision, App, Key, default, service));
        Assert.Equal(2, service.Calls);
        Assert.False(File.Exists(Policy(bot)));
    }

    [Fact]
    public async Task EmbeddedSetupRequiresReviewAndDropsTheSuggestionOnAnEdit()
    {
        var fleet = Fleet;
        var bot = fleet.Read(fleet.Create("虾", "deepseek-harness"));
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() =>
        {
            try
            {
                using var font = new Font("Microsoft YaHei UI", 9F);
                using var service = new Service();
                using var form = MainForm.BuildAccountDialog(fleet, bot, font, service);
                using var host = new Form { Width = 920, Height = 720, Opacity = 0, ShowInTaskbar = false };
                using var editor = new MainForm.LocalEditor(form);
                host.Controls.Add(editor);
                var fields = form.Controls.OfType<TextBox>().ToDictionary(b => b.AccessibleName!);
                var ok = Assert.IsType<Button>(form.AcceptButton);
                var owner = fields["管理员 Open ID"];
                async Task Identify()
                {
                    Assert.Equal("自动识别", ok.Text);
                    ok.PerformClick();
                    for (var i = 0; !ok.Enabled && i < 100; i++) await Task.Delay(20);
                    Assert.Equal("确认并保存", ok.Text);
                    Assert.Equal(Owner, owner.Text);
                    Assert.Contains(form.Controls.OfType<Label>(), l => l.Text.Contains("王小明"));
                    Assert.False(File.Exists(Policy(bot)));
                }
                Exception? failure = null;
                host.Shown += async (_, _) =>
                {
                    try
                    {
                        Assert.False(form.TopLevel);
                        Assert.Same(host, form.TopLevelControl);
                        Assert.True(fields["App Secret"].UseSystemPasswordChar);
                        fields["App ID"].Text = App;
                        fields["App Secret"].Text = Key;
                        Assert.True(owner.ReadOnly);
                        Assert.Equal(0, service.Calls);
                        await Identify();
                        fields["App Secret"].Text = Key + "x";
                        Assert.DoesNotContain(Owner, owner.Text);
                        Assert.DoesNotContain(form.Controls.OfType<Label>(), l => l.Text.Contains("王小明"));
                        await Identify();
                        ok.PerformClick();
                    }
                    catch (Exception ex) { failure = ex; }
                    finally { host.Close(); }
                };
                Application.Run(host);
                var result = editor.Completion.GetAwaiter().GetResult();
                if (failure != null) throw failure;
                Assert.Equal(DialogResult.OK, result);
                Assert.Equal(Owner, fleet.Read(bot.Id).Get("CTI_FEISHU_OWNER_USERS"));
                done.SetResult();
            }
            catch (Exception ex) { done.TrySetException(ex); }
        }) { IsBackground = true };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        await done.Task.WaitAsync(TimeSpan.FromSeconds(15));
    }

    public void Dispose() => Directory.Delete(_dir, true);
}
