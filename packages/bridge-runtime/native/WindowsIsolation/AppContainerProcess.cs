using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed class WindowsIsolationException : Exception
{
    public string Code { get; }
    public int NativeCode { get; }
    internal WindowsIsolationException(string code, int nativeCode = 0) : base($"windows_isolation_{code}:{nativeCode}")
    { Code = code; NativeCode = nativeCode; }
}

public sealed record AppContainerResourceLimits(uint MaxActiveProcesses = 32, ulong MaxCommittedBytes = 1024UL * 1024 * 1024);

/// <summary>
/// Native process boundary only. The owner must durably record the new profile
/// name before Create, grant access only to owned projections, and validate all
/// source paths. This primitive never changes filesystem ACLs or supplies a host
/// fallback. Network capabilities and breakaway are deliberately absent.
/// </summary>
public sealed class AppContainerProcess : IDisposable
{
    private readonly object gate = new();
    private IntPtr sid;
    private KernelHandle? job;
    private KernelHandle? process;
    private bool disposed;
    private bool terminationRequested;
    public string ProfileName { get; }
    public uint ProcessId { get; private set; }
    public int? ProfileDeleteHresult { get; private set; }
    public AppContainerResourceLimits AppliedResourceLimits { get; }
    public SecurityIdentifier PackageSid
    {
        get { lock (gate) { ThrowIfDisposed(); return new SecurityIdentifier(sid); } }
    }

    private AppContainerProcess(string name, IntPtr packageSid, KernelHandle jobHandle, AppContainerResourceLimits applied)
    { ProfileName = name; sid = packageSid; job = jobHandle; AppliedResourceLimits = applied; }

    public static AppContainerProcess Create(string ownedProfileName, AppContainerResourceLimits? resourceLimits = null)
    {
        if (!OperatingSystem.IsWindows() || !Environment.Is64BitProcess)
            throw new WindowsIsolationException("unsupported_platform");
        resourceLimits ??= new();
        if (resourceLimits.MaxActiveProcesses < 1 || resourceLimits.MaxActiveProcesses > 32
            || resourceLimits.MaxCommittedBytes < 64UL * 1024 * 1024 || resourceLimits.MaxCommittedBytes > 4UL * 1024 * 1024 * 1024)
            throw new WindowsIsolationException("invalid_resource_limits");
        var prefix = ownedProfileName.StartsWith("CodexImSuite.Proof.", StringComparison.Ordinal)
            ? "CodexImSuite.Proof." : "CodexImSuite.Execution.";
        if (!ownedProfileName.StartsWith(prefix, StringComparison.Ordinal)
            || !Guid.TryParseExact(ownedProfileName[prefix.Length..], "N", out _))
            throw new WindowsIsolationException("invalid_profile_name");
        var result = Native.CreateAppContainerProfile(ownedProfileName, ownedProfileName,
            "Codex suite isolated process", IntPtr.Zero, 0, out var packageSid);
        // Never derive/reuse a profile after ERROR_ALREADY_EXISTS. Its ownership
        // and loopback exemptions have not been established by this instance.
        if (result < 0) throw new WindowsIsolationException("create_profile", result);
        KernelHandle? jobHandle = null;
        try
        {
            jobHandle = CreateJob(resourceLimits);
            return new AppContainerProcess(ownedProfileName, packageSid, jobHandle, resourceLimits);
        }
        catch
        {
            jobHandle?.Dispose();
            Native.FreeSid(packageSid);
            var cleanup = Native.DeleteAppContainerProfile(ownedProfileName);
            if (cleanup < 0) throw new WindowsIsolationException("profile_cleanup_failed", cleanup);
            throw;
        }
    }

    private static KernelHandle CreateJob(AppContainerResourceLimits resourceLimits)
    {
        var handle = new KernelHandle(Native.CreateJobObjectW(IntPtr.Zero, null));
        try
        {
            Check(!handle.IsInvalid, "create_job");
            var limits = new Native.ExtendedLimits
            {
                Basic = new Native.BasicLimits { LimitFlags = 0x2208, ActiveProcessLimit = resourceLimits.MaxActiveProcesses },
                JobMemoryLimit = checked((nuint)resourceLimits.MaxCommittedBytes),
            };
            Check(Native.SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf<Native.ExtendedLimits>()), "job_limits");
            Check(Native.QueryExtendedLimits(handle, 9, out var applied, (uint)Marshal.SizeOf<Native.ExtendedLimits>(), IntPtr.Zero), "read_job_limits");
            Check(applied.Basic.LimitFlags == limits.Basic.LimitFlags && applied.Basic.ActiveProcessLimit == resourceLimits.MaxActiveProcesses
                && applied.JobMemoryLimit == limits.JobMemoryLimit, "verify_job_limits");
            return handle;
        }
        catch { handle.Dispose(); throw; }
    }

    /// <summary>Only the trusted turn host may advance after runner-confirmed cleanup.
    /// Keep the profile SID and its projection ACLs, replace the exhausted Job.</summary>
    internal void PrepareNextCommand()
    {
        lock (gate)
        {
            ThrowIfDisposed();
            if (job != null || process == null || Native.WaitForSingleObject(process, 0) != 0)
                throw new WindowsIsolationException("command_not_quiescent");
            var next = CreateJob(AppliedResourceLimits);
            process.Dispose(); process = null; ProcessId = 0;
            job = next; terminationRequested = false;
        }
    }

    public void Start(string executable, IReadOnlyList<string> arguments, string workingDirectory,
        IReadOnlyDictionary<string, string> environment, SafeFileHandle stdin, SafeFileHandle stdout, SafeFileHandle stderr)
    {
        lock (gate)
        {
            ThrowIfDisposed();
            if (process != null) throw new WindowsIsolationException("already_started");
            if (job == null || terminationRequested) throw new WindowsIsolationException("job_closed");
            if (!Path.IsPathFullyQualified(executable) || !Path.IsPathFullyQualified(workingDirectory)
                || executable.Contains('\0') || workingDirectory.Contains('\0'))
                throw new WindowsIsolationException("invalid_start");
            // The trusted owner may select its hash-verified CMD copy. CMD's /s
            // quoting is not CRT argv quoting; preserve the authorized shell body.
            var command = Path.GetFileName(executable).Equals("cmd.exe", StringComparison.OrdinalIgnoreCase)
                && arguments.Count == 4 && arguments[0] == "/d" && arguments[1] == "/s" && arguments[2] == "/c"
                ? QuoteArgument(executable) + " /d /s /c \"" + arguments[3] + "\""
                : string.Join(' ', new[] { executable }.Concat(arguments).Select(QuoteArgument));
            if (arguments.Any(argument => argument.Contains('\0'))) throw new WindowsIsolationException("invalid_argument");
            if (command.Length >= 32767) throw new WindowsIsolationException("command_too_long");
            var variables = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var (name, value) in environment)
            {
                if (name.Length == 0 || name.Contains('=') || name.Contains('\0') || value.Contains('\0'))
                    throw new WindowsIsolationException("invalid_environment");
                if (!variables.TryAdd(name, value)) throw new WindowsIsolationException("duplicate_environment");
            }
            var inputHandles = new[] { stdin, stdout, stderr };
            var retained = new bool[3];
            var flags = new uint[3];
            var flagsRead = new bool[3];
            IntPtr attributes = IntPtr.Zero;
            var initialized = false;
            var allocations = new List<IntPtr>();
            Native.ProcessInformation created = default;
            IntPtr Allocate(int bytes) { var value = Marshal.AllocHGlobal(bytes); allocations.Add(value); return value; }
            try
            {
                for (var i = 0; i < 3; i++)
                {
                    inputHandles[i].DangerousAddRef(ref retained[i]);
                    Check(!inputHandles[i].IsInvalid, "invalid_standard_handle");
                    Check(Native.GetHandleInformation(inputHandles[i].DangerousGetHandle(), out flags[i]), "read_handle_flags");
                    flagsRead[i] = true;
                    Check(Native.SetHandleInformation(inputHandles[i].DangerousGetHandle(), 1, 1), "set_handle_flags");
                }
                nuint size = 0;
                Native.InitializeProcThreadAttributeList(IntPtr.Zero, 3, 0, ref size);
                attributes = Marshal.AllocHGlobal(checked((int)size));
                Check(Native.InitializeProcThreadAttributeList(attributes, 3, 0, ref size), "initialize_attributes");
                initialized = true;
                var capabilities = Allocate(Marshal.SizeOf<Native.SecurityCapabilities>());
                Marshal.StructureToPtr(new Native.SecurityCapabilities { AppContainerSid = sid }, capabilities, false);
                Check(Native.UpdateProcThreadAttribute(attributes, 0, 0x20009, capabilities,
                    (nuint)Marshal.SizeOf<Native.SecurityCapabilities>(), IntPtr.Zero, IntPtr.Zero), "set_appcontainer");
                var handles = Allocate(IntPtr.Size * 3);
                for (var i = 0; i < 3; i++) Marshal.WriteIntPtr(handles, i * IntPtr.Size, inputHandles[i].DangerousGetHandle());
                Check(Native.UpdateProcThreadAttribute(attributes, 0, 0x20002, handles, (nuint)(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero), "set_handles");
                var jobs = Allocate(IntPtr.Size);
                Marshal.WriteIntPtr(jobs, job!.DangerousGetHandle());
                Check(Native.UpdateProcThreadAttribute(attributes, 0, 0x2000D, jobs, (nuint)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "set_atomic_job");
                var environmentText = string.Join('\0', variables.Select(pair => pair.Key + "=" + pair.Value)) + "\0\0";
                var env = Marshal.StringToHGlobalUni(environmentText); allocations.Add(env);
                var startup = new Native.StartupInfoEx
                {
                    StartupInfo = new Native.StartupInfo
                    {
                        Size = Marshal.SizeOf<Native.StartupInfoEx>(),
                        Flags = 0x100,
                        StandardInput = stdin.DangerousGetHandle(),
                        StandardOutput = stdout.DangerousGetHandle(),
                        StandardError = stderr.DangerousGetHandle(),
                    },
                    AttributeList = attributes,
                };
                Check(Native.CreateProcessW(executable, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true,
                    0x08080404, env, workingDirectory, ref startup, out created), "create_process");
                process = new KernelHandle(created.Process); created.Process = IntPtr.Zero;
                ProcessId = created.ProcessId;
                Check(Native.IsProcessInJob(process, job, out var member) && member, "verify_job");
                Check(Native.QueryInformationJobObject(job, 1, out var population,
                    (uint)Marshal.SizeOf<Native.BasicAccounting>(), IntPtr.Zero) && population.ActiveProcesses >= 1, "verify_job_accounting");
                Check(Native.OpenProcessToken(process, 8, out var tokenValue), "open_token");
                using (var token = new KernelHandle(tokenValue))
                {
                    Check(Native.GetTokenInformationInt(token, 29, out var appContainer, 4, out _) && appContainer == 1, "verify_token");
                    Native.GetTokenInformationBuffer(token, 31, IntPtr.Zero, 0, out var tokenBytes);
                    var tokenInformation = Allocate(checked((int)tokenBytes));
                    Check(Native.GetTokenInformationBuffer(token, 31, tokenInformation, tokenBytes, out _), "query_package_sid");
                    Check(Native.EqualSid(sid, Marshal.ReadIntPtr(tokenInformation)), "verify_package_sid");
                }
                Check(Native.ResumeThread(created.Thread) != uint.MaxValue, "resume_process");
            }
            catch
            {
                // Any failure after creation permanently closes this execution.
                // A partially configured process is never resumed or reused.
                job?.Dispose(); job = null;
                var cleanupConfirmed = true;
                if (process != null && Native.WaitForSingleObject(process, 0) != 0)
                {
                    // A rejected job/token verification must also kill the exact
                    // process handle if the OS did not establish the expected job.
                    Native.TerminateProcess(process, 1);
                    cleanupConfirmed = Native.WaitForSingleObject(process, 5000) == 0;
                }
                disposed = true;
                process?.Dispose(); process = null;
                if (sid != IntPtr.Zero) { Native.FreeSid(sid); sid = IntPtr.Zero; }
                ProfileDeleteHresult = Native.DeleteAppContainerProfile(ProfileName);
                if (!cleanupConfirmed) throw new WindowsIsolationException("cleanup_failed");
                if (ProfileDeleteHresult < 0) throw new WindowsIsolationException("profile_cleanup_failed", ProfileDeleteHresult.Value);
                throw;
            }
            finally
            {
                if (created.Thread != IntPtr.Zero) Native.CloseHandle(created.Thread);
                if (created.Process != IntPtr.Zero) Native.CloseHandle(created.Process);
                if (initialized) Native.DeleteProcThreadAttributeList(attributes);
                if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
                foreach (var value in allocations) Marshal.FreeHGlobal(value);
                for (var i = 0; i < 3; i++)
                {
                    if (flagsRead[i]) Native.SetHandleInformation(inputHandles[i].DangerousGetHandle(), 1, flags[i] & 1);
                    if (retained[i]) inputHandles[i].DangerousRelease();
                }
            }
        }
    }

    public async Task<int> WaitForExitAsync(uint timeoutMs)
    {
        KernelHandle handle;
        lock (gate) { ThrowIfDisposed(); handle = process ?? throw new WindowsIsolationException("not_started"); }
        var result = await Task.Run(() => Native.WaitForSingleObject(handle, timeoutMs));
        if (result == 258) throw new WindowsIsolationException("timeout");
        Check(result == 0, "wait_process");
        Check(Native.GetExitCodeProcess(handle, out var exit), "read_exit_code");
        return unchecked((int)exit);
    }

    public ObservedJobProcess ObserveMember(uint pid)
    {
        lock (gate)
        {
            ThrowIfDisposed();
            var handle = new KernelHandle(Native.OpenProcess(0x101000, false, pid));
            try
            {
                Check(!handle.IsInvalid, "open_member");
                Check(job != null && Native.IsProcessInJob(handle, job, out var member) && member, "verify_member");
                return new ObservedJobProcess(handle);
            }
            catch { handle.Dispose(); throw; }
        }
    }

    public void CloseJob()
    { lock (gate) { terminationRequested = true; job?.Dispose(); job = null; } }

    public void RequestTermination()
    {
        lock (gate)
        {
            terminationRequested = true;
            if (job != null) Check(Native.TerminateJobObject(job, 1), "terminate_job");
        }
    }

    public async Task<bool> WaitForEmptyJobAsync(TimeSpan timeout)
    {
        var clock = System.Diagnostics.Stopwatch.StartNew();
        while (true)
        {
            lock (gate)
            {
                if (job == null) return false;
                Check(Native.QueryInformationJobObject(job, 1, out var accounting,
                    (uint)Marshal.SizeOf<Native.BasicAccounting>(), IntPtr.Zero), "query_job_accounting");
                if (accounting.ActiveProcesses == 0) return true;
            }
            if (clock.Elapsed >= timeout) return false;
            await Task.Delay(10);
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            CloseJob();
            if (process != null) { Native.WaitForSingleObject(process, 5000); process.Dispose(); process = null; }
            if (sid != IntPtr.Zero) { Native.FreeSid(sid); sid = IntPtr.Zero; }
            ProfileDeleteHresult = Native.DeleteAppContainerProfile(ProfileName);
        }
    }

    private void ThrowIfDisposed() { if (disposed) throw new WindowsIsolationException("disposed"); }
    internal static void Check(bool value, string operation)
    { if (!value) throw new WindowsIsolationException(operation, Marshal.GetLastWin32Error()); }

    private static string QuoteArgument(string value)
    {
        if (value.Contains('\0')) throw new WindowsIsolationException("invalid_argument");
        // cmd.exe parses its own switches rather than CRT argv. Quoting a bare
        // /c changes its interpretation; simple arguments need no quoting.
        if (value.Length > 0 && !value.Any(character => char.IsWhiteSpace(character) || character == '"')) return value;
        var result = new StringBuilder("\""); var slashes = 0;
        foreach (var character in value)
        {
            if (character == '\\') { slashes++; continue; }
            result.Append('\\', character == '"' ? slashes * 2 + 1 : slashes); slashes = 0;
            result.Append(character);
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }

    public sealed class ObservedJobProcess : IDisposable
    {
        private readonly KernelHandle handle;
        internal ObservedJobProcess(KernelHandle value) { handle = value; }
        public bool HasExited => Native.WaitForSingleObject(handle, 0) == 0;
        public bool WaitForExit(uint timeoutMs) => Native.WaitForSingleObject(handle, timeoutMs) == 0;
        public void Dispose() => handle.Dispose();
    }

    internal sealed class KernelHandle : SafeHandleZeroOrMinusOneIsInvalid
    {
        public KernelHandle(IntPtr value) : base(true) { SetHandle(value); }
        protected override bool ReleaseHandle() => Native.CloseHandle(handle);
    }

    private static class Native
    {
        [StructLayout(LayoutKind.Sequential)] internal struct SecurityCapabilities { public IntPtr AppContainerSid, Capabilities; public uint CapabilityCount, Reserved; }
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] internal struct StartupInfo { public int Size; public string? Reserved, Desktop, Title; public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags; public ushort ShowWindow, ReservedSize; public IntPtr ReservedPointer, StandardInput, StandardOutput, StandardError; }
        [StructLayout(LayoutKind.Sequential)] internal struct StartupInfoEx { public StartupInfo StartupInfo; public IntPtr AttributeList; }
        [StructLayout(LayoutKind.Sequential)] internal struct ProcessInformation { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
        [StructLayout(LayoutKind.Sequential)] internal struct BasicLimits { public long ProcessUserTimeLimit, JobUserTimeLimit; public uint LimitFlags; public nuint MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public nuint Affinity; public uint PriorityClass, SchedulingClass; }
        [StructLayout(LayoutKind.Sequential)] internal struct IoCounters { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
        [StructLayout(LayoutKind.Sequential)] internal struct ExtendedLimits { public BasicLimits Basic; public IoCounters Io; public nuint ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
        [StructLayout(LayoutKind.Sequential)] internal struct BasicAccounting { public long TotalUserTime, TotalKernelTime, PeriodUserTime, PeriodKernelTime; public uint PageFaultCount, TotalProcesses, ActiveProcesses, TerminatedProcesses; }
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)] internal static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
        [DllImport("userenv.dll", CharSet = CharSet.Unicode)] internal static extern int DeleteAppContainerProfile(string name);
        [DllImport("advapi32.dll")] internal static extern IntPtr FreeSid(IntPtr sid);
        [DllImport("advapi32.dll", SetLastError = true)] internal static extern bool OpenProcessToken(KernelHandle process, uint desired, out IntPtr token);
        [DllImport("advapi32.dll", EntryPoint = "GetTokenInformation", SetLastError = true)] internal static extern bool GetTokenInformationInt(KernelHandle token, int kind, out int value, uint length, out uint returned);
        [DllImport("advapi32.dll", EntryPoint = "GetTokenInformation", SetLastError = true)] internal static extern bool GetTokenInformationBuffer(KernelHandle token, int kind, IntPtr value, uint length, out uint returned);
        [DllImport("advapi32.dll")] internal static extern bool EqualSid(IntPtr left, IntPtr right);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool GetHandleInformation(IntPtr handle, out uint flags);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref nuint size);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, nuint attribute, IntPtr value, nuint size, IntPtr previous, IntPtr returnSize);
        [DllImport("kernel32.dll")] internal static extern void DeleteProcThreadAttributeList(IntPtr list);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern bool CreateProcessW(string app, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInformation process);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] internal static extern IntPtr CreateJobObjectW(IntPtr attributes, string? name);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool SetInformationJobObject(KernelHandle job, int info, ref ExtendedLimits limits, uint size);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool IsProcessInJob(KernelHandle process, KernelHandle job, out bool result);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool TerminateJobObject(KernelHandle job, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool QueryInformationJobObject(KernelHandle job, int info, out BasicAccounting accounting, uint size, IntPtr returned);
        [DllImport("kernel32.dll", EntryPoint = "QueryInformationJobObject", SetLastError = true)] internal static extern bool QueryExtendedLimits(KernelHandle job, int info, out ExtendedLimits limits, uint size, IntPtr returned);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint ResumeThread(IntPtr thread);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern uint WaitForSingleObject(KernelHandle handle, uint timeout);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool GetExitCodeProcess(KernelHandle process, out uint code);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern bool TerminateProcess(KernelHandle process, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)] internal static extern IntPtr OpenProcess(uint desired, bool inherit, uint pid);
        [DllImport("kernel32.dll")] internal static extern bool CloseHandle(IntPtr handle);
    }
}
