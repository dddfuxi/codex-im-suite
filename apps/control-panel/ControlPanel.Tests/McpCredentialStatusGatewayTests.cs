using ClaudeToImControlPanel;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class McpCredentialStatusGatewayTests
{
    [Fact]
    public void LegacyMcpLifecycleExpandsOnlyKnownPlaceholdersAndCannotOverrideRuntimeWiring()
    {
        const string input = "https://example.test/${CTI_HOME}?token=%APP_AUTH_TOKEN%&value=${APP_AUTH_TOKEN}=&path=${SUITE_ROOT}";
        var expanded = McpPanelProcessEnvironment.Expand(input, "suite", "state", "profile", "project", "work", "memory");
        Assert.Equal("https://example.test/state?token=%APP_AUTH_TOKEN%&value=${APP_AUTH_TOKEN}=&path=suite", expanded);
        var environment = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase) { ["CTI_HOME"] = "state" };
        Assert.Throws<InvalidOperationException>(() => McpPanelProcessEnvironment.AddOverrides(environment,
            new Dictionary<string, string> { ["cti_home"] = "other" }, value => value));
        Assert.Equal("state", environment["CTI_HOME"]);
    }

    [Fact]
    public async Task ReadsSameVersionMetadataWithFixedArgumentsAndNarrowEnvironment()
    {
        var root = Directory.CreateTempSubdirectory();
        var cli = Path.Combine(root.FullName, "mcp-credential-status-cli.mjs");
        try
        {
            File.WriteAllText(cli, "fixture");
            var ctiHome = Path.Combine(root.FullName, "isolated-state");
            var captured = new List<RuntimeCliInvocation>();
            var gateway = new McpCredentialStatusGateway(new(root.FullName, "fixture"), ctiHome, "fixture-node", invocation =>
            {
                captured.Add(invocation);
                return Task.FromResult(new RuntimeCliExecutionResult(0, """
                    {"protocol":"cti-mcp-credential-status/v1","items":[{"id":"ExampleMcp","credentials":[
                        {"name":"APP_AUTH","status":"available","source":"user_vault"},
                        {"name":"TOKEN_2","status":"missing","source":null},
                        {"name":"TOKEN_3","status":"blocked","source":null}
                    ]}]}
                    """, ""));
            });
            var snapshot = await gateway.ReadAsync();
            Assert.Null(snapshot.Error);
            Assert.False(snapshot.Items.ContainsKey("examplemcp"));
            Assert.Equal("user_vault", snapshot.Items["ExampleMcp"][0].Source);
            Assert.Equal("blocked", snapshot.Items["ExampleMcp"][2].Status);
            var invocation = Assert.Single(captured);
            Assert.Equal(new[] { cli }, invocation.Arguments);
            Assert.Equal("fixture-node", invocation.FileName);
            Assert.Equal(root.FullName, invocation.WorkingDirectory);
            Assert.Equal(ctiHome, invocation.Environment["CTI_HOME"]);
            Assert.False(invocation.InheritEnvironment);
            Assert.True(invocation.StrictUtf8);
            Assert.Null(invocation.Environment["NODE_OPTIONS"]);
            Assert.Null(invocation.Environment["NODE_PATH"]);
            Assert.False(Directory.Exists(ctiHome));

            File.Delete(cli);
            var unavailable = await gateway.ReadAsync();
            Assert.Equal("runtime_unavailable", unavailable.Error);
            Assert.Empty(unavailable.Items);
            Assert.Single(captured);
        }
        finally { if (File.Exists(cli)) File.Delete(cli); root.Delete(); }
    }

    [Theory]
    [InlineData("{\"name\":\"APP_AUTH\",\"status\":\"available\",\"source\":\"windows_user\",\"value\":\"SECRET_SENTINEL\"}")]
    [InlineData("{\"name\":\"APP_AUTH\",\"status\":\"available\",\"source\":\"SECRET_SENTINEL\"}")]
    [InlineData("{\"name\":\"APP_AUTH\",\"name\":\"APP_AUTH\",\"status\":\"missing\",\"source\":null}")]
    [InlineData("{\"name\":\"APP_AUTH\",\"status\":\"missing\",\"source\":\"bridge_config\"}")]
    public async Task DiscardsNonconformingProtocolWithoutReturningAnyOutput(string item)
    {
        var root = Directory.CreateTempSubdirectory();
        var cli = Path.Combine(root.FullName, "mcp-credential-status-cli.mjs");
        try
        {
            File.WriteAllText(cli, "fixture");
            var stdout = "{\"protocol\":\"cti-mcp-credential-status/v1\",\"items\":[{\"id\":\"ExampleMcp\",\"credentials\":[" + item + "]}]}";
            var gateway = new McpCredentialStatusGateway(new(root.FullName, "fixture"), root.FullName,
                executor: _ => Task.FromResult(new RuntimeCliExecutionResult(0, stdout, "")));
            var snapshot = await gateway.ReadAsync();
            Assert.Equal("read_failed", snapshot.Error);
            Assert.Empty(snapshot.Items);
        }
        finally { if (File.Exists(cli)) File.Delete(cli); root.Delete(); }
    }
}
