using System.Text.Json;
using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class WorkspaceReviewGatewayTests
{
    [Fact]
    public async Task InspectUsesTheFixedCliAndRejectsPrivateOrMismatchedResults()
    {
        var root = Directory.CreateTempSubdirectory();
        try
        {
            var dist = root.CreateSubdirectory("dist");
            var cli = Path.Combine(dist.FullName, "workspace-review-panel-cli.mjs");
            File.WriteAllText(cli, "");
            var id = new string('a', 32);
            var digest = new string('b', 64);
            var payload = JsonSerializer.SerializeToElement(new { sessionId = "s1", turnId = "om_1", requestId = id, offset = 0 });
            var data = JsonSerializer.Serialize(new {
                protocol = "cti-workspace-review-panel/v1", requestIds = new[] { id },
                review = new {
                    requestId = id, reviewSha256 = digest, offset = 0, total = 1,
                    changes = new[] { new { index = 1, mountIndex = 0, relativePath = "目录/变更.txt", before = "file", after = "file" } },
                }
            });
            var calls = 0;
            var gateway = new WorkspaceReviewGateway(new(dist.FullName, "开发版"), root.FullName, input => {
                calls++;
                Assert.Equal(new[] { cli, "inspect", "--json" }, input.Arguments);
                Assert.Equal(dist.FullName, input.WorkingDirectory);
                Assert.Equal(root.FullName, input.Environment["CTI_HOME"]);
                Assert.Null(input.Environment["NODE_OPTIONS"]);
                return Task.FromResult(new RuntimeCliExecutionResult(0, data, ""));
            });
            Assert.Equal("目录/变更.txt", (await gateway.InspectAsync(payload)).Review!.Changes[0].RelativePath);
            data = data.Replace("\"index\":1", "\"index\":1,\"candidatePath\":\"hidden\"");
            await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.InspectAsync(payload));
            var invalid = JsonSerializer.SerializeToElement(new { sessionId = "s1", turnId = "om_1", requestId = id, offset = 0, file = "extra" });
            await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.InspectAsync(invalid));
            Assert.Equal(2, calls);
            File.Delete(cli);
            var missing = await Assert.ThrowsAsync<InvalidOperationException>(() => gateway.InspectAsync(payload));
            Assert.Contains("开发版", missing.Message);
            Assert.Equal(2, calls);
        }
        finally { root.Delete(recursive: true); }
    }
}
