using System.Text.Json;
using System.Text;
using System.Net;
using System.Net.Sockets;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class ModelApiGatewayTests
{
    [Fact]
    public async Task InstalledPanelUsesItsOwnProbeAndNeverBorrowsDevelopmentCli()
    {
        var root = Path.Combine(Path.GetTempPath(), $"model-api-origin-{Guid.NewGuid():N}");
        var profile = Path.Combine(root, "profile");
        var skill = Path.Combine(profile, ".codex", "skills", "claude-to-im");
        var installed = Path.Combine(skill, "dist", "control-panel");
        var development = Path.Combine(root, "development");
        var home = Path.Combine(root, "runtime-home");
        try
        {
            Directory.CreateDirectory(installed);
            Directory.CreateDirectory(home);
            Directory.CreateDirectory(Path.Combine(development, "scripts"));
            File.WriteAllText(Path.Combine(development, "suite.manifest.json"), "{}");
            File.WriteAllText(Path.Combine(development, "scripts", "publish-backup.ps1"), "# fixture");
            var developerCli = WriteProbeCli(Path.Combine(development, "packages", "bridge-runtime", "dist"), true);
            var installedCli = WriteProbeCli(Path.Combine(skill, "dist"), false);
            var request = new ModelApiProbeRequest("custom", "http://127.0.0.1/v1", "fixture", "keep", "", 3000);
            var gateway = new ModelApiGateway(SuiteTargetResolver.ResolvePanelRuntime(installed, profile, development), home);

            Assert.False((await gateway.ProbeAsync("inference", request)).Ok);
            Assert.Equal("回复时识别安装版。", await gateway.DraftReplyStyleAsync("测试样式"));
            File.Delete(installedCli);
            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.ProbeAsync("inference", request));
            Assert.Contains("已安装版", error.Message);
            var styleError = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.DraftReplyStyleAsync("测试样式"));
            Assert.Contains("已安装版", styleError.Message);
            Assert.True(File.Exists(developerCli));
        }
        finally { Directory.Delete(root, true); }
    }

    private static string WriteProbeCli(string directory, bool development)
    {
        Directory.CreateDirectory(directory);
        var cli = Path.Combine(directory, "model-api-control-cli.mjs");
        var inference = JsonSerializer.Serialize(new {
            protocol = "cti-model-api-probe/v2", action = "inference", ok = development, state = development ? "ready" : "failed",
            recommendedMode = "text_only", message = "fixture", kind = "custom", baseUrl = "http://127.0.0.1/v1",
            model = "fixture", toolCallCount = 0, toolNames = Array.Empty<string>(), persisted = false,
        });
        var style = JsonSerializer.Serialize(new { protocol = "cti-model-api-reply-style/v1", status = "ready",
            draft = development ? "回复时识别开发版。" : "回复时识别安装版。" });
        File.WriteAllText(cli, $"process.stdout.write(process.argv[2] === 'reply-style' ? {JsonSerializer.Serialize(style)} : {JsonSerializer.Serialize(inference)});");
        return cli;
    }

    [Theory]
    [InlineData("health", "GET /gateway/v1/models HTTP/1.1", "{\"data\":[{\"id\":\"中文模型\"}]}")]
    [InlineData("health-keep", "GET /gateway/v1/models HTTP/1.1", "{\"data\":[{\"id\":\"中文模型\"}]}")]
    [InlineData("inference", "POST /gateway/v1/chat/completions HTTP/1.1", "{\"choices\":[{\"finish_reason\":\"stop\",\"message\":{\"content\":\"通过\"}}]}")]
    [InlineData("tools", "POST /gateway/v1/chat/completions HTTP/1.1", "{\"choices\":[{\"finish_reason\":\"tool_calls\",\"message\":{\"tool_calls\":[{\"type\":\"function\",\"function\":{\"name\":\"cti_probe_echo\",\"arguments\":\"{\\\"marker\\\":\\\"cti-tool-probe\\\"}\"}}]}}]}")]
    [InlineData("tools-invalid", "POST /gateway/v1/chat/completions HTTP/1.1", "{\"choices\":[{\"finish_reason\":\"length\",\"message\":{\"tool_calls\":[{\"type\":\"function\",\"function\":{\"name\":\"cti_probe_echo\",\"arguments\":\"{\\\"marker\\\":\\\"cti-tool-probe\\\"}\"}}]}}]}")]
    [InlineData("reply-style", "POST /gateway/v1/chat/completions?region=test HTTP/1.1", "{\"choices\":[{\"finish_reason\":\"stop\",\"message\":{\"content\":\"回复时先讲结果。\"}}]}")]
    [InlineData("reply-style-invalid", "POST /gateway/v1/chat/completions?region=test HTTP/1.1", "{\"choices\":[{\"message\":{\"content\":\"remote secret-looking text\"}}]}")]
    public async Task ProductionGatewayUsesBuiltRuntimeAndActualHttpEndpoint(string action, string requestLine, string responseBody)
    {
        var repository = new DirectoryInfo(AppContext.BaseDirectory);
        while (repository is not null && !File.Exists(Path.Combine(repository.FullName, "suite.manifest.json"))) repository = repository.Parent;
        Assert.NotNull(repository);
        Assert.True(File.Exists(Path.Combine(repository.FullName, "packages", "bridge-runtime", "dist", "model-api-control-cli.mjs")), "Build Runtime before running this integration test.");
        var ctiHome = Path.Combine(Path.GetTempPath(), $"model-api-real-{Guid.NewGuid():N}");
        Directory.CreateDirectory(ctiHome);
        using var listener = new TcpListener(IPAddress.Loopback, 0); listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        var server = Task.Run(async () => {
            using var client = await listener.AcceptTcpClientAsync().WaitAsync(TimeSpan.FromSeconds(10));
            using var stream = client.GetStream();
            using var reader = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
            Assert.Equal(requestLine, await reader.ReadLineAsync());
            var headers = new List<string>();
            while (await reader.ReadLineAsync() is string line && line.Length > 0) headers.Add(line);
            Assert.Contains(headers, line => line.Equals("authorization: Bearer fixture-private-key", StringComparison.OrdinalIgnoreCase));
            var body = Encoding.UTF8.GetBytes(responseBody);
            await stream.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n"));
            await stream.WriteAsync(body); await stream.FlushAsync();
        });
        try
        {
            var gateway = new ModelApiGateway(SuiteTargetResolver.ResolvePanelRuntime(AppContext.BaseDirectory, "", repository.FullName), ctiHome);
            if (action.StartsWith("reply-style", StringComparison.Ordinal))
            {
                var configPath = Path.Combine(ctiHome, "config.env");
                var config = $"CTI_LOCAL_AI_KIND=custom\nCTI_LOCAL_AI_BASE_URL=http://127.0.0.1:{port}/gateway/v1?region=test\nCTI_LOCAL_AI_MODEL=中文模型\nCTI_LOCAL_AI_API_KEY=fixture-private-key\nCTI_REPLY_STYLE_HINT=原有风格\n";
                File.WriteAllText(configPath, config, new UTF8Encoding(false));
                if (action == "reply-style")
                    Assert.Equal("回复时先讲结果。", await gateway.DraftReplyStyleAsync("先说结果，再给细节。"));
                else
                {
                    var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.DraftReplyStyleAsync("先说结果。"));
                    Assert.Contains("草稿", error.Message);
                    Assert.DoesNotContain("remote secret-looking text", error.Message);
                }
                Assert.Equal(config, File.ReadAllText(configPath, Encoding.UTF8));
                Assert.Equal(new[] { configPath }, Directory.EnumerateFiles(ctiHome, "*", SearchOption.AllDirectories));
            }
            else
            {
                var keep = action == "health-keep";
                var configPath = Path.Combine(ctiHome, "config.env");
                var endpoint = $"http://127.0.0.1:{port}/gateway/v1";
                var config = $"CTI_LOCAL_AI_KIND=custom\nCTI_LOCAL_AI_BASE_URL={endpoint}\nCTI_LOCAL_AI_API_KEY=fixture-private-key\n";
                if (keep) File.WriteAllText(configPath, config, new UTF8Encoding(false));
                var probe = keep ? "health" : action == "tools-invalid" ? "tools" : action;
                var result = await gateway.ProbeAsync(probe, new("custom", endpoint + "/chat/completions", "中文模型",
                    keep ? "keep" : "set", keep ? "" : "fixture-private-key", 5000));
                Assert.Equal(action != "tools-invalid", result.Ok);
                Assert.Equal(probe, result.Action); Assert.Equal("中文模型", result.Model); Assert.False(result.Persisted);
                if (action == "tools")
                {
                    Assert.Equal("passed", result.State);
                    Assert.Equal(1, result.ToolCallCount);
                    Assert.Equal(new[] { "cti_probe_echo" }, result.ToolNames);
                }
                else if (action == "tools-invalid")
                {
                    Assert.Equal("failed", result.State);
                    Assert.Empty(result.ToolNames);
                }
                if (keep) Assert.Equal(config, File.ReadAllText(configPath, Encoding.UTF8));
                else Assert.Empty(Directory.EnumerateFiles(ctiHome, "*", SearchOption.AllDirectories));
            }
            await server;
        }
        finally { listener.Stop(); Directory.Delete(ctiHome, true); }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ProbeKeepsSecretsOutOfArgumentsAndRequiresEvidenceForSuccess(bool validReceipt)
    {
        var root = Path.Combine(Path.GetTempPath(), $"model-api-gateway-{Guid.NewGuid():N}");
        var cli = Path.Combine(root, "packages", "bridge-runtime", "dist", "model-api-control-cli.mjs");
        Directory.CreateDirectory(Path.GetDirectoryName(cli)!); File.WriteAllText(cli, "// fixture");
        try
        {
            RuntimeCliInvocation? captured = null;
            var gateway = new ModelApiGateway(new(Path.GetDirectoryName(cli)!, "测试版"), root, invocation => {
                captured = invocation;
                return Task.FromResult(new RuntimeCliExecutionResult(0, JsonSerializer.Serialize(new {
                    protocol = "cti-model-api-probe/v2", action = "tools", ok = true, state = "passed",
                    recommendedMode = "agent_verified", message = "工具探测通过", kind = "custom", baseUrl = "http://localhost/gateway/v1",
                    model = "中文模型", toolCallCount = validReceipt ? 1 : 0, toolNames = new[] { "cti_probe_echo" }, persisted = false,
                }), ""));
            });
            var request = new ModelApiProbeRequest("custom", "http://localhost/gateway/v1", "中文模型", "set", "私密值", 5000);
            if (!validReceipt)
            {
                var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.ProbeAsync("tools", request));
                Assert.Equal("model_api_probe_invalid_response", error.Message);
                return;
            }
            var result = await gateway.ProbeAsync("tools", request);
            Assert.True(result.Ok); Assert.NotNull(captured);
            Assert.Equal(new[] { cli, "tools", "--json" }, captured.Arguments);
            Assert.Null(captured.Environment["NODE_OPTIONS"]);
            Assert.Null(captured.Environment["NODE_PATH"]);
            Assert.DoesNotContain("私密值", string.Join(" ", captured.Arguments));
            using var input = JsonDocument.Parse(captured.Environment["CTI_MODEL_API_PROBE_REQUEST"]!);
            Assert.Equal("中文模型", input.RootElement.GetProperty("model").GetString());
            Assert.Equal("私密值", input.RootElement.GetProperty("apiKey").GetString());
        }
        finally { Directory.Delete(root, true); }
    }

    [Fact]
    public async Task ReplyStyleDoesNotInferAnEndpointWhenSavedConfigurationIsMissing()
    {
        var repository = new DirectoryInfo(AppContext.BaseDirectory);
        while (repository is not null && !File.Exists(Path.Combine(repository.FullName, "suite.manifest.json"))) repository = repository.Parent;
        Assert.NotNull(repository);
        Assert.True(File.Exists(Path.Combine(repository.FullName, "packages", "bridge-runtime", "dist", "model-api-control-cli.mjs")), "Build Runtime before running this integration test.");
        var root = Path.Combine(Path.GetTempPath(), $"model-style-missing-{Guid.NewGuid():N}");
        Directory.CreateDirectory(root);
        try
        {
            var gateway = new ModelApiGateway(SuiteTargetResolver.ResolvePanelRuntime(AppContext.BaseDirectory, "", repository.FullName), root);
            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.DraftReplyStyleAsync("先说结果。"));
            Assert.Contains("已保存", error.Message);
            Assert.Empty(Directory.EnumerateFileSystemEntries(root));
        }
        finally { Directory.Delete(root, false); }
    }

    [Theory]
    [InlineData(1, "{\"private\":\"secret\"}")]
    [InlineData(0, "not-json-secret")]
    [InlineData(0, "{\"protocol\":\"cti-model-api-probe/v1\",\"ok\":true}")]
    public async Task InvalidRuntimeResultsProduceFixedDiagnostics(int exitCode, string output)
    {
        var root = Path.Combine(Path.GetTempPath(), $"model-api-invalid-{Guid.NewGuid():N}");
        var cli = Path.Combine(root, "dist", "model-api-control-cli.mjs");
        Directory.CreateDirectory(Path.GetDirectoryName(cli)!); File.WriteAllText(cli, "// fixture");
        try
        {
            var gateway = new ModelApiGateway(new(Path.GetDirectoryName(cli)!, "测试版"), root, _ => Task.FromResult(new RuntimeCliExecutionResult(exitCode, output, "private stderr")));
            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.ProbeAsync("health", new("custom", "http://localhost", "m", "set", "secret", 5000)));
            Assert.StartsWith("model_api_probe_", error.Message);
            Assert.DoesNotContain("secret", error.Message); Assert.DoesNotContain("private", error.Message);
        }
        finally { Directory.Delete(root, true); }
    }

    [Fact]
    public async Task AlreadyCancelledRequestDoesNotLaunchCli()
    {
        var calls = 0;
        var gateway = new ModelApiGateway(null, Path.GetTempPath(), _ => { calls++; throw new Exception(); });
        using var cancellation = new CancellationTokenSource(); cancellation.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => gateway.ProbeAsync("tools", new("custom", "http://localhost", "m", "keep", "", 5000), cancellation.Token));
        Assert.Equal(0, calls);
    }
}
