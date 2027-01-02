using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace PokoPop.WinHelper
{
    internal sealed class ClipboardGuard : IDisposable
    {
        private const uint CF_UNICODETEXT = 13;
        private const int MaxBackupBytes = 64 * 1024 * 1024;
        private readonly NativeWindow owner = new NativeWindow();
        private readonly List<Block> backup = new List<Block>();
        private uint originalSequence, expectedSequence;
        private bool modified, restoreCleared, disposed;
        private ClipboardGuard() { }

        internal bool Restored { get; private set; }
        internal bool IsCurrent => !disposed && modified && !Restored && expectedSequence != 0
            && GetClipboardOwner() == owner.Handle && GetClipboardSequenceNumber() == expectedSequence;

        // Allocate all handles before EmptyClipboard. SetClipboardData transfers ownership
        // only on success. A retry must never transfer (or free) an accepted handle twice.
        private sealed class Block : IDisposable
        {
            private static readonly byte[] Zeros = new byte[4096];
            private readonly uint format;
            private readonly int length;
            private IntPtr memory;

            internal Block(uint format, int length, Action<IntPtr> fill)
            {
                this.format = format;
                this.length = length;
                memory = GlobalAlloc(0x0042, new UIntPtr((uint)length)); // GMEM_MOVEABLE | GMEM_ZEROINIT
                if (memory == IntPtr.Zero) throw new OutOfMemoryException();
                try
                {
                    IntPtr dest = GlobalLock(memory);
                    if (dest == IntPtr.Zero) throw new InvalidOperationException();
                    try { fill(dest); }
                    finally { GlobalUnlock(memory); }
                }
                catch { Dispose(); throw; }
            }

            internal static Block FromBytes(uint format, byte[] data)
            {
                return new Block(format, data.Length, dest => Marshal.Copy(data, 0, dest, data.Length));
            }

            internal bool Transfer()
            {
                if (memory == IntPtr.Zero) return true;
                if (SetClipboardData(format, memory) == IntPtr.Zero) return false;
                memory = IntPtr.Zero;
                return true;
            }

            public void Dispose()
            {
                if (memory == IntPtr.Zero) return;
                IntPtr dest = GlobalLock(memory);
                if (dest != IntPtr.Zero)
                {
                    for (int i = 0; i < length; i += Zeros.Length)
                        Marshal.Copy(Zeros, 0, IntPtr.Add(dest, i), Math.Min(length - i, Zeros.Length));
                    GlobalUnlock(memory);
                }
                GlobalFree(memory);
                memory = IntPtr.Zero;
            }
        }

        internal static ClipboardGuard Create()
        {
            if (Thread.CurrentThread.GetApartmentState() != ApartmentState.STA) return null;
            var guard = new ClipboardGuard();
            bool captured = false;
            try
            {
                // A message-only HWND supplies a real clipboard owner without taking focus.
                guard.owner.CreateHandle(new CreateParams { Parent = new IntPtr(-3) }); // HWND_MESSAGE
                if (!guard.Open()) return null;
                try { captured = guard.Capture(); }
                finally { CloseClipboard(); }
                return captured ? guard : null;
            }
            catch { return null; }
            finally { if (!captured) guard.Dispose(); }
        }

        private bool Open()
        {
            if (owner.Handle == IntPtr.Zero) return false;
            for (int attempt = 0; attempt < 15; ++attempt)
            {
                if (OpenClipboard(owner.Handle)) return true;
                Thread.Sleep(15);
            }
            return false;
        }

        private static bool IsSkippableWrapperFormat(uint format, bool hasDib)
        {
            // Windows synthesizes CF_BITMAP (2) and CF_PALETTE (9) automatically from CF_DIB (8) / CF_DIBV5 (17).
            if (hasDib && (format == 2 || format == 9)) return true;
            if (format < 0xc000 || format > 0xffff) return false;
            var name = new StringBuilder(256);
            if (GetClipboardFormatName(format, name, name.Capacity) <= 0) return false;
            var n = name.ToString();
            // Chromium, Electron, VS Code, and Office attach transient OLE marshaling wrappers alongside concrete formats.
            return String.Equals(n, "DataObject", StringComparison.OrdinalIgnoreCase)
                || String.Equals(n, "Ole Private Data", StringComparison.OrdinalIgnoreCase)
                || String.Equals(n, "Object Descriptor", StringComparison.OrdinalIgnoreCase)
                || String.Equals(n, "Link Source Descriptor", StringComparison.OrdinalIgnoreCase);
        }

        private static bool CanCopy(uint format)
        {
            // Only self-contained HGLOBAL formats. Reject bitmap, palette, metafile,
            // owner-display, private and GDI handles even when GlobalSize appears valid.
            switch (format)
            {
                case 1: case 4: case 5: case 6: case 7: case 8:
                case 11: case 12: case CF_UNICODETEXT: case 15: case 16: case 17:
                    return true;
            }
            if (format < 0xc000 || format > 0xffff) return false;
            var name = new StringBuilder(256);
            if (GetClipboardFormatName(format, name, name.Capacity) <= 0) return false;
            return true;
        }

        private bool Capture()
        {
            var formats = new List<uint>();
            uint format = 0;
            bool hasDib = false;
            while (true)
            {
                SetLastError(0);
                format = EnumClipboardFormats(format);
                if (format == 0)
                {
                    if (Marshal.GetLastWin32Error() != 0) return false;
                    break;
                }
                if (format == 8 || format == 17) hasDib = true;
                formats.Add(format);
            }

            int remaining = MaxBackupBytes;
            foreach (uint fmt in formats)
            {
                if (IsSkippableWrapperFormat(fmt, hasDib)) continue;
                if (!CanCopy(fmt)) return false;
                IntPtr handle = GetClipboardData(fmt);
                if (handle == IntPtr.Zero) return false;
                UIntPtr size = GlobalSize(handle);
                if (size == UIntPtr.Zero || size.ToUInt64() > (ulong)remaining) return false;
                int length = (int)size.ToUInt64();
                remaining -= length;
                IntPtr source = GlobalLock(handle);
                if (source == IntPtr.Zero) return false;
                try { backup.Add(new Block(fmt, length, dest => CopyMemory(dest, source, size))); }
                finally { GlobalUnlock(handle); }
            }
            if (formats.Count > 0 && backup.Count == 0) return false;
            originalSequence = GetClipboardSequenceNumber();
            return originalSequence != 0;
        }

        internal bool WriteConcealedText(string text)
        {
            if (disposed || modified || String.IsNullOrEmpty(text) || text.IndexOf('\0') >= 0) return false;
            uint exclude = RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing");
            uint history = RegisterClipboardFormat("CanIncludeInClipboardHistory");
            uint cloud = RegisterClipboardFormat("CanUploadToCloudClipboard");
            if (exclude == 0 || history == 0 || cloud == 0) return false;
            var bytes = new byte[Encoding.Unicode.GetByteCount(text) + 2];
            try
            {
                Encoding.Unicode.GetBytes(text, 0, text.Length, bytes, 0);
                using (var hidden = Block.FromBytes(exclude, BitConverter.GetBytes(1)))
                using (var noHistory = Block.FromBytes(history, BitConverter.GetBytes(0)))
                using (var noCloud = Block.FromBytes(cloud, BitConverter.GetBytes(0)))
                using (var prompt = Block.FromBytes(CF_UNICODETEXT, bytes))
                {
                    if (!Open()) return false;
                    try
                    {
                        if (GetClipboardSequenceNumber() != originalSequence || !EmptyClipboard()) return false;
                        modified = true;
                        bool written = hidden.Transfer() && noHistory.Transfer() && noCloud.Transfer() && prompt.Transfer();
                        expectedSequence = GetClipboardSequenceNumber();
                        if (written && IsCurrent) return true;
                        RestoreLocked();
                        return false;
                    }
                    finally { CloseClipboard(); }
                }
            }
            finally { Array.Clear(bytes, 0, bytes.Length); }
        }

        // The caller owns the open clipboard throughout the retries. After the first
        // successful clear keep any restored formats in place and retry the remainder.
        private void RestoreLocked()
        {
            for (int attempt = 0; attempt < 5; ++attempt)
            {
                if (attempt > 0) Thread.Sleep(10);
                if (!restoreCleared) restoreCleared = EmptyClipboard();
                if (!restoreCleared) continue;
                bool complete = true;
                foreach (Block item in backup)
                {
                    if (item.Transfer()) continue;
                    complete = false;
                    if (attempt < 4) break;
                }
                if (complete) { Restored = true; return; }
            }
            // A partially failed write invokes this method before Dispose. Remember
            // our new sequence for a final attempt only if nobody else intervenes.
            expectedSequence = GetClipboardSequenceNumber();
        }

        public void Dispose()
        {
            if (disposed) return;
            try
            {
                if (IsCurrent && Open())
                {
                    try { if (IsCurrent) RestoreLocked(); } // check again under the clipboard lock
                    finally { CloseClipboard(); }
                }
            }
            finally
            {
                disposed = true;
                foreach (Block item in backup) item.Dispose();
                backup.Clear();
                if (owner.Handle != IntPtr.Zero) owner.DestroyHandle();
            }
        }

        [DllImport("user32.dll")] private static extern bool OpenClipboard(IntPtr hwnd);
        [DllImport("user32.dll")] private static extern bool CloseClipboard();
        [DllImport("user32.dll", SetLastError = true)] private static extern uint EnumClipboardFormats(uint format);
        [DllImport("user32.dll")] private static extern IntPtr GetClipboardData(uint format);
        [DllImport("user32.dll")] private static extern bool EmptyClipboard();
        [DllImport("user32.dll")] private static extern IntPtr SetClipboardData(uint format, IntPtr memory);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern uint RegisterClipboardFormat(string format);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClipboardFormatName(uint format, StringBuilder name, int length);
        [DllImport("user32.dll")] private static extern uint GetClipboardSequenceNumber();
        [DllImport("user32.dll")] private static extern IntPtr GetClipboardOwner();
        [DllImport("kernel32.dll")] private static extern void SetLastError(uint error);
        [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")] private static extern void CopyMemory(IntPtr dest, IntPtr source, UIntPtr length);
        [DllImport("kernel32.dll")] private static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
        [DllImport("kernel32.dll")] private static extern IntPtr GlobalFree(IntPtr memory);
        [DllImport("kernel32.dll")] private static extern IntPtr GlobalLock(IntPtr memory);
        [DllImport("kernel32.dll")] private static extern bool GlobalUnlock(IntPtr memory);
        [DllImport("kernel32.dll")] private static extern UIntPtr GlobalSize(IntPtr memory);
    }
}
