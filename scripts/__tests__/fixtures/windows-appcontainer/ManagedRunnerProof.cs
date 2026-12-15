using System.Security.AccessControl;
using System.Text;
using System.Text.Json;
using CodexImSuite.WindowsIsolation;

internal static class ManagedRunnerProof
{
    internal static async Task<int> VerifyAsync(string root, string node)
    {
        root = Path.GetFullPath(root); Program.ValidateFixtureRoot(root);
        var bin = Directory.CreateDirectory(Path.Combine(root, "bin")).FullName;
        var work = Directory.CreateDirectory(Path.Combine(root, "work")).FullName;
        var executable = Path.Combine(bin, "node.exe"); File.Copy(node, executable);
        var results = new List<object>();
        bool passed = true;
        var quoted = new[] { "space value", "literal \"quoted\"", "", "tail\\", "line\nbreak", "\u4e2d\u6587" };
        var normal = """
const fs=require('node:fs');
const b=Buffer.from(JSON.stringify({args:process.argv.slice(1),unicode:process.env.CTI_PROOF_UNICODE,stdinClosed:fs.readFileSync(0).length===0}));
const cut=b.indexOf(Buffer.from('\u4e2d'))+1;process.stdout.write(b.subarray(0,cut));
setTimeout(()=>{process.stdout.write(b.subarray(cut));process.stderr.write('\u8fb9\u754c');},25);
""";
        foreach (var mode in new[] { "Normal", "CombinedBudget", "Flood", "Timeout", "Cancel", "InvalidUtf8", "Detached", "SpawnFailure", "InvalidArguments", "DuplicateEnvironment", "PreCancelled", "DuplicateProfile", "ProcessLimit" })
        {
            var profile = "CodexImSuite.Proof." + Guid.NewGuid().ToString("N");
            File.WriteAllText(Path.Combine(root, "profile-owner-" + mode + ".json"), JsonSerializer.Serialize(new { profile }), new UTF8Encoding(false));
            AppContainerProcess? process = null;
            bool modePassed = false; string? failure = null; IsolatedCommandResult? result = null;
            try
            {
                process = AppContainerProcess.Create(profile, mode == "ProcessLimit" ? new(MaxActiveProcesses: 1) : null);
                if (mode == "DuplicateProfile")
                {
                    bool duplicateBlocked = false;
                    try { using var duplicate = AppContainerProcess.Create(profile); }
                    catch (WindowsIsolationException ex) when (ex.Code == "create_profile" && ex.NativeCode == unchecked((int)0x800700B7)) { duplicateBlocked = true; }
                    if (!duplicateBlocked) throw new Exception("existing_profile_not_blocked");
                }
                Program.Grant(bin, process.PackageSid, FileSystemRights.ReadAndExecute);
                Program.Grant(work, process.PackageSid, FileSystemRights.Modify);
                var env = new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                    ["TEMP"] = work,
                    ["TMP"] = work,
                    ["USERPROFILE"] = work,
                    ["HOME"] = work,
                    ["APPDATA"] = work,
                    ["LOCALAPPDATA"] = work,
                    ["CTI_PROOF_UNICODE"] = "\u4e2d\u6587",
                };
                var script = mode switch
                {
                    "CombinedBudget" => "process.stdout.write('a'.repeat(80));process.stderr.write('b'.repeat(80));",
                    "Flood" => "process.stdout.write('x'.repeat(100000));setInterval(()=>{},1000);",
                    "Timeout" => "setInterval(()=>{},1000);",
                    "Cancel" => "require('node:fs').writeFileSync('cancel-ready.txt','ready');setInterval(()=>{},1000);",
                    "InvalidUtf8" => "process.stdout.write(Buffer.from([0xc3,0x28]));",
                    "Detached" => "const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'inherit',windowsHide:true});c.unref();console.log(c.pid);",
                    "ProcessLimit" => "try{const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'inherit',windowsHide:true});c.once('error',e=>console.log(JSON.stringify({denied:true,code:e.code})));c.once('spawn',()=>{c.unref();console.log(JSON.stringify({denied:false}));});}catch(e){console.log(JSON.stringify({denied:true,code:e.code}));}",
                    _ => normal,
                };
                var arguments = new List<string> { "-e", script }; arguments.AddRange(quoted);
                if (mode == "InvalidArguments") arguments.Add("invalid\0argument");
                if (mode == "DuplicateEnvironment") env["home"] = work;
                using var cancellation = new CancellationTokenSource();
                if (mode == "PreCancelled") cancellation.Cancel();
                var running = RedirectedProcessRunner.RunAsync(process,
                    mode == "SpawnFailure" ? Path.Combine(bin, "missing.exe") : executable,
                    arguments, work, env, mode == "Timeout" ? 100 : 8000,
                    mode == "CombinedBudget" ? 128 : mode == "Flood" ? 1024 : 16384, cancellation.Token);
                if (mode == "Cancel")
                {
                    var clock = System.Diagnostics.Stopwatch.StartNew();
                    while (!File.Exists(Path.Combine(work, "cancel-ready.txt")) && clock.Elapsed < TimeSpan.FromSeconds(4) && !running.IsCompleted)
                        await Task.Delay(10);
                    var observedRunning = File.Exists(Path.Combine(work, "cancel-ready.txt"));
                    cancellation.Cancel();
                    result = await running.WaitAsync(TimeSpan.FromSeconds(10));
                    if (!observedRunning) throw new Exception("cancel_did_not_observe_running_command");
                }
                else result = await running.WaitAsync(TimeSpan.FromSeconds(15));
                var expected = mode switch
                {
                    "CombinedBudget" or "Flood" => "output_limit",
                    "Timeout" => "timeout",
                    "Cancel" or "PreCancelled" => "cancelled",
                    "InvalidUtf8" => "invalid_output_encoding",
                    "SpawnFailure" => "create_process",
                    "InvalidArguments" => "invalid_argument",
                    "DuplicateEnvironment" => "duplicate_environment",
                    _ => null,
                };
                modePassed = result.CleanupConfirmed && result.FailureCode == expected;
                if (mode == "Normal" || mode == "DuplicateProfile")
                {
                    var json = JsonSerializer.Deserialize<JsonElement>(result.Stdout);
                    modePassed &= result.ExitCode == 0 && json.GetProperty("stdinClosed").GetBoolean()
                        && json.GetProperty("unicode").GetString() == "\u4e2d\u6587"
                        && json.GetProperty("args").EnumerateArray().Select(item => item.GetString()).SequenceEqual(quoted)
                        && result.Stderr == "\u8fb9\u754c";
                }
                else if (mode == "ProcessLimit")
                {
                    var json = JsonSerializer.Deserialize<JsonElement>(result.Stdout);
                    modePassed &= result.ExitCode == 0 && json.GetProperty("denied").GetBoolean()
                        && !string.IsNullOrEmpty(json.GetProperty("code").GetString()) && process.AppliedResourceLimits.MaxActiveProcesses == 1;
                }
                else if (mode == "Detached") modePassed &= result.ExitCode == 0 && int.TryParse(result.Stdout.Trim(), out _);
                else modePassed &= result.Stdout.Length == 0 && result.Stderr.Length == 0 && result.ExitCode == null;
                if (mode is "PreCancelled" or "InvalidArguments" or "DuplicateEnvironment" or "SpawnFailure") modePassed &= process.ProcessId == 0;
            }
            catch (Exception ex) { failure = ex.Message; }
            finally { process?.Dispose(); }
            modePassed &= process?.ProfileDeleteHresult == 0;
            passed &= modePassed;
            results.Add(new { mode, passed = modePassed, result, failure, profileDeleteHresult = process?.ProfileDeleteHresult });
        }
        var receipt = new { mode = "managed-runner", passed, profileDeleteHresult = passed ? 0 : -1, results };
        File.WriteAllText(Path.Combine(root, "receipt.json"), JsonSerializer.Serialize(receipt, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(false));
        Console.WriteLine(JsonSerializer.Serialize(receipt)); return passed ? 0 : 1;
    }
}
