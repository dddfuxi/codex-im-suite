using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using CodexImSuite.WindowsIsolation;

internal static class ProjectionOwnerProof
{
    internal static async Task<int> VerifyAsync(string root, string node)
    {
        root = Path.GetFullPath(root); Program.ValidateFixtureRoot(root);
        var modes = new[] { "Normal", "DeniedRoot", "Junction", "Hardlink", "FileLimit", "TotalLimit", "EntryLimit", "DepthLimit",
            "ToolHash", "ToolEscape", "Occupied", "Cancelled", "SourceBusy", "DestinationLink", "GrantCancelled", "DisposedGrant",
            "GrantPartialCancelled", "GrantJournalFailure", "GrantFinalCancelled" };
        var rows = new List<object>(); bool passed = true;
        var nodeHash = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(node))).ToLowerInvariant();
        foreach (var mode in modes)
        {
            var directory = Directory.CreateDirectory(Path.Combine(root, mode)).FullName;
            var source = Directory.CreateDirectory(Path.Combine(directory, "source")).FullName;
            var temporary = Directory.CreateDirectory(Path.Combine(directory, "temporary")).FullName;
            var outside = Directory.CreateDirectory(Path.Combine(directory, "outside")).FullName;
            var projection = Directory.CreateDirectory(Path.Combine(directory, "projection")).FullName;
            var input = Path.Combine(source, "input.txt"); File.WriteAllText(input, "data", new UTF8Encoding(false));
            var nested = Directory.CreateDirectory(Path.Combine(source, "sub")).FullName;
            File.WriteAllBytes(Path.Combine(nested, "binary.bin"), [0, 255, 1, 2]);
            File.WriteAllText(Path.Combine(temporary, "readonly.txt"), "read-only", new UTF8Encoding(false));
            File.WriteAllText(Path.Combine(outside, "secret.txt"), "outside", new UTF8Encoding(false));
            var sourceBefore = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(input)));
            var sourceAclBefore = Acl(source);
            using var cancellation = new CancellationTokenSource();
            WorkspaceProjectionOwner? owner = null; AppContainerProcess? process = null; FileStream? busy = null;
            string? failure = null, observedCode = null; int? nativeErrorCode = null; bool modePassed = false;
            var checks = new Dictionary<string, bool>();
            try
            {
                var denied = Array.Empty<string>(); var limits = new ProjectionLimits();
                var tools = Array.Empty<ProjectionToolFile>();
                if (mode == "Normal")
                {
                    var hidden = Directory.CreateDirectory(Path.Combine(source, "private")).FullName;
                    File.WriteAllText(Path.Combine(hidden, "secret.txt"), "must-not-copy", new UTF8Encoding(false));
                    File.WriteAllText(Path.Combine(source, "private-allowed.txt"), "keep", new UTF8Encoding(false));
                    File.WriteAllText(input, "workspace-\u4e2d\u6587", new UTF8Encoding(false));
                    sourceBefore = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(input)));
                    denied = [hidden]; tools = [new(node, "node.exe", nodeHash)];
                    var profile = "CodexImSuite.Proof." + Guid.NewGuid().ToString("N");
                    File.WriteAllText(Path.Combine(directory, "profile-owner.json"), JsonSerializer.Serialize(new
                    { profile, ownerPid = Environment.ProcessId }), new UTF8Encoding(false));
                    process = AppContainerProcess.Create(profile);
                }
                if (mode == "DeniedRoot") denied = [source];
                if (mode == "Junction") await Junction(Path.Combine(source, "escape"), outside);
                if (mode == "Hardlink" && !CreateHardLinkW(Path.Combine(source, "alias.txt"), input, IntPtr.Zero)) throw new Exception("hardlink_fixture_failed");
                if (mode == "FileLimit") limits = new(MaxBytes: 20, MaxFileBytes: 2);
                if (mode == "TotalLimit") limits = new(MaxBytes: 6, MaxFileBytes: 6);
                if (mode == "EntryLimit") limits = new(MaxEntries: 2);
                if (mode == "DepthLimit")
                {
                    Directory.CreateDirectory(Path.Combine(nested, "deep")); limits = new(MaxDepth: 1);
                }
                if (mode == "ToolHash") tools = [new(node, "node.exe", new string('0', 64))];
                if (mode == "ToolEscape") tools = [new(node, "../escaped.exe", nodeHash)];
                if (mode == "Occupied") File.WriteAllText(Path.Combine(projection, "keep.txt"), "keep", new UTF8Encoding(false));
                if (mode == "Cancelled") cancellation.Cancel();
                if (mode == "SourceBusy") busy = new FileStream(input, FileMode.Open, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete);
                if (mode == "DestinationLink") { Directory.Delete(projection); await Junction(projection, outside); }
                owner = WorkspaceProjectionOwner.Prepare(projection, [new(source, false), new(temporary, true)], denied, tools, limits, cancellation.Token);
                if (mode == "Normal")
                {
                    var snapshot = owner.Snapshot;
                    checks["independent_files"] = snapshot.Files.Count == 5 && snapshot.Files.All(file => file.SourceIdentity != file.ProjectionIdentity);
                    checks["manifest_hashes"] = snapshot.Files.All(file => file.Sha256.Length == 64 && file.Bytes >= 0) && snapshot.Sha256.Length == 64;
                    checks["denied_subtree_excluded"] = !Directory.Exists(Path.Combine(projection, "primary", "private"))
                        && File.Exists(Path.Combine(projection, "primary", "private-allowed.txt"));
                    checks["source_pinned_against_rename"] = Denied(() => File.Move(input, Path.Combine(source, "moved.txt")));
                    checks["source_pinned_against_write"] = Denied(() => { using var writer = new FileStream(input, FileMode.Open, FileAccess.Write); });
                    checks["projection_pinned_against_rename"] = Denied(() => Directory.Move(Path.Combine(projection, "primary"), Path.Combine(projection, "moved")));
                    owner.GrantAccess(process!.PackageSid);
                    checks["one_grant_only"] = Rejected(() => owner.GrantAccess(process.PackageSid), "projection_invalid");
                    var primaryCopy = snapshot.Mounts[0].ProjectionDirectory;
                    var temporaryCopy = snapshot.Mounts[1].ProjectionDirectory;
                    var executable = Path.Combine(projection, "bin", "node.exe");
                    var home = Path.Combine(projection, "home");
                    var script = """
const fs=require('node:fs');const [source,temporary,executable,ledger,outside,projection]=process.argv.slice(1);
function allowed(fn){try{fn();return true;}catch{return false;}}
console.log(JSON.stringify({
 unicode:fs.readFileSync('input.txt','utf8')==='workspace-\u4e2d\u6587',
 binary:fs.readFileSync('sub/binary.bin').equals(Buffer.from([0,255,1,2])),
 primaryWrite:allowed(()=>fs.writeFileSync('input.txt','copy-only')),
 temporaryRead:fs.readFileSync(require('node:path').join(temporary,'readonly.txt'),'utf8')==='read-only',
 temporaryWrite:!allowed(()=>fs.writeFileSync(require('node:path').join(temporary,'readonly.txt'),'must-fail')),
 originalSource:!allowed(()=>fs.readFileSync(require('node:path').join(source,'input.txt'))),
 privateLedger:!allowed(()=>fs.readFileSync(ledger)),
 outside:!allowed(()=>fs.readFileSync(outside)),
 executableWrite:!allowed(()=>fs.appendFileSync(executable,'must-fail')),
 projectionList:!allowed(()=>fs.readdirSync(projection)),
 homeWrite:allowed(()=>fs.writeFileSync(require('node:path').join(process.env.HOME,'scratch.txt'),'scratch'))
}));
""";
                    var environment = new Dictionary<string, string>
                    { ["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows), ["HOME"] = home,
                        ["USERPROFILE"] = home, ["APPDATA"] = home, ["LOCALAPPDATA"] = home, ["TEMP"] = home, ["TMP"] = home };
                    var result = await RedirectedProcessRunner.RunAsync(process, executable,
                        ["--preserve-symlinks", "--preserve-symlinks-main", "-e", script, source, temporaryCopy, executable,
                            Path.Combine(directory, "profile-owner.json"), Path.Combine(outside, "secret.txt"), projection], primaryCopy, environment, 10_000, 8192);
                    checks["child_success"] = result.ExitCode == 0 && result.FailureCode == null && result.CleanupConfirmed;
                    if (checks["child_success"])
                    {
                        using var observed = JsonDocument.Parse(result.Stdout);
                        foreach (var item in observed.RootElement.EnumerateObject()) checks["sandbox_" + item.Name] = item.Value.GetBoolean();
                        checks["all_sandbox_assertions_present"] = observed.RootElement.EnumerateObject().Count() == 11;
                    }
                    checks["source_bytes_unchanged"] = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(input))) == sourceBefore;
                    checks["source_acl_unchanged"] = Acl(source) == sourceAclBefore;
                    checks["copy_modified_independently"] = File.ReadAllText(Path.Combine(primaryCopy, "input.txt")) == "copy-only";
                    modePassed = checks.Values.All(value => value) && checks.ContainsKey("all_sandbox_assertions_present");
                }
                else if (mode is "GrantPartialCancelled" or "GrantJournalFailure" or "GrantFinalCancelled")
                {
                    var targets = new[] { "bin", "home", "primary", "primary/sub", "mount-01" };
                    var before = targets.ToDictionary(path => path, path => Acl(Path.Combine(projection, path)));
                    var sid = new SecurityIdentifier("S-1-15-2-1-2-3-4-5-6-7");
                    int observedGrants = 0;
                    checks["committed_acl_observed"] = false;
                    checks["progress_order"] = true;
                    var rejected = Rejected(() => owner.GrantAccess(sid, progress =>
                    {
                        observedGrants++;
                        checks["progress_order"] &= progress.Completed == observedGrants && progress.Total == 4;
                        checks["committed_acl_observed"] |= Acl(Path.Combine(projection, progress.RelativePath))
                            != before[progress.RelativePath];
                        if (mode == "GrantJournalFailure" && progress.Completed == 2) throw new IOException("journal_fixture_failed");
                        if (mode == "GrantPartialCancelled" && progress.Completed == 2
                            || mode == "GrantFinalCancelled" && progress.Completed == progress.Total) cancellation.Cancel();
                    }), mode == "GrantJournalFailure" ? "projection_acl_failed" : "projection_cancelled");
                    checks["rejected_after_committed_grants"] = rejected && observedGrants == (mode == "GrantFinalCancelled" ? 4 : 2);
                    checks["all_acls_restored"] = targets.All(path => Acl(Path.Combine(projection, path)) == before[path]);
                    checks["failed_owner_disposed"] = Rejected(() => owner.GrantAccess(sid), "projection_invalid");
                    modePassed = checks.Values.All(value => value);
                }
                else if (mode == "GrantCancelled" || mode == "DisposedGrant")
                {
                    var before = Acl(Path.Combine(projection, "primary"));
                    if (mode == "GrantCancelled") cancellation.Cancel(); else owner.Dispose();
                    modePassed = Rejected(() => owner.GrantAccess(new SecurityIdentifier("S-1-15-2-1-2-3-4-5-6-7")),
                        mode == "GrantCancelled" ? "projection_cancelled" : "projection_invalid") && Acl(Path.Combine(projection, "primary")) == before;
                }
                else throw new Exception("unsafe_projection_accepted");
            }
            catch (WindowsIsolationException ex)
            {
                observedCode = ex.Code;
                nativeErrorCode = ex.NativeCode;
                var expected = mode switch
                {
                    "DeniedRoot" or "ToolEscape" => "projection_invalid", "Junction" or "DestinationLink" => "projection_redirected",
                    "Hardlink" => "projection_hardlink", "FileLimit" or "TotalLimit" or "EntryLimit" or "DepthLimit" => "projection_limit",
                    "ToolHash" => "projection_tool_changed", "Occupied" => "projection_occupied", "Cancelled" => "projection_cancelled",
                    "SourceBusy" => "projection_open_failed", _ => "must-not-fail"
                };
                modePassed = observedCode == expected && (mode != "SourceBusy" || ex.NativeCode == 32);
            }
            catch (Exception ex) { failure = ex.GetType().Name + ":" + ex.Message; }
            finally { busy?.Dispose(); owner?.Dispose(); process?.Dispose(); }
            if (process != null) modePassed &= process.ProfileDeleteHresult == 0;
            modePassed &= Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(input))) == sourceBefore && Acl(source) == sourceAclBefore;
            if (mode == "Occupied") modePassed &= File.ReadAllText(Path.Combine(projection, "keep.txt")) == "keep";
            passed &= modePassed;
            rows.Add(new { mode, passed = modePassed, observedCode, nativeErrorCode, failure, checks, profileDeleteHresult = process?.ProfileDeleteHresult });
        }
        var receipt = new { mode = "projection-owner", passed, results = rows, productionExecutorIntegrated = false, nodeOwnerIntegrated = false };
        File.WriteAllText(Path.Combine(root, "receipt.json"), JsonSerializer.Serialize(receipt, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(false));
        Console.WriteLine(JsonSerializer.Serialize(receipt)); return passed ? 0 : 1;
    }
    private static bool Rejected(Action action, string code)
    { try { action(); return false; } catch (WindowsIsolationException ex) { return ex.Code == code; } }
    private static bool Denied(Action action)
    { try { action(); return false; } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return true; } }
    private static string Acl(string directory) => new DirectoryInfo(directory).GetAccessControl(AccessControlSections.Access).GetSecurityDescriptorSddlForm(AccessControlSections.Access);
    private static async Task Junction(string link, string target)
    {
        var start = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "cmd.exe"))
        { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        foreach (var item in new[] { "/d", "/c", "mklink", "/J", link, target }) start.ArgumentList.Add(item);
        using var process = Process.Start(start)!;
        await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
        if (process.ExitCode != 0) throw new Exception("junction_fixture_failed");
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)] private static extern bool CreateHardLinkW(string file, string existing, IntPtr security);
}
