using System.Reflection;
using System.Text.Json;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class ControlApiContractTests
{
    [Fact]
    public void GroupPermissionDtos_AlignWithSharedJsonSchema()
    {
        using var schema = JsonDocument.Parse(File.ReadAllText(Path.Combine(FindRepositoryRoot(),
            "packages", "contracts", "schemas", "group-permissions.schema.json")));
        var defs = schema.RootElement.GetProperty("$defs");
        AssertDtoProperties(typeof(ClaudeToImControlPanel.GroupPermissionSnapshot), schema.RootElement);
        AssertDtoProperties(typeof(ClaudeToImControlPanel.GroupLimits), defs.GetProperty("group"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.GroupMemberLimits), defs.GetProperty("member"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.GroupPermissionRead), defs.GetProperty("read"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.GroupPermissionSave), defs.GetProperty("save"));
        Assert.Equal(ClaudeToImControlPanel.PermissionSnapshotFile.Groups.Features,
            defs.GetProperty("denied").GetProperty("items").GetProperty("enum").EnumerateArray().Select(x => x.GetString()));
    }
    [Fact]
    public void ControlApiDtos_AlignWithSharedJsonSchema()
    {
        var assembly = typeof(ClaudeToImControlPanel.RuntimeUpdateSupport).Assembly;
        var panelStateType = assembly.GetType("ClaudeToImControlPanel.ControlPanelStateContract");
        var commandType = assembly.GetType("ClaudeToImControlPanel.ControlCommandRequest");
        var resultType = assembly.GetType("ClaudeToImControlPanel.ControlCommandResult");
        var runtimeUnitType = assembly.GetType("ClaudeToImControlPanel.RuntimeUnitContract");
        var projectRegistryType = assembly.GetType("ClaudeToImControlPanel.ProjectRegistrySnapshotContract");

        Assert.NotNull(panelStateType);
        Assert.NotNull(commandType);
        Assert.NotNull(resultType);
        Assert.NotNull(runtimeUnitType);
        Assert.NotNull(projectRegistryType);

        var schemaPath = Path.Combine(FindRepositoryRoot(), "packages", "contracts", "schemas", "control-api.schema.json");
        Assert.True(File.Exists(schemaPath), $"共享协议 schema 不存在：{schemaPath}");

        using var schema = JsonDocument.Parse(File.ReadAllText(schemaPath));
        var definitions = schema.RootElement.GetProperty("$defs");
        AssertDtoProperties(panelStateType!, definitions.GetProperty("ControlPanelStateContract"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.AgentHomeRequest), definitions.GetProperty("AgentHomeRequest"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.AgentHomeEntry), definitions.GetProperty("AgentHomeEntry"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.AgentHomePreview), definitions.GetProperty("AgentHomePreview"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.SelfMaintenanceLayoutSnapshot), definitions.GetProperty("SelfMaintenanceLayoutSnapshot"));
        Assert.Equal(ClaudeToImControlPanel.AgentHomeDocuments.Names.Keys,
            definitions.GetProperty("AgentHomeDocumentId").GetProperty("enum").EnumerateArray().Select(x => x.GetString()));
        Assert.Equal(ClaudeToImControlPanel.AgentHomeDocuments.MaxBytes, definitions.GetProperty("AgentHomePreview")
            .GetProperty("properties").GetProperty("text").GetProperty("maxLength").GetInt32());
        AssertDtoProperties(typeof(ClaudeToImControlPanel.BotFleetItem), definitions.GetProperty("BotFleetItem"));
        Assert.Equal(new[] { "codex", "deepseek", "deepseek-harness", "minimax", "claude", "custom" },
            definitions.GetProperty("BotFleetItem").GetProperty("properties").GetProperty("harness").GetProperty("enum")
                .EnumerateArray().Select(value => value.GetString()));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.BotFleetSnapshot), definitions.GetProperty("BotFleetSnapshot"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.WebLiveSyncStatus), definitions.GetProperty("WebLiveSyncStatus"));
        AssertDtoProperties(commandType!, definitions.GetProperty("ControlCommandRequest"));
        AssertDtoProperties(resultType!, definitions.GetProperty("ControlCommandResult"));
        AssertDtoProperties(runtimeUnitType!, definitions.GetProperty("RuntimeUnitContract"));
        AssertDtoProperties(typeof(ClaudeToImControlPanel.RuntimeCredentialStatusContract), definitions.GetProperty("RuntimeCredentialStatusContract"));
        AssertDtoProperties(projectRegistryType!, definitions.GetProperty("ProjectRegistrySnapshotContract"));
        foreach (var name in new[] { "WorkspaceReviewPanelRequest", "WorkspaceReviewPanelChange", "WorkspaceReviewPanelPage", "WorkspaceReviewPanelResult", "LocalIsolationCheckResult", "IsolatedModelCheckResult" })
            AssertDtoProperties(assembly.GetType($"ClaudeToImControlPanel.{name}")!, definitions.GetProperty(name));
    }

    [Fact]
    public void ModelCatalogDtos_AlignWithSharedJsonSchema()
    {
        var assembly = typeof(ClaudeToImControlPanel.RuntimeUpdateSupport).Assembly;
        var schemaPath = Path.Combine(FindRepositoryRoot(), "packages", "contracts", "schemas", "panel-settings.schema.json");
        using var schema = JsonDocument.Parse(File.ReadAllText(schemaPath));
        var definitions = schema.RootElement.GetProperty("$defs");
        foreach (var name in new[] { "CodexModelOptionContract", "CodexModelCatalogContract" })
        {
            var dto = assembly.GetType($"ClaudeToImControlPanel.{name}");
            Assert.NotNull(dto);
            AssertDtoProperties(dto!, definitions.GetProperty(name));
        }
    }

    private static void AssertDtoProperties(Type dtoType, JsonElement schema)
    {
        var serializerOptions = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
        var dtoProperties = dtoType
            .GetProperties(BindingFlags.Instance | BindingFlags.Public)
            .Select(property => serializerOptions.PropertyNamingPolicy!.ConvertName(property.Name))
            .OrderBy(name => name, StringComparer.Ordinal)
            .ToArray();
        var schemaProperties = schema.GetProperty("properties")
            .EnumerateObject()
            .Select(property => property.Name)
            .OrderBy(name => name, StringComparer.Ordinal)
            .ToArray();

        Assert.Equal(schemaProperties, dtoProperties);
    }

    [Fact]
    public void PanelSettingsSnapshot_AlignsWithSharedJsonSchema()
    {
        var assembly = typeof(ClaudeToImControlPanel.RuntimeUpdateSupport).Assembly;
        var snapshot = assembly.GetType("ClaudeToImControlPanel.SettingsSnapshot")!;
        using var schema = JsonDocument.Parse(File.ReadAllText(Path.Combine(FindRepositoryRoot(), "packages", "contracts", "schemas", "panel-settings.schema.json")));
        var definition = schema.RootElement.GetProperty("$defs").GetProperty("PanelSettingsStateContract");
        AssertDtoProperties(snapshot, definition);
        var runtime = definition.GetProperty("properties").GetProperty("runtimeBackend");
        Assert.Equal(typeof(string), snapshot.GetProperty("RuntimeBackend")!.PropertyType);
        Assert.Equal(new[] { "claude", "codex", "auto" }, runtime.GetProperty("enum").EnumerateArray().Select(item => item.GetString()));
        Assert.Contains(definition.GetProperty("required").EnumerateArray(), item => item.GetString() == "runtimeBackend");
        var toolStepLimit = definition.GetProperty("properties").GetProperty("localAiToolStepLimit");
        Assert.Equal(typeof(int), snapshot.GetProperty("LocalAiToolStepLimit")!.PropertyType);
        Assert.Equal("integer", toolStepLimit.GetProperty("type").GetString());
        Assert.Equal(4, toolStepLimit.GetProperty("minimum").GetInt32());
        Assert.Equal(12, toolStepLimit.GetProperty("maximum").GetInt32());
        Assert.Contains(definition.GetProperty("required").EnumerateArray(), item => item.GetString() == "localAiToolStepLimit");
        var bridgeTimeout = definition.GetProperty("properties").GetProperty("bridgeProcessingTimeoutMs");
        Assert.Equal(typeof(int?), snapshot.GetProperty("BridgeProcessingTimeoutMs")!.PropertyType);
        Assert.Equal(new[] { "integer", "null" }, bridgeTimeout.GetProperty("type").EnumerateArray().Select(item => item.GetString()));
        Assert.Equal(1, bridgeTimeout.GetProperty("minimum").GetInt32());
        Assert.Equal(1_800_000, bridgeTimeout.GetProperty("maximum").GetInt32());
        Assert.Contains(definition.GetProperty("required").EnumerateArray(), item => item.GetString() == "bridgeProcessingTimeoutMs");
        foreach (var name in new[] { "EnabledExecutorIds", "DshModel" })
        {
            Assert.Equal(typeof(string), snapshot.GetProperty(name)!.PropertyType);
            var wireName = JsonNamingPolicy.CamelCase.ConvertName(name);
            Assert.Equal("string", definition.GetProperty("properties").GetProperty(wireName).GetProperty("type").GetString());
            Assert.Contains(definition.GetProperty("required").EnumerateArray(), item => item.GetString() == wireName);
        }
        foreach (var name in new[] { "LocalAiImageInput", "LocalAiTextFileInput", "LocalAiPdfInput", "LocalAiStream", "DshApiKeySet" })
        {
            Assert.Equal(typeof(bool), snapshot.GetProperty(name)!.PropertyType);
            var wireName = JsonNamingPolicy.CamelCase.ConvertName(name);
            Assert.Equal("boolean", definition.GetProperty("properties").GetProperty(wireName).GetProperty("type").GetString());
            Assert.Contains(definition.GetProperty("required").EnumerateArray(), item => item.GetString() == wireName);
        }
    }

    [Theory]
    [InlineData("{\"settings\":{\"runtimeBackend\":\"codex\",\"codexModelSource\":\"local_api\"}}", "codex")]
    [InlineData("{\"runtimeBackend\":\"claude\"}", "claude")]
    [InlineData("{\"codexModelSource\":\"local_api\"}", "auto")]
    public void SettingsSave_ChangesRuntimeOnlyWhenRequested(string json, string expected)
    {
        using var payload = JsonDocument.Parse(json);
        var current = new ClaudeToImControlPanel.SettingsSnapshot("", "", "", "", "", RuntimeBackend: "auto");
        Assert.Equal(expected, ClaudeToImControlPanel.MainForm.ReadSettingsPayload(payload.RootElement, current).RuntimeBackend);
    }

    [Theory]
    [InlineData("{\"runtimeBackend\":\"other\"}")]
    [InlineData("{\"runtimeBackend\":null}")]
    [InlineData("{\"runtimeBackend\":true}")]
    public void SettingsSave_RejectsInvalidRuntime(string json)
    {
        using var payload = JsonDocument.Parse(json);
        var current = new ClaudeToImControlPanel.SettingsSnapshot("", "", "", "", "");
        Assert.Throws<InvalidOperationException>(() => ClaudeToImControlPanel.MainForm.ReadSettingsPayload(payload.RootElement, current));
    }

    [Theory]
    [InlineData("{\"settings\":{\"localAiToolStepLimit\":12}}", 12)]
    [InlineData("{\"replyStyleHint\":\"short\"}", 6)]
    [InlineData("{\"localAiToolStepLimit\":13}", null)]
    [InlineData("{\"localAiToolStepLimit\":3}", null)]
    [InlineData("{\"localAiToolStepLimit\":5.5}", null)]
    public void SettingsSave_BoundsIsolatedToolStepsAndPreservesExistingConfiguration(string json, int? expected)
    {
        using var payload = JsonDocument.Parse(json);
        var current = new ClaudeToImControlPanel.SettingsSnapshot("", "", "", "", "", LocalAiToolStepLimit: 6);
        if (expected.HasValue)
            Assert.Equal(expected.Value, ClaudeToImControlPanel.MainForm.ReadSettingsPayload(payload.RootElement, current).LocalAiToolStepLimit);
        else
            Assert.Throws<InvalidOperationException>(() => ClaudeToImControlPanel.MainForm.ReadSettingsPayload(payload.RootElement, current));
    }

    [Theory]
    [InlineData("{\"settings\":{\"bridgeProcessingTimeoutMs\":900000}}", 900000)]
    [InlineData("{\"localAiTimeoutMs\":\"14000\"}", 300000)]
    [InlineData("{\"bridgeProcessingTimeoutMs\":null}", null)]
    public void SettingsSave_HandlesExplicitBridgeTimeoutChanges(string json, int? expected)
    {
        using var payload = JsonDocument.Parse(json);
        var current = new ClaudeToImControlPanel.SettingsSnapshot("", "", "", "", "", BridgeProcessingTimeoutMs: 300000);
        Assert.Equal(expected, ClaudeToImControlPanel.MainForm.ReadSettingsPayload(payload.RootElement, current).BridgeProcessingTimeoutMs);
    }

    [Theory]
    [InlineData("0")]
    [InlineData("1800001")]
    [InlineData("1.5")]
    [InlineData("\"900000\"")]
    public void SettingsSave_RejectsInvalidBridgeTimeout(string value)
    {
        using var payload = JsonDocument.Parse("{\"bridgeProcessingTimeoutMs\":" + value + "}");
        var current = new ClaudeToImControlPanel.SettingsSnapshot("", "", "", "", "");
        Assert.Throws<InvalidOperationException>(() => ClaudeToImControlPanel.MainForm.ReadSettingsPayload(payload.RootElement, current));
    }

    [Theory]
    [InlineData("# CTI_RUNTIME=codex\n", "claude")]
    [InlineData("CTI_RUNTIME=claude\nCTI_RUNTIME = 'codex'\ncti_runtime=auto\n", "codex")]
    [InlineData("CTI_RUNTIME=codex\nCTI_RUNTIME=invalid\n", "claude")]
    public void SettingsRead_MatchesRuntimeEnvPrecedence(string env, string expected)
    {
        var path = Path.GetTempFileName();
        try
        {
            File.WriteAllText(path, env);
            Assert.Equal(expected, ClaudeToImControlPanel.MainForm.ReadEnvFile(path).RuntimeBackend);
        }
        finally { File.Delete(path); }
    }

    [Theory]
    [InlineData("{\"replyStyleHint\":\"short\"}", true)]
    [InlineData("{\"localAiBaseUrl\":\"https://new.example.invalid/v1\"}", false)]
    [InlineData("{\"localAiModel\":\"another-model\"}", false)]
    [InlineData("{\"localAiKind\":\"vllm\"}", false)]
    [InlineData("{\"localAiModel\":\"another-model\",\"localAiPdfInput\":true}", true)]
    [InlineData("{\"localAiPdfInput\":false}", false)]
    public void SettingsSave_RequiresPdfSelectionForChangedLocalAiTarget(string json, bool pdfInput)
    {
        var current = new ClaudeToImControlPanel.SettingsSnapshot(
            "", "", "", "", "", LocalAiKind: "custom", LocalAiBaseUrl: "https://old.example.invalid/v1", LocalAiPdfInput: true);
        using var payload = JsonDocument.Parse(json);
        Assert.Equal(pdfInput, ClaudeToImControlPanel.MainForm.ReadSettingsPayload(payload.RootElement, current).LocalAiPdfInput);
    }

    [Theory]
    [InlineData("{\"replyStyleHint\":\"short\"}", true, true, true)]
    [InlineData("{\"settings\":{\"localAiImageInput\":false,\"localAiStream\":false}}", false, true, false)]
    [InlineData("{\"localAiBaseUrl\":\"https://new.example.invalid/v1\"}", false, false, true)]
    [InlineData("{\"localAiModel\":\"another-model\",\"localAiTextFileInput\":true}", false, true, true)]
    [InlineData("{\"localAiKind\":\"openai-compatible\"}", false, false, true)]
    public void SettingsSave_RequiresFreshAttachmentSelectionForChangedLocalAiTarget(
        string json, bool imageInput, bool textFileInput, bool stream)
    {
        var current = new ClaudeToImControlPanel.SettingsSnapshot(
            "", "", "", "", "", LocalAiKind: "custom", LocalAiBaseUrl: "https://old.example.invalid/v1",
            LocalAiImageInput: true, LocalAiTextFileInput: true, LocalAiStream: true);
        using var payload = JsonDocument.Parse(json);
        var settings = ClaudeToImControlPanel.MainForm.ReadSettingsPayload(payload.RootElement, current);
        Assert.Equal(imageInput, settings.LocalAiImageInput);
        Assert.Equal(textFileInput, settings.LocalAiTextFileInput);
        Assert.Equal(stream, settings.LocalAiStream);
    }

    [Fact]
    public void ModelApiDtos_AlignWithSharedJsonSchema()
    {
        var assembly = typeof(ClaudeToImControlPanel.RuntimeUpdateSupport).Assembly;
        using var schema = JsonDocument.Parse(File.ReadAllText(Path.Combine(FindRepositoryRoot(), "packages", "contracts", "schemas", "model-api.schema.json")));
        foreach (var name in new[] { "ModelApiProbeRequest", "ModelApiProbeResult", "ModelApiReplyStyleRequest", "ModelApiReplyStyleResult" })
            AssertDtoProperties(assembly.GetType($"ClaudeToImControlPanel.{name}")!, schema.RootElement.GetProperty("$defs").GetProperty(name));
    }

    [Fact]
    public void RemoteStyleDraftUsesOperatorRoleAndDoesNotAuditPrivateInput()
    {
        using var payload = JsonDocument.Parse("{\"text\":\"这段私密的风格要求不能进入审计\"}");
        const string command = "settings.summarizeReplyStyle";
        Assert.Equal("operator", ClaudeToImControlPanel.MainForm.RequiredRoleForControlCommand(command, payload.RootElement));
        Assert.Empty(ClaudeToImControlPanel.MainForm.ControlApiAuditPayloadSummary(command, payload.RootElement));
    }

    [Theory]
    [InlineData("settings.testLocalAi")]
    [InlineData("settings.testLocalInference")]
    [InlineData("settings.testLocalTools")]
    [InlineData("runtime.checkLocalIsolation")]
    [InlineData("runtime.checkIsolatedModel")]
    [InlineData("localLlm.probeTools")]
    [InlineData("settings.save")]
    [InlineData("settings.saveAndRestartBridge")]
    public void ModelSettingsCommandsUseOperatorRoleAndNeverAuditPayload(string command)
    {
        using var payload = JsonDocument.Parse("{\"settings\":{\"localAiApiKeyValue\":\"fixture-only-key\"}}");
        Assert.Equal("operator", ClaudeToImControlPanel.MainForm.RequiredRoleForControlCommand(command, payload.RootElement));
        Assert.Empty(ClaudeToImControlPanel.MainForm.ControlApiAuditPayloadSummary(command, payload.RootElement));
    }

    [Theory]
    [InlineData("{\"protocol\":\"cti-local-isolation-check/v1\",\"status\":\"passed\"}", true)]
    [InlineData("{\"protocol\":\"cti-local-isolation-check/v1\",\"status\":\"unknown\"}", false)]
    [InlineData("{\"protocol\":\"cti-local-isolation-check/v1\",\"status\":\"passed\",\"path\":\"private\"}", false)]
    public void IsolationCheckGatewayRequiresExactResult(string json, bool valid)
    {
        if (valid) Assert.Equal("passed", ClaudeToImControlPanel.LocalIsolationCheckGateway.ParseResult(json).Status);
        else Assert.Throws<JsonException>(() => ClaudeToImControlPanel.LocalIsolationCheckGateway.ParseResult(json));
    }

    [Fact]
    public void SettingsSaveCannotCarryModelKeysAcrossServiceChanges()
    {
        var original = new ClaudeToImControlPanel.SettingsSnapshot(
            "", "", "", "", "", LocalAiKind: "custom", LocalAiBaseUrl: "https://local.example.invalid/v1",
            CodexBaseUrl: "https://external.example.invalid/v1");
        string[] saved = [
            "CTI_LOCAL_AI_BASE_URL=https://older.example.invalid/v1",
            "CTI_LOCAL_AI_BASE_URL = \"https://local.example.invalid/v1\"",
            "CTI_LOCAL_AI_KIND=custom",
            "CTI_LOCAL_AI_API_KEY = fixture-local-key",
            "CTI_CODEX_BASE_URL=https://external.example.invalid/v1",
            "CTI_CODEX_API_KEY=fixture-external-key",
        ];
        ClaudeToImControlPanel.MainForm.ValidateModelKeyBindingsForSave(saved, original with { LocalAiModel = "另一个模型" });

        var localChange = original with { LocalAiBaseUrl = "https://other.example.invalid/v1", LocalAiApiKeySet = false };
        foreach (var invalid in new[] { localChange, original with { LocalAiKind = "vllm" },
            original with { CodexBaseUrl = "https://other.example.invalid/v1" }, localChange with { LocalAiApiKeyAction = "set" } })
        {
            var exception = Assert.Throws<InvalidOperationException>(() => ClaudeToImControlPanel.MainForm.ValidateModelKeyBindingsForSave(saved, invalid));
            Assert.DoesNotContain("fixture-", exception.Message);
        }
        ClaudeToImControlPanel.MainForm.ValidateModelKeyBindingsForSave(saved, localChange with { LocalAiApiKeyAction = "clear" });
        ClaudeToImControlPanel.MainForm.ValidateModelKeyBindingsForSave(saved, localChange with { LocalAiApiKeyAction = "set", LocalAiApiKeyValue = "fixture-replacement" });
    }

    [Fact]
    public void ModelUsageDtos_AlignWithSharedJsonSchema()
    {
        var assembly = typeof(ClaudeToImControlPanel.RuntimeUpdateSupport).Assembly;
        using var schema = JsonDocument.Parse(File.ReadAllText(Path.Combine(FindRepositoryRoot(), "packages", "contracts", "schemas", "usage.schema.json")));
        var definitions = schema.RootElement.GetProperty("$defs");
        foreach (var (dtoName, contractName) in new[] {
            ("ModelUsageRecordDto", "ModelUsageRecordContract"),
            ("ModelUsageSummaryDto", "ModelUsageSummaryContract"),
            ("ModelUsagePanelSnapshotDto", "ModelUsageSnapshotContract"),
        })
        {
            var dto = assembly.GetType($"ClaudeToImControlPanel.{dtoName}");
            Assert.NotNull(dto);
            AssertDtoProperties(dto!, definitions.GetProperty(contractName));
        }
        AssertDtoProperties(assembly.GetType("ClaudeToImControlPanel.ModelUsageSnapshotWindowDto")!,
            definitions.GetProperty("ModelUsageSnapshotContract").GetProperty("properties").GetProperty("window"));
    }

    private static string FindRepositoryRoot()
    {
        var directory = new DirectoryInfo(AppContext.BaseDirectory);
        while (directory is not null)
        {
            if (File.Exists(Path.Combine(directory.FullName, "package.json"))
                && Directory.Exists(Path.Combine(directory.FullName, "packages", "contracts")))
            {
                return directory.FullName;
            }
            directory = directory.Parent;
        }
        throw new DirectoryNotFoundException("无法定位 codex-im-suite 仓库根目录。");
    }
}
