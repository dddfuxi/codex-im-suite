using System.Text.Json;

namespace ClaudeToImControlPanel;

internal sealed partial class MainForm
{
    private bool _aibridgeChecking;
    private (AIBridgePanelGateway.Target Target, bool Connected, string Detail)[] _aibridgeResults = [];

    private RuntimeUnitContract BuildAIBridgeRuntimeUnit(RuntimeUnitManifestDefinition manifest)
    {
        var registry = BuildProjectRegistrySnapshot();
        var targets = AIBridgePanelGateway.SelectTargets(registry);
        var available = targets.Count(AIBridgePanelGateway.IsAvailable);
        var results = _aibridgeResults.Where(result => targets.Contains(result.Target)).ToArray();
        var connected = results.Count(result => result.Connected);
        var canCheck = manifest.Enabled && available > 0 && targets.Length <= AIBridgePanelGateway.MaxProjects;
        var detail = !manifest.Enabled ? "已暂停" : !string.IsNullOrEmpty(registry.Error) ? "项目注册表读取失败" :
            targets.Length > AIBridgePanelGateway.MaxProjects ? "启用的 Unity 工程超过单次检查上限（8）" :
            results.Length == 0 ? $"已登记 {targets.Length} 个 Unity 工程 · {available} 个 CLI 可用 · 尚未检查连接" :
            $"上次检查 {connected}/{results.Length} 个工程已回包：" + string.Join("；", results.Select(result => $"{result.Target.Id}：{result.Detail}"));
        var status = !canCheck ? "idle" : results.Length == 0 || connected != targets.Length ? "warning" : "ok";
        return new RuntimeUnitContract(manifest.Id, manifest.Id, manifest.DisplayName, manifest.Kind, manifest.Category,
            status, detail, manifest.Enabled, manifest.InstallState, manifest.Source, registry.RegistryPath, manifest.Version,
            manifest.Description, false, [new("check", "检查编辑器连接", canCheck, canCheck ? "" : detail)]);
    }

    private async Task<string> CheckAIBridgeUnitAsync(JsonElement payload, CancellationToken cancellationToken)
    {
        if (payload.ValueKind != JsonValueKind.Object ||
            !payload.EnumerateObject().Select(property => property.Name).OrderBy(name => name, StringComparer.Ordinal)
                .SequenceEqual(new[] { "action", "unitId" }) || ReadPayloadString(payload, "action", "") != "check")
            throw new InvalidOperationException("AIBridge 仅接受固定的编辑器连接检查。");
        if (LoadRuntimeUnitManifestMap().GetValueOrDefault(AIBridgePanelGateway.UnitId) is not { Enabled: true } manifest)
            throw new InvalidOperationException("Unity AIBridge 清单未启用。");
        if (_aibridgeChecking) throw new InvalidOperationException("Unity AIBridge 正在检查。");
        var targets = AIBridgePanelGateway.SelectTargets(BuildProjectRegistrySnapshot());
        if (targets.Length == 0 || targets.Length > AIBridgePanelGateway.MaxProjects)
            throw new InvalidOperationException("请先在项目注册表启用 1–8 个 Unity 工程。");
        _aibridgeChecking = true;
        try
        {
            var results = await Task.WhenAll(targets.GroupBy(target => target.Root, StringComparer.OrdinalIgnoreCase).Select(async group =>
            {
                var result = await AIBridgePanelGateway.CheckAsync(group.First(), cancellationToken);
                return group.Select(target => (target, result.Connected, result.Detail)).ToArray();
            }));
            _aibridgeResults = results.SelectMany(result => result).ToArray();
            return BuildAIBridgeRuntimeUnit(manifest).Detail;
        }
        finally { _aibridgeChecking = false; }
    }
}
