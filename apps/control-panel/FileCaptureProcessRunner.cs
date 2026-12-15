using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace ClaudeToImControlPanel;

internal readonly record struct CapturedProcessResult(int ExitCode, string Stdout, string Stderr);

/// <summary>
/// Captures command output in files so a detached service cannot keep an anonymous
/// pipe open and turn a completed launcher into a timeout. Only the command's OS
/// process handle is waited; inherited file handles do not affect that wait.
/// </summary>
internal static class FileCaptureProcessRunner
{
    public static async Task<CapturedProcessResult> RunAsync(
        string fileName,
        string arguments,
        string workingDirectory,
        IReadOnlyDictionary<string, string?>? environment = null,
        int timeoutMs = 30000,
        bool preserveManagedChildrenOnTimeout = false,
        bool inheritEnvironment = true)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(timeoutMs);
        if (fileName.Contains('"')) throw new ArgumentException("An executable path cannot contain quotes.", nameof(fileName));

        var captureDirectory = Path.Combine(Path.GetTempPath(), $"codex-im-suite-process-{Guid.NewGuid():N}");
        Directory.CreateDirectory(captureDirectory);
        var stdoutPath = Path.Combine(captureDirectory, "stdout.log");
        var stderrPath = Path.Combine(captureDirectory, "stderr.log");
        try
        {
            using var stdout = OpenInheritableFile(stdoutPath, GenericWrite, CreateAlways);
            using var stderr = OpenInheritableFile(stderrPath, GenericWrite, CreateAlways);
            using var stdin = OpenInheritableFile("NUL", GenericRead, OpenExisting);
            using var attributes = new InheritedHandleList(stdin, stdout, stderr);
            var startup = new StartupInfoEx
            {
                StartupInfo = new StartupInfo
                {
                    Size = Marshal.SizeOf<StartupInfoEx>(),
                    Flags = StartfUseStdHandles,
                    StandardInput = stdin.DangerousGetHandle(),
                    StandardOutput = stdout.DangerousGetHandle(),
                    StandardError = stderr.DangerousGetHandle(),
                },
                AttributeList = attributes.Pointer,
            };
            var environmentBlock = BuildEnvironmentBlock(environment, inheritEnvironment);
            ProcessInformation created;
            try
            {
                var commandLine = new StringBuilder($"\"{fileName}\" {arguments}");
                var directory = Directory.Exists(workingDirectory)
                    ? workingDirectory
                    : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                if (!CreateProcess(null, commandLine, IntPtr.Zero, IntPtr.Zero, true,
                        CreateNoWindow | CreateUnicodeEnvironment | ExtendedStartupInfoPresent,
                        environmentBlock, directory, ref startup, out created))
                {
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                }
            }
            finally
            {
                if (environmentBlock != IntPtr.Zero) Marshal.FreeHGlobal(environmentBlock);
            }

            CloseHandle(created.Thread);
            using var processHandle = new SafeProcessHandle(created.Process, ownsHandle: true);
            var wait = await Task.Run(() => WaitForSingleObject(processHandle, (uint)timeoutMs));
            var timedOut = wait == WaitTimeout;
            if (timedOut)
            {
                try
                {
                    using var command = Process.GetProcessById((int)created.ProcessId);
                    command.Kill(entireProcessTree: !preserveManagedChildrenOnTimeout);
                }
                catch (ArgumentException) { /* The command exited at the timeout boundary. */ }
                catch (InvalidOperationException) { /* The command has already exited. */ }
                catch (Win32Exception)
                {
                    // Keep the direct process handle as a PID-reuse-safe cleanup fallback.
                    TerminateProcess(processHandle, unchecked((uint)-1));
                }
                await Task.Run(() => WaitForSingleObject(processHandle, 5000));
            }
            else if (wait != WaitObject0)
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }

            var output = await ReadSnapshotAsync(stdoutPath);
            var error = await ReadSnapshotAsync(stderrPath);
            if (timedOut)
            {
                return new CapturedProcessResult(-1, output, error + $"Timeout after {timeoutMs} ms.");
            }
            if (!GetExitCodeProcess(processHandle, out var exitCode))
            {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            return new CapturedProcessResult(unchecked((int)exitCode), output, error);
        }
        finally
        {
            // The two known files are the only contents created here. A detached
            // process may still hold a file handle, so cleanup must never kill it.
            TryDeleteFile(stdoutPath);
            TryDeleteFile(stderrPath);
            try { Directory.Delete(captureDirectory, recursive: false); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    private static async Task<string> ReadSnapshotAsync(string path)
    {
        await using var input = new FileStream(path, FileMode.Open, FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete, 65536, FileOptions.Asynchronous);
        // Read only bytes present when the command exits, even if a background
        // process continues writing to the inherited output file afterward.
        var remaining = input.Length;
        using var snapshot = new MemoryStream();
        var buffer = new byte[65536];
        while (remaining > 0)
        {
            var read = await input.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, remaining)));
            if (read == 0) break;
            await snapshot.WriteAsync(buffer.AsMemory(0, read));
            remaining -= read;
        }
        snapshot.Position = 0;
        using var reader = new StreamReader(snapshot, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        return await reader.ReadToEndAsync();
    }

    private static SafeFileHandle OpenInheritableFile(string path, uint access, uint disposition)
    {
        var security = new SecurityAttributes { Length = Marshal.SizeOf<SecurityAttributes>(), InheritHandle = true };
        var file = CreateFile(path, access, 1 | 2 | 4, ref security, disposition, 0x80, IntPtr.Zero);
        if (!file.IsInvalid) return file;
        var error = Marshal.GetLastWin32Error();
        file.Dispose();
        throw new Win32Exception(error);
    }

    private static IntPtr BuildEnvironmentBlock(IReadOnlyDictionary<string, string?>? overrides, bool inheritEnvironment)
    {
        if (overrides is null && inheritEnvironment) return IntPtr.Zero;
        var values = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (inheritEnvironment)
            foreach (System.Collections.DictionaryEntry entry in Environment.GetEnvironmentVariables())
                values[(string)entry.Key] = entry.Value?.ToString() ?? "";
        if (overrides != null)
            foreach (var entry in overrides) values[entry.Key] = entry.Value ?? "";
        return Marshal.StringToHGlobalUni(string.Join('\0', values.Select(entry => $"{entry.Key}={entry.Value}")) + "\0\0");
    }

    private static void TryDeleteFile(string path)
    {
        try { File.Delete(path); }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
    }

    private sealed class InheritedHandleList : IDisposable
    {
        private IntPtr _values;
        private bool _initialized;
        public IntPtr Pointer { get; private set; }

        public InheritedHandleList(params SafeFileHandle[] handles)
        {
            var size = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            Pointer = Marshal.AllocHGlobal(size);
            try
            {
                if (!InitializeProcThreadAttributeList(Pointer, 1, 0, ref size))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
                _initialized = true;
                _values = Marshal.AllocHGlobal(IntPtr.Size * handles.Length);
                for (var index = 0; index < handles.Length; index++)
                    Marshal.WriteIntPtr(_values, index * IntPtr.Size, handles[index].DangerousGetHandle());
                if (!UpdateProcThreadAttribute(Pointer, 0, (IntPtr)0x00020002, _values,
                        (IntPtr)(IntPtr.Size * handles.Length), IntPtr.Zero, IntPtr.Zero))
                    throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            catch
            {
                Dispose();
                throw;
            }
        }

        public void Dispose()
        {
            if (Pointer != IntPtr.Zero)
            {
                if (_initialized) DeleteProcThreadAttributeList(Pointer);
                Marshal.FreeHGlobal(Pointer);
                Pointer = IntPtr.Zero;
                _initialized = false;
            }
            if (_values != IntPtr.Zero)
            {
                Marshal.FreeHGlobal(_values);
                _values = IntPtr.Zero;
            }
        }
    }

    private const uint GenericRead = 0x80000000, GenericWrite = 0x40000000;
    private const uint CreateAlways = 2, OpenExisting = 3;
    private const uint CreateNoWindow = 0x08000000, CreateUnicodeEnvironment = 0x400, ExtendedStartupInfoPresent = 0x80000;
    private const uint StartfUseStdHandles = 0x100, WaitObject0 = 0, WaitTimeout = 258;

    [StructLayout(LayoutKind.Sequential)]
    private struct SecurityAttributes
    {
        public int Length;
        public IntPtr SecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool InheritHandle;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct StartupInfo
    {
        public int Size;
        public string? Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public short ShowWindow, Reserved2Size;
        public IntPtr Reserved2, StandardInput, StandardOutput, StandardError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StartupInfoEx
    {
        public StartupInfo StartupInfo;
        public IntPtr AttributeList;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessInformation
    {
        public IntPtr Process, Thread;
        public uint ProcessId, ThreadId;
    }

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint shareMode, ref SecurityAttributes security, uint creationDisposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", EntryPoint = "CreateProcessW", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcess(string? applicationName, StringBuilder commandLine, IntPtr processAttributes, IntPtr threadAttributes, [MarshalAs(UnmanagedType.Bool)] bool inheritHandles, uint creationFlags, IntPtr environment, string workingDirectory, ref StartupInfoEx startupInfo, out ProcessInformation processInformation);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(SafeProcessHandle handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetExitCodeProcess(SafeProcessHandle process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TerminateProcess(SafeProcessHandle process, uint exitCode);
    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previousValue, IntPtr returnSize);
    [DllImport("kernel32.dll")]
    private static extern void DeleteProcThreadAttributeList(IntPtr list);
}
