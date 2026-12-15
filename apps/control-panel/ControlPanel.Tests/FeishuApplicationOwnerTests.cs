using System.Net;
using System.Text;
using System.Text.Json;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class FeishuApplicationOwnerTests
{
    private const string AppId = "cli_abc123456789abcd";
    private const string Secret = "fixture-secret-not-for-display";
    private const string Token = "fixture-tenant-token";
    private const string Owner = "ou_0123456789abcdef0123456789abcdef";
    private const string Creator = "ou_abcdef0123456789abcdef0123456789";
    private const string PrivateText = "private-server-diagnostic";
    private static readonly string Grant = JsonSerializer.Serialize(new { code = 0, tenant_access_token = Token });
    private static readonly string Application = JsonSerializer.Serialize(new
    {
        code = 0,
        data = new { app = new {
            app_id = AppId, scene_type = 0, creator_id = Creator,
            owner = new { type = 2, owner_id = Owner, name = "小虾" },
            secret = Secret, encryption = new { verification_token = PrivateText }
        } }
    });

    private sealed record Request(HttpMethod Method, string? Url, string? Authorization, string? ContentType, string? Body);

    private sealed class FakeFeishu(Func<int, HttpResponseMessage> respond) : HttpMessageHandler
    {
        internal List<Request> Requests { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var body = request.Content == null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
            Requests.Add(new(request.Method, request.RequestUri?.AbsoluteUri, request.Headers.Authorization?.ToString(),
                request.Content?.Headers.ContentType?.MediaType, body));
            return respond(Requests.Count);
        }
    }

    private static HttpResponseMessage Json(string body, HttpStatusCode status = HttpStatusCode.OK) =>
        new(status) { Content = new StringContent(body, Encoding.UTF8, "application/json") };

    private static async Task RejectAsync(FakeFeishu handler, int expectedRequests, string app = AppId, string secret = Secret)
    {
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            FeishuApplicationOwner.LookupAsync(app, secret, CancellationToken.None, handler));
        Assert.Equal(expectedRequests, handler.Requests.Count);
        Assert.False(string.IsNullOrWhiteSpace(error.Message));
        foreach (var sensitive in new[] { Secret, Token, Owner, Creator, PrivateText })
            Assert.DoesNotContain(sensitive, error.ToString());
    }

    [Fact]
    public async Task ReadsCurrentApplicationOwnerWithOnlyTheSubmittedCredentials()
    {
        using var handler = new FakeFeishu(n => Json(n == 1 ? Grant : Application));
        var candidate = await FeishuApplicationOwner.LookupAsync(AppId, Secret, CancellationToken.None, handler);
        Assert.Equal(Owner, candidate.OpenId);
        Assert.Equal("小虾", candidate.Name);
        Assert.True(candidate.Matches(AppId, Secret, Owner));
        Assert.False(candidate.Matches("cli_another", Secret, Owner));
        Assert.False(candidate.Matches(AppId, Secret + "x", Owner));
        Assert.False(candidate.Matches(AppId, Secret, Creator));
        Assert.Collection(handler.Requests, auth =>
        {
            Assert.Equal(HttpMethod.Post, auth.Method);
            Assert.Equal("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", auth.Url);
            Assert.Null(auth.Authorization);
            Assert.Equal("application/json", auth.ContentType);
            using var doc = JsonDocument.Parse(auth.Body!);
            Assert.Equal(2, doc.RootElement.EnumerateObject().Count());
            Assert.Equal(AppId, doc.RootElement.GetProperty("app_id").GetString());
            Assert.Equal(Secret, doc.RootElement.GetProperty("app_secret").GetString());
        }, lookup =>
        {
            Assert.Equal(HttpMethod.Get, lookup.Method);
            Assert.Equal("https://open.feishu.cn/open-apis/application/v6/applications/me?lang=zh_cn&user_id_type=open_id", lookup.Url);
            Assert.Equal("Bearer " + Token, lookup.Authorization);
            Assert.Null(lookup.Body);
        });
    }

    [Theory]
    [InlineData(null)]
    [InlineData("姓名\r\n伪造的下一行")]
    [InlineData("张\u0000三")]
    public async Task AnAbsentOrUnsafeDisplayNameCannotReplaceTheId(string? name)
    {
        var field = ",\"name\":" + JsonSerializer.Serialize("小虾");
        var info = Application.Replace(field, name == null ? "" : ",\"name\":" + JsonSerializer.Serialize(name));
        using var handler = new FakeFeishu(n => Json(n == 1 ? Grant : info));
        var result = await FeishuApplicationOwner.LookupAsync(AppId, Secret, CancellationToken.None, handler);
        Assert.Equal(Owner, result.OpenId);
        Assert.Equal("", result.Name);
    }

    [Theory]
    [InlineData("", Secret)]
    [InlineData("cli_known/other", Secret)]
    [InlineData(AppId, "")]
    [InlineData(AppId, "short")]
    [InlineData(AppId, "bad\nsecret")]
    public async Task InvalidCredentialsNeverReachTheNetwork(string appId, string secret)
    {
        using var handler = new FakeFeishu(_ => Json(Grant));
        await RejectAsync(handler, 0, appId, secret);
    }

    [Theory]
    [InlineData("{\"code\":99991663,\"msg\":\"private-server-diagnostic\",\"tenant_access_token\":\"fixture-tenant-token\"}")]
    [InlineData("{\"tenant_access_token\":\"fixture-tenant-token\"}")]
    [InlineData("{\"code\":0,\"tenant_access_token\":\"\"}")]
    [InlineData("{\"code\":0,\"tenant_access_token\":\"bad\\r\\nheader\"}")]
    [InlineData("{\"code\":0,\"tenant_access_token\":\"old\",\"tenant_access_token\":\"fixture-tenant-token\"}")]
    public async Task BadGrantStopsBeforeAppLookup(string grant)
    {
        using var handler = new FakeFeishu(n => Json(n == 1 ? grant : Application));
        await RejectAsync(handler, 1);
    }

    [Theory]
    [InlineData(AppId, "cli_other1234567890")]
    [InlineData(AppId, "cli_ABC123456789ABCD")]
    [InlineData("\"scene_type\":0", "\"scene_type\":1")]
    [InlineData("\"scene_type\":0,", "")]
    [InlineData("\"type\":2", "\"type\":1")]
    [InlineData("\"type\":2,", "")]
    [InlineData(Owner, "on_0123456789abcdef0123456789abcdef")]
    [InlineData(Owner, "ou_bad,ou_also_bad")]
    [InlineData("\"owner_id\"", "\"unrelated_id\"")]
    [InlineData("\"owner\"", "\"collaborator\"")]
    [InlineData("\"code\":0", "\"code\":99991672,\"msg\":\"private-server-diagnostic\"")]
    [InlineData("\"code\":0", "\"code\":1,\"code\":0")]
    [InlineData("\"app_id\":", "\"app_id\":\"cli_other\",\"app_id\":")]
    [InlineData("\"owner_id\":", "\"owner_id\":\"ou_other\",\"owner_id\":")]
    public async Task AmbiguousOrIneligibleOwnerNeverFallsBackToCreator(string before, string after)
    {
        Assert.Contains(before, Application);
        using var handler = new FakeFeishu(n => Json(n == 1 ? Grant : Application.Replace(before, after)));
        await RejectAsync(handler, 2);
    }

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public async Task EnforcesTheByteLimitOnEachResponseEvenWhenLengthIsUnderstated(int phase)
    {
        using var handler = new FakeFeishu(n =>
        {
            if (n != phase) return Json(Grant);
            var response = Json(new string(' ', 256 * 1024) + (n == 1 ? Grant : Application));
            response.Content.Headers.ContentLength = 1;
            return response;
        });
        await RejectAsync(handler, phase);
    }

    [Fact]
    public async Task PermissionFailureOffersAConcreteNextStepWithoutEchoingTheServer()
    {
        using var handler = new FakeFeishu(n => n == 1 ? Json(Grant) :
            Json(JsonSerializer.Serialize(new { code = 99991672, msg = PrivateText }), HttpStatusCode.BadRequest));
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            FeishuApplicationOwner.LookupAsync(AppId, Secret, CancellationToken.None, handler));
        Assert.Contains("application:application:self_manage", error.Message);
        Assert.DoesNotContain(PrivateText, error.ToString());
        Assert.Equal(2, handler.Requests.Count);
    }

    [Fact]
    public async Task EvenIgnoredMetadataMustBeValidUtf8()
    {
        var invalid = Encoding.UTF8.GetBytes(Application);
        invalid[Application.IndexOf(PrivateText, StringComparison.Ordinal)] = 0xff;
        using var handler = new FakeFeishu(n => n == 1 ? Json(Grant) :
            new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(invalid) });
        await RejectAsync(handler, 2);
    }

    [Fact]
    public async Task NoRedirectOrDiagnosticBodyCanSupplyAnOwner()
    {
        using var redirect = new FakeFeishu(n =>
        {
            if (n == 1) return Json(Grant);
            var response = Json(Application, HttpStatusCode.Redirect);
            response.Headers.Location = new Uri("https://example.invalid/" + PrivateText);
            return response;
        });
        await RejectAsync(redirect, 2);
        using var denied = new FakeFeishu(_ => Json(Grant, HttpStatusCode.Unauthorized));
        await RejectAsync(denied, 1);
        using var broken = new FakeFeishu(_ => throw new HttpRequestException(PrivateText + Secret));
        await RejectAsync(broken, 1);
    }

    [Fact]
    public async Task ParentCancellationIsNotReportedAsAnInvalidCredential()
    {
        using var cancellation = new CancellationTokenSource();
        using var handler = new FakeFeishu(_ =>
        {
            cancellation.Cancel();
            throw new OperationCanceledException(cancellation.Token);
        });
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            FeishuApplicationOwner.LookupAsync(AppId, Secret, cancellation.Token, handler));
        Assert.Single(handler.Requests);
    }
}
