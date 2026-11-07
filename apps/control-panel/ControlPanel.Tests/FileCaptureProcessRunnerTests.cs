using System.Diagnostics;
using System.Text;
using ClaudeToImControlPanel;
using Xunit;

namespace ControlPanel.Tests;

public sealed class FileCaptureProcessRunnerTests
{
    [Fact]
    public async Task FileCapture_ReturnsActualLauncherExitWhileBackgroundChildHoldsInheritedOutput()
    {
        using var fixture = new ProcessFixture();
        var stopwatch = Stopwatch.StartNew();
        var result = await FileCaptureProcessRunner.RunAsync(
            "powershell.exe", Encode(fixture.LauncherScript(waitAtEnd: false)), fixture.Root,
            fixture.Environment, timeoutMs: 10000, preserveManagedChildrenOnTimeout: true);

        Assert.Equal(7, result.ExitCode);
        Assert.Contains("launcher-stdout", result.Stdout);
        Assert.Contains("child-stdout", result.Stdout);
        Assert.Contains("launcher-stderr", result.Stderr);
        Assert.Contains("child-stderr", result.Stderr);
        Assert.Contains("恢复", result.Stdout);
        Assert.Contains(fixture.Root, result.Stdout);
        Assert.True(stopwatch.Elapsed < TimeSpan.FromSeconds(8), "命令已退出时不能继续等待后台进程的输出句柄。 ");
        Assert.True(fixture.ChildIsAlive, "已启动的后台服务必须保持运行。 ");
    }

    [Fact]
    public async Task AnonymousPipeFixture_ReproducesWaitForExitAsyncDrainAfterLauncherExit()
    {
        using var fixture = new ProcessFixture();
        using var launcher = new Process
        {
            StartInfo = new ProcessStartInfo(PowerShellPath, Encode(fixture.LauncherScript(waitAtEnd: false)))
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                WorkingDirectory = fixture.Root,
            },
        };
        foreach (var pair in fixture.Environment) launcher.StartInfo.Environment[pair.Key] = pair.Value;
        launcher.OutputDataReceived += (_, _) => { };
        launcher.ErrorDataReceived += (_, _) => { };
        launcher.Start();
        launcher.BeginOutputReadLine();
        launcher.BeginErrorReadLine();
        try
        {
            Assert.True(launcher.WaitForExit(10000), "真实命令进程应已结束。 ");
            Assert.True(fixture.ChildIsAlive);
            using var timeout = new CancellationTokenSource(300);
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => launcher.WaitForExitAsync(timeout.Token));
        }
        finally
        {
            fixture.StopProcesses();
            launcher.CancelOutputRead();
            launcher.CancelErrorRead();
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Timeout_ReturnsFailureAndAppliesManagedChildCleanupPolicy(bool preserveManagedChildren)
    {
        using var fixture = new ProcessFixture();
        var stopwatch = Stopwatch.StartNew();
        var result = await FileCaptureProcessRunner.RunAsync(
            PowerShellPath, Encode(fixture.LauncherScript(waitAtEnd: true)), fixture.Root,
            fixture.Environment, timeoutMs: 4000, preserveManagedChildrenOnTimeout: preserveManagedChildren);

        Assert.Equal(-1, result.ExitCode);
        Assert.Contains("Timeout after 4000 ms.", result.Stderr);
        Assert.Contains("launcher-stdout", result.Stdout);
        Assert.False(await IsProcessAliveAfterAsync(fixture.ParentPid, TimeSpan.FromSeconds(3)), "超时时必须清理命令根进程。 ");
        var childAlive = await IsProcessAliveAfterAsync(fixture.ChildPid, TimeSpan.FromSeconds(3));
        Assert.Equal(preserveManagedChildren, childAlive);
        Assert.True(stopwatch.Elapsed < TimeSpan.FromSeconds(12), "输出句柄不能让超时清理继续阻塞。 ");
    }

    private static string PowerShellPath => Path.Combine(
        System.Environment.GetFolderPath(System.Environment.SpecialFolder.System),
        "WindowsPowerShell", "v1.0", "powershell.exe");

    private static string Encode(string script)
        => "-NoLogo -NoProfile -ExecutionPolicy Bypass -EncodedCommand "
            + Convert.ToBase64String(Encoding.Unicode.GetBytes(script));

    private const string Utf8Setup = """
        $utf8 = [System.Text.UTF8Encoding]::new($false)
        $OutputEncoding = $utf8
        [Console]::InputEncoding = $utf8
        [Console]::OutputEncoding = $utf8
        """;

    private static bool IsAlive(int pid)
    {
        try
        {
            using var process = Process.GetProcessById(pid);
            return !process.HasExited;
        }
        catch (ArgumentException) { return false; }
    }

    private static async Task<bool> IsProcessAliveAfterAsync(int pid, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            if (!IsAlive(pid)) return false;
            await Task.Delay(30);
        }
        return IsAlive(pid);
    }

    private sealed class ProcessFixture : IDisposable
    {
        public string Root { get; } = Path.Combine(Path.GetTempPath(), $"cti process test {Guid.NewGuid():N}");
        public Dictionary<string, string?> Environment { get; }
        private string ParentPidPath => Path.Combine(Root, "parent.pid");
        private string ChildPidPath => Path.Combine(Root, "child.pid");
        public int ParentPid => ReadPid(ParentPidPath);
        public int ChildPid => ReadPid(ChildPidPath);
        public bool ChildIsAlive => IsAlive(ChildPid);

        public ProcessFixture()
        {
            Directory.CreateDirectory(Root);
            var child = Utf8Setup + "\n" + """
                [Console]::Out.WriteLine('child-stdout')
                [Console]::Error.WriteLine('child-stderr')
                [System.IO.File]::WriteAllText($env:CTI_TEST_CHILD_PID, [string]$PID, $utf8)
                Start-Sleep -Seconds 30
                """;
            Environment = new Dictionary<string, string?>
            {
                ["CTI_TEST_PARENT_PID"] = ParentPidPath,
                ["CTI_TEST_CHILD_PID"] = ChildPidPath,
                ["CTI_TEST_CHILD_EXE"] = PowerShellPath,
                ["CTI_TEST_CHILD_ARGS"] = Encode(child),
                ["CTI_TEST_UNICODE"] = "恢复",
            };
        }

        public string LauncherScript(bool waitAtEnd)
            => Utf8Setup + "\n" + """
                [System.IO.File]::WriteAllText($env:CTI_TEST_PARENT_PID, [string]$PID, $utf8)
                $child = Start-Process -FilePath $env:CTI_TEST_CHILD_EXE -ArgumentList $env:CTI_TEST_CHILD_ARGS -NoNewWindow -PassThru
                $deadline = [DateTime]::UtcNow.AddSeconds(5)
                while (-not [System.IO.File]::Exists($env:CTI_TEST_CHILD_PID) -and [DateTime]::UtcNow -lt $deadline) {
                    Start-Sleep -Milliseconds 10
                }
                [Console]::Out.WriteLine('launcher-stdout')
                [Console]::Out.WriteLine([System.IO.Directory]::GetCurrentDirectory())
                [Console]::Out.WriteLine($env:CTI_TEST_UNICODE)
                [Console]::Error.WriteLine('launcher-stderr')
                """ + (waitAtEnd ? "\nStart-Sleep -Seconds 30" : "\nexit 7");

        private static int ReadPid(string path)
            => int.Parse(File.ReadAllText(path, Encoding.UTF8));

        public void StopProcesses()
        {
            foreach (var path in new[] { ParentPidPath, ChildPidPath })
            {
                if (!File.Exists(path)) continue;
                try
                {
                    using var process = Process.GetProcessById(ReadPid(path));
                    if (!process.HasExited) process.Kill(entireProcessTree: true);
                    process.WaitForExit(3000);
                }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
            }
        }

        public void Dispose()
        {
            StopProcesses();
            foreach (var path in new[] { ParentPidPath, ChildPidPath })
                if (File.Exists(path)) File.Delete(path);
            Directory.Delete(Root, recursive: false);
        }
    }
}
