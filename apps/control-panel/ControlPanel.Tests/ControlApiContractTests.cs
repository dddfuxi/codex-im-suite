using System.Reflection;
using System.Text.Json;
using Xunit;

namespace CodexImSuite.ControlPanel.Tests;

public sealed class ControlApiContractTests
{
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
        AssertDtoProperties(commandType!, definitions.GetProperty("ControlCommandRequest"));
        AssertDtoProperties(resultType!, definitions.GetProperty("ControlCommandResult"));
        AssertDtoProperties(runtimeUnitType!, definitions.GetProperty("RuntimeUnitContract"));
        AssertDtoProperties(projectRegistryType!, definitions.GetProperty("ProjectRegistrySnapshotContract"));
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
