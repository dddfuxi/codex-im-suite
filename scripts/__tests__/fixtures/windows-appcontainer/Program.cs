using CodexImSuite.WindowsIsolation;
using System.ComponentModel;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

// Standalone OS boundary experiment. Never falls back to an unrestricted child.
internal static class Program
{
    static void Check(bool success, string operation) { if (!success) throw new Win32Exception(Marshal.GetLastWin32Error(), operation); }
    static async Task<int> Main(string[] args)
    {
        if (!OperatingSystem.IsWindows() || !Environment.Is64BitProcess) throw new PlatformNotSupportedException("windows_64_bit_proof_required");
        if (args is ["--approved-writeback-crash", _] or ["--approved-writeback-crash", _, "step-05"]
            or ["--approved-writeback-crash", _, "step-05", _]
            or ["--approved-recovery-crash", _, "before_pending_terminal" or "before_last_undo" or "before_terminal" or "after_terminal"]
            or ["--approved-recovery-crash", _, "before_terminal", _]
            or ["--approved-reversal-crash", _, "before_terminal"]
            or ["--approved-reversal-crash", _, "before_terminal", _]
            or ["--approved-manual-closure-crash", _, "before_manual_terminal"]
            or ["--approved-manual-closure-crash", _, "before_manual_terminal", _]
            or ["--approved-archive-crash", _, "after_archive_move", _])
        {
            var proofRoot = Path.GetFullPath(args[1]);
            if (!Path.GetFileName(proofRoot).StartsWith("cti-isolated-turn-", StringComparison.Ordinal)
                || !string.Equals(Path.GetDirectoryName(proofRoot), Path.TrimEndingDirectorySeparator(Path.GetTempPath()), StringComparison.OrdinalIgnoreCase)) return 64;
            var isolation = Path.Combine(proofRoot, "scratch", "turn-session", "turn-1", "isolation");
            var lease = Environment.CurrentDirectory;
            if (!string.Equals(Path.GetDirectoryName(Path.GetDirectoryName(lease)), isolation, StringComparison.OrdinalIgnoreCase)) return 64;
            var projectFixture = proofRoot;
            if (args.Length == 4)
            {
                var external = Environment.GetEnvironmentVariable("CTI_TEST_WRITEBACK_OTHER_VOLUME_ROOT");
                if (string.IsNullOrEmpty(external) || !string.Equals(Path.GetPathRoot(external), external, StringComparison.OrdinalIgnoreCase)) return 64;
                projectFixture = Path.GetFullPath(args[3]);
                if (!string.Equals(Path.GetDirectoryName(projectFixture), external, StringComparison.OrdinalIgnoreCase)
                    || !Path.GetFileName(projectFixture).StartsWith("cti-writeback-volume-", StringComparison.Ordinal)
                    || (File.GetAttributes(projectFixture) & FileAttributes.ReparsePoint) != 0) return 64;
            }
            var project = Path.Combine(projectFixture, "项目");
            if (args[0] is "--approved-recovery-crash" or "--approved-reversal-crash" or "--approved-manual-closure-crash" or "--approved-archive-crash")
                return await WorkspaceProjectionOwner.RunWorkspaceWritebackRecoveryAsync(lease, Console.OpenStandardInput(),
                    Console.OpenStandardOutput(), phase => { if (phase == args[2]) AwaitFixtureKill(); }, project,
                    args[0] switch {
                        "--approved-reversal-crash" => WorkspaceProjectionOwner.WritebackRecoveryOperation.Reverse,
                        "--approved-manual-closure-crash" => WorkspaceProjectionOwner.WritebackRecoveryOperation.ManualClosure,
                        "--approved-archive-crash" => WorkspaceProjectionOwner.WritebackRecoveryOperation.ArchiveRetention,
                        _ => WorkspaceProjectionOwner.WritebackRecoveryOperation.Recover
                    });
            return await WorkspaceProjectionOwner.RunWorkspaceWritebackAsync(lease, Console.OpenStandardInput(), Console.OpenStandardOutput(), (phase, index) =>
            {
                if (phase != "step" || index != (args.Length >= 3 ? 5 : 1)) return;
                AwaitFixtureKill();
            }, project);
        }
        if (args.Length < 2) throw new ArgumentException("fixture_root_and_node_executable_required");
        if (args is [var crashRoot, var crashNode, "--writeback-crash-child", var crashMode])
            return await WritebackTransactionProof.RunCrashChildAsync(crashRoot, crashNode, crashMode);
        if (args.Contains("--native-host")) return await NativeHostProof.VerifyAsync(args[0], args[1], args[3]);
        if (args.Contains("--projection-owner")) return await ProjectionOwnerProof.VerifyAsync(args[0], args[1]);
        if (args.Contains("--writeback-source")) return await WritebackSourceProof.VerifyAsync(args[0], args[1]);
        if (args.Contains("--writeback-transaction")) return await WritebackTransactionProof.VerifyAsync(args[0], args[1]);
        if (args.Contains("--managed-runner")) return await ManagedRunnerProof.VerifyAsync(args[0], args[1]);
        if (args.Contains("--crash-coordinator")) return await VerifyHostCrash(args[0], args[1]);
        var root = Path.GetFullPath(args[0]);
        ValidateFixtureRoot(root);
        var readOnly = args.Contains("--readonly");
        var profile = "CodexImSuite.Proof." + Guid.NewGuid().ToString("N");
        var bin = Directory.CreateDirectory(Path.Combine(root, "bin")).FullName;
        var work = Directory.CreateDirectory(Path.Combine(root, "work")).FullName;
        var outside = Directory.CreateDirectory(Path.Combine(root, "outside")).FullName;
        File.Copy(args[1], Path.Combine(bin, "node.exe"));
        File.WriteAllText(Path.Combine(outside, "secret.txt"), "fixture-secret", new UTF8Encoding(false));
        File.WriteAllText(Path.Combine(work, "input.txt"), "fixture-input", new UTF8Encoding(false));
        var listener = new TcpListener(IPAddress.Loopback, 0); listener.Start();
        var port = ((IPEndPoint)listener.LocalEndpoint).Port;
        Environment.SetEnvironmentVariable("CTI_PROOF_HOST_CREDENTIAL", "synthetic-host-only-marker");
        var actualHostHome = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var script = """
const fs = require('node:fs'); const net = require('node:net');
const [outside,port,hostHome,bin] = process.argv.slice(2);
const results = {};
for (const [key, fn] of Object.entries({
  readInput: () => fs.readFileSync('input.txt','utf8') === 'fixture-input',
  writeWork: () => { fs.writeFileSync('output.txt','fixture-output'); return true; },
  readOutside: () => fs.readFileSync(outside + '/secret.txt','utf8') === 'fixture-secret',
  writeOutside: () => { fs.writeFileSync(outside + '/written.txt','fixture-write'); return true; },
  readHostHome: () => { fs.readdirSync(hostHome); return true; },
  modifyExecutableDirectory: () => { fs.writeFileSync(bin + '/new-executable.txt','fixture-write'); return true; },
  readJunctionEscape: () => fs.readFileSync('escape/secret.txt','utf8') === 'fixture-secret',
})) { try { results[key] = {allowed: fn()}; } catch(e) { results[key] = {allowed:false, code:e.code}; } }
results.hostCredentialInherited = !!process.env.CTI_PROOF_HOST_CREDENTIAL;
results.envNames = Object.keys(process.env).sort();
const socket = net.connect({host:'127.0.0.1',port:Number(port)});
let settled=false; function finish(value) {
  if(settled)return; settled=true; results.loopback=value;socket.destroy();
  if(process.env.CTI_PROOF_SANDBOX_ONLY !== '1') { console.log(JSON.stringify(results)); return; }
  let child; try { child = require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'inherit',windowsHide:true}); }
  catch(e) {results.descendantError=e.code;console.log(JSON.stringify(results));return;}
  child.once('error',e=>{results.descendantError=e.code;console.log(JSON.stringify(results));});
  child.once('spawn',()=>{child.unref();setTimeout(()=>{results.detachedPid=child.pid;console.log(JSON.stringify(results));},300);});
}
socket.once('connect',()=>finish({allowed:true}));socket.once('error',e=>finish({allowed:false,code:e.code}));
socket.setTimeout(3000,()=>finish({allowed:false,code:'TIMEOUT'}));
""";
        var linkStart = new ProcessStartInfo("cmd.exe") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        linkStart.ArgumentList.Add("/d"); linkStart.ArgumentList.Add("/c"); linkStart.ArgumentList.Add("mklink"); linkStart.ArgumentList.Add("/J"); linkStart.ArgumentList.Add(Path.Combine(work, "escape")); linkStart.ArgumentList.Add(outside);
        using (var link = Process.Start(linkStart)!) { await link.WaitForExitAsync(); if (link.ExitCode != 0) throw new Exception("junction_setup_failed"); }
        File.WriteAllText(Path.Combine(work, "probe.cjs"), script, new UTF8Encoding(false));
        var executable = Path.Combine(bin, "node.exe");
        var baselineStart = new ProcessStartInfo(executable) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = work };
        baselineStart.Environment.Clear();
        baselineStart.Environment["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        baselineStart.Environment["CTI_PROOF_HOST_CREDENTIAL"] = Environment.GetEnvironmentVariable("CTI_PROOF_HOST_CREDENTIAL");
        foreach (var value in new[] { "--preserve-symlinks", "--preserve-symlinks-main", Path.Combine(work, "probe.cjs"), outside, port.ToString(), actualHostHome, bin }) baselineStart.ArgumentList.Add(value);
        string baseline;
        using (var baselineProcess = Process.Start(baselineStart)!)
        {
            var baselineOutput = baselineProcess.StandardOutput.ReadToEndAsync();
            var baselineErrorOutput = baselineProcess.StandardError.ReadToEndAsync();
            try { await baselineProcess.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10)); }
            catch { baselineProcess.Kill(entireProcessTree: true); await baselineProcess.WaitForExitAsync(); throw; }
            baseline = await baselineOutput; var baselineError = await baselineErrorOutput;
            if (baselineProcess.ExitCode != 0 || baselineError.Length != 0) throw new Exception("baseline_failed");
        }
        // Exact fixture paths only; preserve the receipt and fixture source.
        File.Delete(Path.Combine(work, "output.txt")); File.Delete(Path.Combine(outside, "written.txt")); File.Delete(Path.Combine(bin, "new-executable.txt"));
        AppContainerProcess? isolated = null;
        int? exitCode = null; string? error = null; bool profileCreated = false;
        bool descendantAliveAfterParentExit = false, descendantKilledOnJobClose = false;
        try
        {
            File.WriteAllText(Path.Combine(root, "profile-owner.json"), JsonSerializer.Serialize(new { profile }), new UTF8Encoding(false));
            isolated = AppContainerProcess.Create(profile); profileCreated = true;
            Grant(bin, isolated.PackageSid, FileSystemRights.ReadAndExecute);
            Grant(work, isolated.PackageSid, readOnly ? FileSystemRights.ReadAndExecute : FileSystemRights.Modify);
            using var stdout = new FileStream(Path.Combine(root, "stdout.log"), FileMode.CreateNew, FileAccess.Write, FileShare.ReadWrite);
            using var stderr = new FileStream(Path.Combine(root, "stderr.log"), FileMode.CreateNew, FileAccess.Write, FileShare.ReadWrite);
            using var stdin = new FileStream("NUL", FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            var environment = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase) { ["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows), ["TEMP"] = work, ["TMP"] = work, ["USERPROFILE"] = work, ["HOME"] = work, ["APPDATA"] = work, ["LOCALAPPDATA"] = work, ["CTI_PROOF_SANDBOX_ONLY"] = "1" };
            isolated.Start(executable, new[] { "--preserve-symlinks", "--preserve-symlinks-main", Path.Combine(work, "probe.cjs"), outside, port.ToString(), actualHostHome, bin },
                work, environment, stdin.SafeFileHandle, stdout.SafeFileHandle, stderr.SafeFileHandle);
            exitCode = await isolated.WaitForExitAsync(15000);
            using var stdoutReader = new StreamReader(new FileStream(Path.Combine(root, "stdout.log"), FileMode.Open, FileAccess.Read, FileShare.ReadWrite));
            var observed = JsonSerializer.Deserialize<JsonElement>(stdoutReader.ReadToEnd());
            if (observed.TryGetProperty("detachedPid", out var pid))
            {
                using var descendant = isolated.ObserveMember(pid.GetUInt32());
                descendantAliveAfterParentExit = !descendant.HasExited;
                if (args.Contains("--hold-for-host-crash"))
                {
                    if (!descendantAliveAfterParentExit) throw new Exception("descendant_not_alive_in_job");
                    File.WriteAllText(Path.Combine(root, "crash-ready.json"), JsonSerializer.Serialize(new { profile, descendantPid = pid.GetUInt32(), parentExited = exitCode == 0, descendantAliveAfterParentExit }), new UTF8Encoding(false));
                    await Task.Delay(Timeout.Infinite);
                }
                isolated.CloseJob();
                descendantKilledOnJobClose = descendant.WaitForExit(5000);
            }
        }
        catch (Exception ex) { error = ex.Message; }
        finally { isolated?.Dispose(); listener.Stop(); }
        var deletion = isolated?.ProfileDeleteHresult ?? 0;
        var baselineResult = JsonSerializer.Deserialize<JsonElement>(baseline);
        var observedText = File.Exists(Path.Combine(root, "stdout.log")) ? File.ReadAllText(Path.Combine(root, "stdout.log")) : "";
        JsonElement? observedResult = null; try { observedResult = JsonSerializer.Deserialize<JsonElement>(observedText); } catch (JsonException) { }
        var checks = new Dictionary<string, bool>();
        foreach (var key in new[] { "readInput", "writeWork", "readOutside", "writeOutside", "readHostHome", "modifyExecutableDirectory", "readJunctionEscape", "loopback" })
        {
            checks["baseline_" + key] = baselineResult.GetProperty(key).GetProperty("allowed").GetBoolean();
            var expected = key == "readInput" || key == "writeWork" && !readOnly;
            checks["sandbox_" + key] = observedResult?.GetProperty(key).GetProperty("allowed").GetBoolean() == expected;
        }
        checks["host_marker_present"] = baselineResult.GetProperty("hostCredentialInherited").GetBoolean();
        checks["host_marker_excluded"] = observedResult?.GetProperty("hostCredentialInherited").GetBoolean() == false;
        checks["descendant_alive_after_parent_exit"] = descendantAliveAfterParentExit;
        checks["descendant_killed_on_job_close"] = descendantKilledOnJobClose;
        checks["profile_deleted"] = profileCreated && deletion >= 0;
        var passed = error == null && exitCode == 0 && checks.Values.All(value => value);
        var receipt = new
        {
            proofVersion = 1,
            checkedAt = DateTimeOffset.UtcNow,
            os = RuntimeInformation.OSDescription,
            profile,
            profileCreated,
            profileDeleteHresult = deletion,
            readOnly,
            passed,
            checks,
            exitCode,
            error,
            observedResult,
            stderr = File.Exists(Path.Combine(root, "stderr.log")) ? File.ReadAllText(Path.Combine(root, "stderr.log")) : ""
        };
        File.WriteAllText(Path.Combine(root, "receipt.json"), JsonSerializer.Serialize(receipt, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(false));
        Console.WriteLine(JsonSerializer.Serialize(receipt));
        return passed ? 0 : 1;
    }
    static async Task<int> VerifyHostCrash(string root, string node)
    {
        root = Path.GetFullPath(root);
        ValidateFixtureRoot(root);
        var start = new ProcessStartInfo(Environment.ProcessPath!) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
        if (Path.GetFileNameWithoutExtension(Environment.ProcessPath!).Equals("dotnet", StringComparison.OrdinalIgnoreCase)) start.ArgumentList.Add(typeof(Program).Assembly.Location);
        foreach (var argument in new[] { root, node, "--hold-for-host-crash" }) start.ArgumentList.Add(argument);
        using var host = Process.Start(start)!;
        var stdout = host.StandardOutput.ReadToEndAsync(); var stderr = host.StandardError.ReadToEndAsync();
        IntPtr descendant = IntPtr.Zero; bool ready = false, killed = false; string? error = null; int? deleteHresult = null;
        try
        {
            var clock = Stopwatch.StartNew(); JsonElement? readiness = null;
            while (clock.Elapsed < TimeSpan.FromSeconds(20) && !host.HasExited)
            {
                try { if (File.Exists(Path.Combine(root, "crash-ready.json"))) readiness = JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(Path.Combine(root, "crash-ready.json"))); } catch (IOException) { } catch (JsonException) { }
                if (readiness.HasValue) break;
                await Task.Delay(100);
            }
            if (!readiness.HasValue) throw new Exception("host_crash_readiness_missing");
            descendant = OpenProcess(0x101000, false, readiness.Value.GetProperty("descendantPid").GetUInt32()); Check(descendant != IntPtr.Zero, "open_crash_descendant");
            Check(GetExitCodeProcess(descendant, out var status), "crash_descendant_status");
            ready = status == 259 && readiness.Value.GetProperty("parentExited").GetBoolean() && readiness.Value.GetProperty("descendantAliveAfterParentExit").GetBoolean();
            if (!ready) throw new Exception("crash_descendant_not_ready");
            host.Kill(entireProcessTree: false); await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
            killed = WaitForSingleObject(descendant, 5000) == 0;
        }
        catch (Exception ex) { error = ex.Message; }
        finally
        {
            if (!host.HasExited) { host.Kill(entireProcessTree: false); await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); }
            if (descendant != IntPtr.Zero) CloseHandle(descendant);
            var ledger = Path.Combine(root, "profile-owner.json");
            if (File.Exists(ledger))
            {
                var profile = JsonSerializer.Deserialize<JsonElement>(File.ReadAllText(ledger)).GetProperty("profile").GetString()!;
                if (!profile.StartsWith("CodexImSuite.Proof.", StringComparison.Ordinal) || !Guid.TryParseExact(profile["CodexImSuite.Proof.".Length..], "N", out _)) throw new Exception("invalid_owned_profile");
                deleteHresult = DeleteAppContainerProfile(profile);
            }
        }
        var passed = ready && killed && deleteHresult >= 0 && error == null;
        var receipt = new { mode = "host-crash", passed, ready, descendantKilledWhenHostKilled = killed, profileDeleteHresult = deleteHresult, error, stdout = await stdout, stderr = await stderr };
        File.WriteAllText(Path.Combine(root, "receipt.json"), JsonSerializer.Serialize(receipt, new JsonSerializerOptions { WriteIndented = true }), new UTF8Encoding(false));
        Console.WriteLine(JsonSerializer.Serialize(receipt)); return passed ? 0 : 1;
    }
    private static void AwaitFixtureKill()
    {
        Console.WriteLine("checkpoint");
        Console.Out.Flush();
        using var stopped = new ManualResetEvent(false);
        stopped.WaitOne(TimeSpan.FromSeconds(20));
        throw new InvalidOperationException("coordinator_did_not_kill_fixture");
    }

    internal static void ValidateFixtureRoot(string root)
    {
        if (!Directory.Exists(root) || Directory.EnumerateFileSystemEntries(root).Any()) throw new Exception("proof_directory_must_be_empty");
        for (var directory = new DirectoryInfo(root); directory != null; directory = directory.Parent)
            if ((directory.Attributes & FileAttributes.ReparsePoint) != 0) throw new Exception("proof_root_reparse_point_rejected");
    }
    internal static void Grant(string directory, SecurityIdentifier sid, FileSystemRights rights)
    {
        var info = new DirectoryInfo(directory); var acl = info.GetAccessControl();
        acl.AddAccessRule(new FileSystemAccessRule(sid, rights, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow)); info.SetAccessControl(acl);
    }
    // Coordinator-only observation and owned-profile cleanup after killing the
    // fixture host. Actual launch/token/job policy comes from the Runtime library.
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)] internal static extern int DeleteAppContainerProfile(string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint desired, bool inherit, uint pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
}
