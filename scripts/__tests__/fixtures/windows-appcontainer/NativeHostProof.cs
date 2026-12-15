using System.Diagnostics;
using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using CodexImSuite.WindowsIsolation;

internal static class NativeHostProof
{
    internal static async Task<int> VerifyAsync(string root, string node, string hostDll)
    {
        root = Path.GetFullPath(root); Program.ValidateFixtureRoot(root);
        var bin = Directory.CreateDirectory(Path.Combine(root, "bin")).FullName;
        var original = Path.Combine(bin, "node.exe"); File.Copy(node, original);
        var nodeHash = SHA256.HashData(File.ReadAllBytes(original));
        var cases = new List<object>();
        bool allPassed = true;
        foreach (var mode in new[] { "Normal", "Cancel", "Disconnect", "InvalidControl", "OutsideExecutable", "DuplicateEnvironment", "LedgerConflict", "HostCrash", "InvalidUtf8", "Oversize", "DuplicateOpenField", "OccupiedLease", "ExistingProfile", "UnreadResult" })
        {
            var lease = Directory.CreateDirectory(Path.Combine(root, mode)).FullName;
            var id = Guid.NewGuid().ToString("N");
            if (mode == "OccupiedLease") File.WriteAllText(Path.Combine(lease, "preserve.txt"), "owned-existing-content", new UTF8Encoding(false));
            AppContainerProcess? existing = null;
            if (mode == "ExistingProfile")
            {
                File.WriteAllText(Path.Combine(root, "existing-profile-owner.json"), JsonSerializer.Serialize(new { profileName = "CodexImSuite.Execution." + id }), new UTF8Encoding(false));
                existing = AppContainerProcess.Create("CodexImSuite.Execution." + id);
            }
            var start = new ProcessStartInfo(Environment.ProcessPath!)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardInputEncoding = new UTF8Encoding(false, true),
                StandardOutputEncoding = new UTF8Encoding(false, true),
                StandardErrorEncoding = new UTF8Encoding(false, true),
            };
            // The fixture is itself invoked through dotnet, as is the production CLI.
            start.ArgumentList.Add(hostDll);
            using var host = Process.Start(start)!;
            var errorOutput = host.StandardError.ReadToEndAsync();
            JsonElement? final = null;
            bool passed = false, observedRunning = false;
            string? failure = null, ownedExecutable = null;
            Process? descendant = null;
            int? crashProfileDelete = null;
            try
            {
                var open = JsonSerializer.Serialize(new
                {
                    protocol = IsolatedHostSession.Protocol,
                    type = "open",
                    requestId = id,
                    leaseDirectory = lease,
                    maxActiveProcesses = 4,
                    maxCommittedBytes = 1024UL * 1024 * 1024
                });
                if (mode == "InvalidUtf8")
                {
                    await host.StandardInput.BaseStream.WriteAsync(new byte[] { 0xc3, 0x28, 10 });
                    await host.StandardInput.BaseStream.FlushAsync();
                }
                else if (mode == "Oversize")
                {
                    try
                    {
                        await host.StandardInput.WriteLineAsync(new string('x', 1024 * 1024 + 1)).WaitAsync(TimeSpan.FromSeconds(8));
                        await host.StandardInput.FlushAsync();
                    }
                    catch (IOException) { /* The bounded reader may already have rejected and closed its input. */ }
                }
                else await Send(host, mode == "DuplicateOpenField" ? open[..^1] + ",\"type\":\"open\"}" : open);
                var first = await Receive(host);
                if (mode is "InvalidUtf8" or "Oversize" or "DuplicateOpenField" or "OccupiedLease" or "ExistingProfile")
                {
                    final = first;
                    passed = first.GetProperty("type").GetString() == "result"
                        && first.GetProperty("failureCode").GetString() == (mode == "ExistingProfile" ? "create_profile" : "invalid_request")
                        && !first.GetProperty("profileCreated").GetBoolean();
                    if (mode == "ExistingProfile")
                    {
                        var ledger = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(Path.Combine(lease, "profile-owner.json")));
                        passed &= !ledger.GetProperty("profileCreated").GetBoolean() && !ledger.GetProperty("profileDeleted").GetBoolean();
                        // The refused host must leave the original profile usable.
                        var existingWork = Directory.CreateDirectory(Path.Combine(root, "existing-work")).FullName;
                        Program.Grant(bin, existing!.PackageSid, FileSystemRights.ReadAndExecute);
                        Program.Grant(existingWork, existing.PackageSid, FileSystemRights.Modify);
                        var env = new Dictionary<string, string>
                        {
                            ["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                            ["HOME"] = existingWork,
                            ["TEMP"] = existingWork,
                            ["TMP"] = existingWork,
                            ["USERPROFILE"] = existingWork,
                            ["APPDATA"] = existingWork,
                            ["LOCALAPPDATA"] = existingWork,
                        };
                        var retained = await RedirectedProcessRunner.RunAsync(existing, original, new[] { "-e", "console.log('retained')" }, existingWork, env, 5000, 1024);
                        passed &= retained.FailureCode == null && retained.Stdout.Trim() == "retained";
                    }
                    else passed &= !File.Exists(Path.Combine(lease, "profile-owner.json"));
                    if (mode == "OccupiedLease") passed &= File.ReadAllText(Path.Combine(lease, "preserve.txt")) == "owned-existing-content";
                }
                else
                {
                    if (first.GetProperty("type").GetString() != "ready" || first.GetProperty("requestId").GetString() != id) throw new Exception("host_not_ready");
                    var ledgerPath = Path.Combine(lease, "profile-owner.json");
                    var prepared = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(ledgerPath));
                    if (prepared.GetProperty("phase").GetString() != "prepared" || !prepared.GetProperty("profileCreated").GetBoolean()) throw new Exception("ownership_not_durable_before_ready");
                    var projection = Path.Combine(lease, "projection");
                    if (first.GetProperty("projectionDirectory").GetString() != projection) throw new Exception("projection_mismatch");
                    var executableDirectory = Directory.CreateDirectory(Path.Combine(projection, "bin")).FullName;
                    var work = Directory.CreateDirectory(Path.Combine(projection, "work")).FullName;
                    ownedExecutable = Path.Combine(executableDirectory, "node.exe"); File.Copy(original, ownedExecutable);
                    var sid = new SecurityIdentifier(first.GetProperty("packageSid").GetString()!);
                    Program.Grant(executableDirectory, sid, FileSystemRights.ReadAndExecute);
                    Program.Grant(work, sid, FileSystemRights.Modify);
                    var script = mode switch
                    {
                        "UnreadResult" => "process.stdout.write('x'.repeat(100000));",
                        "Cancel" or "Disconnect" or "InvalidControl" => "require('node:fs').writeFileSync('ready.txt','ready');setInterval(()=>{},1000);",
                        "HostCrash" => "const fs=require('node:fs');const c=require('node:child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,stdio:'inherit',windowsHide:true});c.once('spawn',()=>{c.unref();fs.writeFileSync('ready.txt',String(c.pid));});setInterval(()=>{},1000);",
                        _ => "const fs=require('node:fs');console.log(JSON.stringify({stdinClosed:fs.readFileSync(0).length===0,unicode:process.env.CTI_PROOF_UNICODE,args:process.argv.slice(1)}));console.error('\\u8fb9\\u754c');",
                    };
                    var environment = new Dictionary<string, string>
                    {
                        ["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                        ["HOME"] = work,
                        ["TEMP"] = work,
                        ["TMP"] = work,
                        ["CTI_PROOF_UNICODE"] = "\u4e2d\u6587",
                        ["USERPROFILE"] = work,
                        ["APPDATA"] = work,
                        ["LOCALAPPDATA"] = work,
                    };
                    if (mode == "DuplicateEnvironment") environment["home"] = work;
                    if (mode == "LedgerConflict") File.WriteAllText(ledgerPath, "{\"preserve\":true}", new UTF8Encoding(false));
                    var args = new[] { "-e", script, "", "space value", "\u4e2d\u6587" };
                    await Send(host, JsonSerializer.Serialize(new
                    {
                        protocol = IsolatedHostSession.Protocol,
                        type = "run",
                        requestId = id,
                        executable = mode == "OutsideExecutable" ? original : ownedExecutable,
                        arguments = args,
                        workingDirectory = work,
                        environment,
                        timeoutMs = 10000,
                        maxOutputBytes = mode == "UnreadResult" ? 262144 : 16384
                    }));
                    if (mode is "Cancel" or "Disconnect" or "InvalidControl" or "HostCrash")
                    {
                        var clock = Stopwatch.StartNew();
                        while (!File.Exists(Path.Combine(work, "ready.txt")) && !host.HasExited && clock.Elapsed < TimeSpan.FromSeconds(5)) await Task.Delay(10);
                        observedRunning = File.Exists(Path.Combine(work, "ready.txt"));
                        if (!observedRunning)
                        {
                            if (host.HasExited) final = await Receive(host);
                            throw new Exception("command_not_observed_running");
                        }
                        if (mode == "Disconnect") host.StandardInput.Close();
                        else if (mode == "HostCrash")
                        {
                            var pid = int.Parse(File.ReadAllText(Path.Combine(work, "ready.txt")));
                            descendant = Process.GetProcessById(pid); _ = descendant.Handle;
                            host.Kill(); await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
                            passed = descendant.WaitForExit(5000);
                            var owned = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(ledgerPath));
                            if (owned.GetProperty("requestId").GetString() != id || !owned.GetProperty("profileCreated").GetBoolean()
                                || owned.GetProperty("profileName").GetString() != "CodexImSuite.Execution." + id) throw new Exception("crash_ownership_mismatch");
                            crashProfileDelete = Program.DeleteAppContainerProfile("CodexImSuite.Execution." + id);
                            passed &= crashProfileDelete == 0;
                        }
                        else await Send(host, JsonSerializer.Serialize(new { protocol = IsolatedHostSession.Protocol, type = "cancel", requestId = mode == "InvalidControl" ? Guid.NewGuid().ToString("N") : id }));
                    }
                    if (mode == "UnreadResult")
                    {
                        // Keep stdout open without consuming the terminal frame.
                        // The Host must finish cleanup and leave with a transport failure.
                        await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(9));
                        var ledger = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(ledgerPath));
                        passed = host.ExitCode == 2 && ledger.GetProperty("phase").GetString() == "terminal"
                            && ledger.GetProperty("profileDeleted").GetBoolean();
                    }
                    else if (mode != "HostCrash")
                    {
                        final = await Receive(host);
                        var expected = mode switch
                        {
                            "Cancel" => "cancelled",
                            "Disconnect" => "parent_disconnected",
                            "InvalidControl" => "invalid_control",
                            "OutsideExecutable" or "DuplicateEnvironment" => "invalid_request",
                            "LedgerConflict" => "ledger_write_failed",
                            _ => null,
                        };
                        passed = final.Value.GetProperty("failureCode").GetString() == expected && final.Value.GetProperty("profileDeleted").GetBoolean()
                            && final.Value.GetProperty("cleanupConfirmed").GetBoolean();
                        if (mode == "Normal")
                        {
                            var observed = JsonSerializer.Deserialize<JsonElement>(final.Value.GetProperty("stdout").GetString()!);
                            passed &= final.Value.GetProperty("exitCode").GetInt32() == 0 && observed.GetProperty("stdinClosed").GetBoolean()
                                && observed.GetProperty("unicode").GetString() == "\u4e2d\u6587"
                                && observed.GetProperty("args").EnumerateArray().Select(value => value.GetString()).SequenceEqual(args.Skip(2))
                                && final.Value.GetProperty("stderr").GetString() == "\u8fb9\u754c\n";
                        }
                        else passed &= final.Value.GetProperty("stdout").GetString() == "" && final.Value.GetProperty("stderr").GetString() == "";
                        var ledger = JsonSerializer.Deserialize<JsonElement>(File.ReadAllBytes(ledgerPath));
                        passed &= mode == "LedgerConflict" ? ledger.GetProperty("preserve").GetBoolean()
                            : ledger.GetProperty("phase").GetString() == "terminal" && ledger.GetProperty("profileDeleted").GetBoolean();
                    }
                }
                await host.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(10));
                passed &= (await errorOutput).Length == 0 && (mode == "HostCrash" || host.ExitCode == (mode == "Normal" ? 0 : mode == "UnreadResult" ? 2 : 1));
            }
            catch (Exception ex) { failure = ex.Message; passed = false; }
            finally
            {
                if (!host.HasExited) { host.Kill(); await host.WaitForExitAsync(); }
                descendant?.Dispose();
                existing?.Dispose();
                if (existing != null) passed &= existing.ProfileDeleteHresult == 0;
                // Preserve unknown bytes or redirected paths for investigation.
                for (var attempt = 0; ownedExecutable != null && File.Exists(ownedExecutable); attempt++)
                {
                    try
                    {
                        for (var directory = new FileInfo(ownedExecutable).Directory; directory != null; directory = directory.Parent)
                            if ((directory.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("owned_executable_redirected");
                        if ((File.GetAttributes(ownedExecutable) & FileAttributes.ReparsePoint) != 0
                            || !SHA256.HashData(File.ReadAllBytes(ownedExecutable)).SequenceEqual(nodeHash)) throw new InvalidDataException("owned_executable_changed");
                        File.Delete(ownedExecutable);
                    }
                    catch (IOException) when (attempt < 20) { await Task.Delay(50); }
                    catch (Exception ex) when (ex is IOException or InvalidDataException or UnauthorizedAccessException)
                    { passed = false; failure ??= "owned_executable_cleanup_failed"; break; }
                }
            }
            allPassed &= passed;
            cases.Add(new { mode, passed, failure, observedRunning, final, crashProfileDelete });
        }
        var tokenCase = await VerifySessionTokenAsync(Path.Combine(root, "SessionCancellation"), original, nodeHash);
        allPassed &= tokenCase.Passed; cases.Add(tokenCase.Receipt);
        var receipt = new { mode = "native-host", passed = allPassed, results = cases, productionExecutorIntegrated = false };
        var text = JsonSerializer.Serialize(receipt, new JsonSerializerOptions { WriteIndented = true });
        File.WriteAllText(Path.Combine(root, "receipt.json"), text, new UTF8Encoding(false));
        Console.WriteLine(text); return allPassed ? 0 : 1;
    }

    private static async Task Send(Process process, string value)
    { await process.StandardInput.WriteLineAsync(value); await process.StandardInput.FlushAsync(); }
    private static async Task<JsonElement> Receive(Process process)
    {
        var line = await process.StandardOutput.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(12));
        if (line == null) throw new Exception("missing_host_receipt");
        using var document = JsonDocument.Parse(line); return document.RootElement.Clone();
    }

    private static async Task<(bool Passed, object Receipt)> VerifySessionTokenAsync(string lease, string node, byte[] nodeHash)
    {
        Directory.CreateDirectory(lease);
        var name = "cti-native-host-proof-" + Guid.NewGuid().ToString("N");
        using var server = new NamedPipeServerStream(name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
        using var client = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        using var cancellation = new CancellationTokenSource();
        var connected = server.WaitForConnectionAsync();
        await client.ConnectAsync(5000); await connected;
        using var writer = new StreamWriter(client, new UTF8Encoding(false, true), 1024, leaveOpen: true) { AutoFlush = true };
        using var reader = new StreamReader(client, new UTF8Encoding(false, true), false, 1024, leaveOpen: true);
        var session = IsolatedHostSession.RunAsync(server, server, cancellation.Token);
        var id = Guid.NewGuid().ToString("N");
        JsonElement? final = null;
        Process? command = null;
        string? executable = null, failure = null;
        bool passed = false, observedRunning = false;
        async Task<JsonElement> ReadFrame()
        {
            using var document = JsonDocument.Parse((await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(10)))!);
            return document.RootElement.Clone();
        }
        try
        {
            await writer.WriteLineAsync(JsonSerializer.Serialize(new
            {
                protocol = IsolatedHostSession.Protocol,
                type = "open",
                requestId = id,
                leaseDirectory = lease,
                maxActiveProcesses = 4,
                maxCommittedBytes = 1024UL * 1024 * 1024
            }));
            var ready = await ReadFrame();
            var sid = new SecurityIdentifier(ready.GetProperty("packageSid").GetString()!);
            var bin = Directory.CreateDirectory(Path.Combine(lease, "projection", "bin")).FullName;
            var work = Directory.CreateDirectory(Path.Combine(lease, "projection", "work")).FullName;
            executable = Path.Combine(bin, "node.exe"); File.Copy(node, executable);
            Program.Grant(bin, sid, FileSystemRights.ReadAndExecute); Program.Grant(work, sid, FileSystemRights.Modify);
            var environment = new Dictionary<string, string>
            {
                ["SystemRoot"] = Environment.GetFolderPath(Environment.SpecialFolder.Windows),
                ["HOME"] = work,
                ["USERPROFILE"] = work,
                ["APPDATA"] = work,
                ["LOCALAPPDATA"] = work,
                ["TEMP"] = work,
                ["TMP"] = work
            };
            await writer.WriteLineAsync(JsonSerializer.Serialize(new
            {
                protocol = IsolatedHostSession.Protocol,
                type = "run",
                requestId = id,
                executable,
                workingDirectory = work,
                environment,
                timeoutMs = 10000,
                maxOutputBytes = 4096,
                arguments = new[] { "-e", "require('node:fs').writeFileSync('ready.txt',String(process.pid));setInterval(()=>{},1000);" }
            }));
            var clock = Stopwatch.StartNew();
            while (!File.Exists(Path.Combine(work, "ready.txt")) && !session.IsCompleted && clock.Elapsed < TimeSpan.FromSeconds(5)) await Task.Delay(10);
            observedRunning = File.Exists(Path.Combine(work, "ready.txt"));
            if (!observedRunning) throw new Exception("token_cancel_command_not_running");
            command = Process.GetProcessById(int.Parse(File.ReadAllText(Path.Combine(work, "ready.txt")))); _ = command.Handle;
            cancellation.Cancel();
            final = await ReadFrame();
            passed = await session.WaitAsync(TimeSpan.FromSeconds(10)) == 1 && command.WaitForExit(0)
                && final.Value.GetProperty("failureCode").GetString() == "cancelled"
                && final.Value.GetProperty("cleanupConfirmed").GetBoolean() && final.Value.GetProperty("profileDeleted").GetBoolean()
                && final.Value.GetProperty("stdout").GetString() == "" && final.Value.GetProperty("stderr").GetString() == "";
        }
        catch (Exception ex) { failure = ex.Message; }
        finally
        {
            cancellation.Cancel();
            try { await session.WaitAsync(TimeSpan.FromSeconds(10)); }
            catch (Exception) { failure ??= "token_session_cleanup_failed"; passed = false; }
            command?.Dispose();
            if (executable != null)
            {
                for (var attempt = 0; File.Exists(executable); attempt++)
                {
                    try
                    {
                        for (var directory = new FileInfo(executable).Directory; directory != null; directory = directory.Parent)
                            if ((directory.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
                        if ((File.GetAttributes(executable) & FileAttributes.ReparsePoint) != 0
                            || !SHA256.HashData(File.ReadAllBytes(executable)).SequenceEqual(nodeHash)) throw new InvalidDataException();
                        File.Delete(executable);
                    }
                    catch (IOException) when (attempt < 20) { await Task.Delay(50); }
                    catch (Exception) { failure ??= "token_executable_cleanup_failed"; passed = false; break; }
                }
            }
        }
        return (passed, new { mode = "SessionCancellation", passed, failure, observedRunning, final });
    }
}
