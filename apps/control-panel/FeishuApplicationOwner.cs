using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

// A local setup suggestion, never an authority to grant a role. Keep it out of
// WebView state, credential storage and error text.
internal sealed class FeishuOwnerCandidate(string appId, string secret, string openId, string name)
{
    private readonly byte[] _binding = Binding(appId, secret);
    internal string OpenId { get; } = openId;
    internal string Name { get; } = name;
    private static byte[] Binding(string app, string key) =>
        SHA256.HashData(Encoding.UTF8.GetBytes(app + "\0" + key));
    internal bool Matches(string app, string key, string owner) =>
        owner == OpenId && CryptographicOperations.FixedTimeEquals(_binding, Binding(app, key));
}

internal static class FeishuApplicationOwner
{
    private const string Api = "https://open.feishu.cn/open-apis/";
    private const string Scope = "请在飞书开放平台开通「管理应用自身资源」(application:application:self_manage)，或改为手动填写。";
    private const int MaxBytes = 256 * 1024;
    private sealed class LookupError(string message) : Exception(message);

    internal static void Validate(string appId, string secret)
    {
        if (!Regex.IsMatch(appId, @"\Acli_[A-Za-z0-9_-]{4,100}\z"))
            throw new InvalidOperationException("请填写有效的飞书 App ID。");
        if (secret.Length == 0) throw new InvalidOperationException("请填写 App Secret。");
        if (!Regex.IsMatch(secret, @"\A[A-Za-z0-9_+./=-]{8,256}\z"))
            throw new InvalidOperationException("App Secret 格式无效，请重新输入。");
    }

    internal static bool IsOpenId(string value) => Regex.IsMatch(value, @"\Aou_[A-Za-z0-9_-]{4,100}\z");

    // Only application credentials from this native dialog, only this application's own metadata.
    internal static async Task<FeishuOwnerCandidate> LookupAsync(string appId, string secret,
        CancellationToken cancellationToken, HttpMessageHandler? handler = null)
    {
        Validate(appId, secret);
        cancellationToken.ThrowIfCancellationRequested();
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(12));
        using var client = new HttpClient(handler ?? new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false },
            disposeHandler: handler == null) { Timeout = Timeout.InfiniteTimeSpan };
        try
        {
            using var auth = new HttpRequestMessage(HttpMethod.Post, Api + "auth/v3/tenant_access_token/internal")
            {
                Content = JsonContent.Create(new { app_id = appId, app_secret = secret })
            };
            using var tokenReply = await Send(client, auth, true, deadline.Token).ConfigureAwait(false);
            var token = Field(tokenReply.RootElement, "tenant_access_token").GetString();
            if (token == null || !Regex.IsMatch(token, @"\A[A-Za-z0-9._~+/=-]{1,4096}\z")) throw new JsonException();
            using var query = new HttpRequestMessage(HttpMethod.Get,
                Api + "application/v6/applications/me?lang=zh_cn&user_id_type=open_id");
            query.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
            using var info = await Send(client, query, false, deadline.Token).ConfigureAwait(false);
            var app = Field(Field(info.RootElement, "data"), "app");
            if (Field(app, "app_id").GetString() != appId || Field(app, "scene_type").GetInt32() != 0)
                throw new LookupError("未能核实此飞书自建应用，请核对 App ID 和 App Secret。");
            var owner = Field(app, "owner");
            // Only a current enterprise member can be suggested. creator_id may be a former owner.
            if (owner.ValueKind != JsonValueKind.Object || Field(owner, "type").GetInt32() != 2 ||
                Field(owner, "owner_id").GetString() is not { } id || !IsOpenId(id))
                throw new LookupError("未找到可用的企业成员所有者，请手动填写此应用下的 Open ID。");
            var label = Field(owner, "name");
            var name = label.ValueKind == JsonValueKind.String ? FeishuPermissionDirectory.Clean(label.GetString()) : "";
            deadline.Token.ThrowIfCancellationRequested();
            return new(appId, secret, id, name);
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { throw; }
        catch (OperationCanceledException) { throw new InvalidOperationException("飞书查询超时，请重试或手动填写。"); }
        catch (LookupError e) { throw new InvalidOperationException(e.Message); }
        catch (HttpRequestException) { throw new InvalidOperationException("无法连接飞书，请检查网络后重试。"); }
        catch { throw new InvalidOperationException("飞书返回的应用信息无法核实，请重试或手动填写。"); }
    }

    private static JsonElement Field(JsonElement obj, string key)
    {
        JsonElement found = default;
        foreach (var field in obj.EnumerateObject())
        {
            if (!field.NameEquals(key)) continue;
            if (found.ValueKind != JsonValueKind.Undefined) throw new JsonException();
            found = field.Value;
        }
        return found;
    }

    private static async Task<JsonDocument> Send(HttpClient client, HttpRequestMessage request, bool auth, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (response.StatusCode == HttpStatusCode.TooManyRequests)
            throw new LookupError("飞书查询过于频繁，请稍后重试。");
        if (!auth && response.StatusCode == HttpStatusCode.Forbidden) throw new LookupError(Scope);
        if ((int)response.StatusCode >= 500) throw new LookupError("飞书服务暂时不可用，请稍后重试。");
        if (!response.IsSuccessStatusCode && response.StatusCode != HttpStatusCode.BadRequest)
            throw new LookupError("飞书未接受请求，请检查自建应用的凭据和状态。");
        if (response.Content.Headers.ContentLength > MaxBytes) throw new JsonException();
        await response.Content.LoadIntoBufferAsync(MaxBytes, ct).ConfigureAwait(false);
        var bytes = await response.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false);
        if (bytes.Length > MaxBytes) throw new JsonException();
        _ = new UTF8Encoding(false, true).GetCharCount(bytes);
        var doc = JsonDocument.Parse(bytes, new JsonDocumentOptions { MaxDepth = 24 });
        try
        {
            var code = Field(doc.RootElement, "code").GetInt32();
            if (!auth && code is 99991672 or 210508) throw new LookupError(Scope);
            if (code != 0 || !response.IsSuccessStatusCode)
                throw new LookupError(auth ? "飞书未能验证应用，请检查 App ID 和 App Secret 是否配套。"
                    : "无法获取应用所有者，请核对应用状态或手动填写。");
            return doc;
        }
        catch { doc.Dispose(); throw; }
    }
}
