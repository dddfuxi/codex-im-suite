using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace CodexImSuite.WindowsIsolation;

public sealed partial class WorkspaceProjectionOwner
{
    private static class WritebackNativeFiles
    {
        [StructLayout(LayoutKind.Sequential)] private struct UnicodeString { public ushort Length, MaximumLength; public IntPtr Buffer; }
        [StructLayout(LayoutKind.Sequential)] private struct ObjectAttributes
        {
            public int Length;
            public IntPtr RootDirectory, ObjectName;
            public uint Attributes;
            public IntPtr SecurityDescriptor, SecurityQualityOfService;
        }
        [StructLayout(LayoutKind.Sequential)] private struct IoStatus { public IntPtr Status, Information; }

        // Exactly one leaf, relative to the directory handle already owned by the transaction.
        // FILE_CREATE fails on collision. No step in the transaction follows a replacement path.
        internal static SafeFileHandle Create(SafeFileHandle parent, string leaf, bool directory, bool reserveDelete = true, bool exclusive = false)
        {
            if (leaf.Length is 0 or > 255 || leaf is "." or ".." || leaf.IndexOfAny(['/', '\\', ':', '\0']) >= 0)
                throw new WindowsIsolationException("writeback_invalid_plan");
            var name = Marshal.StringToHGlobalUni(leaf);
            var nameRecord = IntPtr.Zero;
            try
            {
                var bytes = checked((ushort)(leaf.Length * 2));
                nameRecord = Marshal.AllocHGlobal(Marshal.SizeOf<UnicodeString>());
                Marshal.StructureToPtr(new UnicodeString { Buffer = name, Length = bytes, MaximumLength = (ushort)(bytes + 2) }, nameRecord, false);
                var attributes = new ObjectAttributes { Length = Marshal.SizeOf<ObjectAttributes>(), RootDirectory = parent.DangerousGetHandle(),
                    ObjectName = nameRecord, Attributes = 0x40u }; // OBJ_CASE_INSENSITIVE
                const uint syncAttributes = 0x00100080u;
                var access = syncAttributes | (reserveDelete ? 0x00010000u : 0u) | (directory ? 0x20u : 0xC0000000u);
                var options = 0x00200020u | (directory ? 1u : 0x40u); // OPEN_REPARSE_POINT | SYNCHRONOUS_IO_NONALERT
                var status = NtCreateFile(out var handle, access, ref attributes, out _, IntPtr.Zero, directory ? 0u : 0x80u,
                    exclusive ? 0u : directory ? 3u : 1u, 2u, options, IntPtr.Zero, 0); // FILE_CREATE
                GC.KeepAlive(parent);
                if (status >= 0 && handle is { IsInvalid: false }) return handle;
                handle?.Dispose();
                throw new WindowsIsolationException("writeback_create_failed", unchecked((int)RtlNtStatusToDosError(status)));
            }
            finally { if (nameRecord != IntPtr.Zero) Marshal.FreeHGlobal(nameRecord); Marshal.FreeHGlobal(name); }
        }

        // ReplaceIfExists remains zero, for both forward and rollback moves.
        internal static void Move(SafeFileHandle file, SafeFileHandle destination, string leaf)
        {
            if (leaf.Length is 0 or > 255 || leaf is "." or ".." || leaf.IndexOfAny(['/', '\\', ':', '\0']) >= 0)
                throw new WindowsIsolationException("writeback_invalid_plan");
            var name = Encoding.Unicode.GetBytes(leaf);
            var offset = IntPtr.Size * 2 + 4;
            var bytes = new byte[offset + name.Length + 4];
            name.CopyTo(bytes, offset);
            using var buffer = new MemoryHandle(bytes);
            Marshal.WriteIntPtr(buffer.Pointer, IntPtr.Size, destination.DangerousGetHandle());
            Marshal.WriteInt32(buffer.Pointer, IntPtr.Size * 2, name.Length);
            var status = NtSetInformationFile(file, out _, buffer.Pointer, (uint)bytes.Length, 10u); // FileRenameInformation
            GC.KeepAlive(destination);
            if (status < 0) throw new WindowsIsolationException("writeback_move_failed", unchecked((int)RtlNtStatusToDosError(status)));
        }

        private sealed class MemoryHandle(byte[] bytes) : IDisposable
        {
            private GCHandle pin = GCHandle.Alloc(bytes, GCHandleType.Pinned);
            internal IntPtr Pointer => pin.AddrOfPinnedObject();
            public void Dispose() => pin.Free();
        }

        [DllImport("ntdll.dll")]
        private static extern int NtCreateFile(out SafeFileHandle file, uint access, ref ObjectAttributes attributes,
            out IoStatus status, IntPtr allocationSize, uint fileAttributes, uint share, uint disposition, uint options, IntPtr ea, uint eaLength);
        [DllImport("ntdll.dll")]
        private static extern int NtSetInformationFile(SafeFileHandle file, out IoStatus status, IntPtr info, uint length, uint infoClass);
        [DllImport("ntdll.dll")]
        private static extern uint RtlNtStatusToDosError(int status);
    }
}
