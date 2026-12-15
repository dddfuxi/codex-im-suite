using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed record IsolatedCommandResult(int? ExitCode, string Stdout, string Stderr, string? FailureCode, bool CleanupConfirmed, int? NativeErrorCode = null);

/// <summary>Bounded redirected IO and cancellation for an already-owned profile.</summary>
public static class RedirectedProcessRunner
{
    public static async Task<IsolatedCommandResult> RunAsync(AppContainerProcess process, string executable,
        IReadOnlyList<string> arguments, string workingDirectory, IReadOnlyDictionary<string, string> environment,
        int timeoutMs, int maxOutputBytes, CancellationToken cancellationToken = default)
    {
        if (timeoutMs < 1 || timeoutMs > 900_000 || maxOutputBytes < 1 || maxOutputBytes > 16 * 1024 * 1024)
            throw new WindowsIsolationException("invalid_limits");
        if (process.ProcessId != 0) throw new WindowsIsolationException("already_started");
        if (cancellationToken.IsCancellationRequested) return new(null, "", "", "cancelled", true);
        using var input = Pipe.Create();
        using var output = Pipe.Create();
        using var error = Pipe.Create();
        // Child stdin is a separate EOF pipe. Host cancellation/control input is
        // never inherited by the command or mixed into its application input.
        input.Writer.Dispose();
        int totalBytes = 0, stop = 0, terminationFailed = 0;
        int? exitCode = null;
        int? nativeErrorCode = null;
        string? failure = null;
        bool started = false, cleanupConfirmed = false;
        Task<byte[]>? stdoutTask = null, stderrTask = null;
        void Stop(int reason)
        {
            Interlocked.CompareExchange(ref stop, reason, 0);
            try { process.RequestTermination(); }
            catch (WindowsIsolationException) { Interlocked.Exchange(ref terminationFailed, 1); }
        }
        Task<byte[]> ReadBounded(SafeFileHandle handle) => Task.Run(() =>
        {
            using var stream = new FileStream(handle, FileAccess.Read);
            using var bytes = new MemoryStream();
            var buffer = new byte[4096];
            while (true)
            {
                var read = stream.Read(buffer, 0, buffer.Length);
                if (read == 0) break;
                if (Interlocked.Add(ref totalBytes, read) > maxOutputBytes) { Stop(3); break; }
                bytes.Write(buffer, 0, read);
            }
            return bytes.ToArray();
        });

        using var timeout = new CancellationTokenSource();
        using var timeoutRegistration = timeout.Token.Register(() => Stop(2));
        using var parentRegistration = cancellationToken.Register(() => Stop(1));
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            process.Start(executable, arguments, workingDirectory, environment, input.Reader, output.Writer, error.Writer);
            started = true;
            if (cancellationToken.IsCancellationRequested) Stop(1);
            output.Writer.Dispose(); error.Writer.Dispose();
            stdoutTask = ReadBounded(output.Reader); stderrTask = ReadBounded(error.Reader);
            timeout.CancelAfter(timeoutMs);
            exitCode = await process.WaitForExitAsync((uint)timeoutMs + 5000);
        }
        catch (OperationCanceledException) { Interlocked.CompareExchange(ref stop, 1, 0); }
        catch (WindowsIsolationException ex) { failure = ex.Code; nativeErrorCode = ex.NativeCode; }
        catch (IOException) { failure = "io_failed"; }
        finally
        {
            timeout.CancelAfter(Timeout.Infinite);
            output.Writer.Dispose(); error.Writer.Dispose();
            if (started)
            {
                try
                {
                    process.RequestTermination();
                    cleanupConfirmed = await process.WaitForEmptyJobAsync(TimeSpan.FromSeconds(5));
                }
                catch (WindowsIsolationException) { cleanupConfirmed = false; }
                process.CloseJob();
            }
            else cleanupConfirmed = true;
        }
        byte[] stdout = [], stderr = [];
        if (stdoutTask != null && stderrTask != null)
        {
            try
            {
                await Task.WhenAll(stdoutTask, stderrTask).WaitAsync(TimeSpan.FromSeconds(5));
                stdout = await stdoutTask; stderr = await stderrTask;
            }
            catch (Exception ex) when (ex is IOException or TimeoutException or ObjectDisposedException)
            { cleanupConfirmed = false; failure = "io_cleanup_failed"; }
        }
        if (!cleanupConfirmed || terminationFailed != 0) failure = "cleanup_failed";
        else if (cancellationToken.IsCancellationRequested || stop == 1) failure = "cancelled";
        else if (stop == 2) failure = "timeout";
        else if (stop == 3) failure = "output_limit";
        if (failure != null) return new(null, "", "", failure, cleanupConfirmed, nativeErrorCode);
        try
        {
            var utf8 = new UTF8Encoding(false, true);
            return new(exitCode, utf8.GetString(stdout), utf8.GetString(stderr), null, true);
        }
        catch (DecoderFallbackException) { return new(null, "", "", "invalid_output_encoding", true); }
    }

    private sealed class Pipe : IDisposable
    {
        public SafeFileHandle Reader { get; }
        public SafeFileHandle Writer { get; }
        private Pipe(SafeFileHandle reader, SafeFileHandle writer) { Reader = reader; Writer = writer; }
        public static Pipe Create()
        {
            AppContainerProcess.Check(CreatePipe(out var read, out var write, IntPtr.Zero, 0), "create_pipe");
            return new Pipe(new SafeFileHandle(read, true), new SafeFileHandle(write, true));
        }
        public void Dispose() { Reader.Dispose(); Writer.Dispose(); }
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CreatePipe(out IntPtr reader, out IntPtr writer, IntPtr security, uint size);
    }
}
