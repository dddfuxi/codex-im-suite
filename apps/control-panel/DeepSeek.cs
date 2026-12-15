using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace ClaudeToImControlPanel;

// The native dialog is the only writer. No credential (even encrypted) crosses the WebView.
internal static class DeepSeek
{
    internal const string ModelKey = "CTI_DEEPSEEK_MODEL";
    internal const string ProtectedKey = "CTI_DEEPSEEK_API_KEY_DPAPI";
    internal const string Flash = "deepseek-flash";
    internal const string Pro = "deepseek-v4-pro";
    internal static string? Label(BotFleet.Profile bot) => bot.Get(ModelKey) switch
    {
        Flash => "DeepSeek Flash",
        Pro => "DeepSeek V4 Pro",
        _ => null
    };

    internal static string? Blocker(BotFleet.Profile bot)
    {
        var route = bot.Get("CTI_LOCAL_LLM_ROUTER_MODE").Trim().ToLowerInvariant();
        if (route == "local_only" || (route.Length == 0 && bot.Get("CTI_LOCAL_LLM_FALLBACK_TO_CODEX") == "false"))
            return "仅本地模式禁止访问 DeepSeek 官方 API";
        if (Label(bot) == null) return "请在「配置接入」选择 DeepSeek 模型";
        if (bot.Get(ProtectedKey).Length is < 64 or > 4096) return "请在「配置接入」填写 DeepSeek API Key";
        return null;
    }

    // Keep the byte framing in sync with the Runtime's current-user unprotect call.
    private static byte[] Entropy(BotFleet.Profile bot) =>
        Encoding.UTF8.GetBytes($"codex-im-suite/deepseek/v1\n{bot.Id}\n{bot.Get("CTI_FEISHU_APP_ID")}");

    internal static void Configure(BotFleet.Profile bot, BotFleet.Account input)
    {
        var model = input.DeepSeekModel.Length == 0 ? bot.Get(ModelKey) : input.DeepSeekModel;
        if (model is not (Flash or Pro)) throw new InvalidOperationException("请选择 DeepSeek Flash 或 V4 Pro。");
        bot.Set(ModelKey, model);
        if (input.ClearDeepSeekKey)
        {
            if (input.DeepSeekKey.Length != 0) throw new InvalidOperationException("不能同时清除和填写密钥。");
            bot.Set(ProtectedKey, "");
            return;
        }
        if (input.DeepSeekKey.Length == 0) return;
        if (!Regex.IsMatch(input.DeepSeekKey, @"\Ask-[A-Za-z0-9_-]{12,240}\z"))
            throw new InvalidOperationException("请填写以 sk- 开头的 DeepSeek 官方 API Key，不能包含空格或换行。");
        bot.Set(ProtectedKey, Protect(input.DeepSeekKey, Entropy(bot)));
    }

    internal static string Protect(string key, byte[] entropy)
    {
        var bytes = Encoding.UTF8.GetBytes(key);
        try
        {
            return Convert.ToBase64String(ProtectedData.Protect(bytes, entropy, DataProtectionScope.CurrentUser));
        }
        catch (CryptographicException) { throw new InvalidOperationException("Windows 无法加密密钥，未保存。"); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    internal static void AssertReady(BotFleet.Profile bot)
    {
        if (Blocker(bot) is string reason) throw new InvalidOperationException(reason);
        try
        {
            var key = ProtectedData.Unprotect(Convert.FromBase64String(bot.Get(ProtectedKey)),
                Entropy(bot), DataProtectionScope.CurrentUser);
            try
            {
                if (key.Length is < 15 or > 243 || !key.AsSpan().StartsWith("sk-"u8)
                    || key.Skip(3).Any(b => !char.IsAsciiLetterOrDigit((char)b) && b != '-' && b != '_'))
                    throw new CryptographicException();
            }
            finally { CryptographicOperations.ZeroMemory(key); }
        }
        catch (Exception ex) when (ex is FormatException or CryptographicException)
        {
            throw new InvalidOperationException("此机器人无法解密 DeepSeek 密钥，请在「配置接入」重新填写。");
        }
    }
}
