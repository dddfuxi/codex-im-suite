using System.Text;
using System.Text.Json;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class GatewayProcessIntegrationTests
{
    [Theory]
    [InlineData("memory")]
    [InlineData("skill")]
    [InlineData("sticker")]
    public async Task DefaultGatewayRunsARealUtf8CliWithLiteralPayloadAndBoundedOutput(string kind)
    {
        var root = Path.Combine(Path.GetTempPath(), "gateway-process-" + Guid.NewGuid().ToString("N"));
        var dist = Path.Combine(root, "packages", "bridge-runtime", "dist");
        Directory.CreateDirectory(dist);
        var name = kind switch { "memory" => "memory-item-cli.mjs", "skill" => "skill-lifecycle-cli.mjs", _ => "sticker-semantic-cli.mjs" };
        var scriptPath = Path.Combine(dist, name);
        try
        {
            // Exercise each gateway's production executor rather than an injected mock.
            File.WriteAllText(scriptPath,
                "process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(JSON.stringify({text:'中文 😀',args:process.argv.slice(2),home:process.env.CTI_HOME})))",
                new UTF8Encoding(false));
            async Task<JsonDocument> Run() => kind switch
            {
                "memory" => await new MemoryItemGateway(root, root, root, root).RunAsync("status", new { }),
                "skill" => await new SkillLifecycleGateway(root, root, root, root).RunAsync("snapshot", new { text = "字面量 $(value); &" }),
                _ => await new StickerSemanticGateway(root, root, root, root).RunAsync("list", new { }),
            };
            using (var result = await Run())
            {
                Assert.Equal("中文 😀", result.RootElement.GetProperty("text").GetString());
                Assert.Equal(root, result.RootElement.GetProperty("home").GetString());
                if (kind == "skill")
                {
                    var args = result.RootElement.GetProperty("args").EnumerateArray().Select(item => item.GetString()).ToArray();
                    using var payload = JsonDocument.Parse(Convert.FromBase64String(args[2]!));
                    Assert.Equal("字面量 $(value); &", payload.RootElement.GetProperty("text").GetString());
                }
            }

            File.WriteAllText(scriptPath, "process.stdout.write('x'.repeat(2*1024*1024));setInterval(()=>{},1000)", new UTF8Encoding(false));
            var failure = await Assert.ThrowsAsync<InvalidOperationException>(async () => { using var result = await Run(); });
            Assert.Equal("runtime_cli_output_limit", failure.Message);
        }
        finally { Directory.Delete(root, true); }
    }
}
