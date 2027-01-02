using System;
using System.Runtime.InteropServices;

namespace PokoPop.WinHelper
{
    internal static class NativeInput
    {
        private const uint INPUT_KEYBOARD = 1, KEYEVENTF_KEYUP = 2;
        private const ushort VK_CONTROL = 0x11, VK_V = 0x56, VK_RETURN = 0x0D, VK_N = 0x4E;

        // Win32 INPUT includes a union as large as MOUSEINPUT. On x64 the union
        // starts at byte 8 and spans 32 bytes, even for a keyboard-only batch.
        [StructLayout(LayoutKind.Explicit, Size = 40)]
        private struct INPUT
        {
            [FieldOffset(0)] public uint type;
            [FieldOffset(8)] public KEYBDINPUT keyboard;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct KEYBDINPUT
        {
            public ushort wVk, wScan;
            public uint dwFlags, time;
            public UIntPtr dwExtraInfo;
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern uint SendInput(uint count, INPUT[] inputs, int size);
        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int key);

        private static readonly int InputSize = Marshal.SizeOf(typeof(INPUT));
        internal static bool ValidLayout => IntPtr.Size == 8 && InputSize == 40 && Marshal.SizeOf(typeof(KEYBDINPUT)) == 24;

        private static INPUT Key(ushort key, bool up = false)
        {
            return new INPUT
            {
                type = INPUT_KEYBOARD,
                keyboard = new KEYBDINPUT { wVk = key, dwFlags = up ? KEYEVENTF_KEYUP : 0u }
            };
        }

        private static bool Down(int key) => (GetAsyncKeyState(key) & 0x8000) != 0;

        private static bool Send(ushort key, bool control)
        {
            // Refuse a chord that could combine with a modifier the user is holding.
            if (!ValidLayout || Down(key) || Down(VK_CONTROL) || Down(0x10) || Down(0x12) || Down(0x5B) || Down(0x5C)) return false;
            var events = control
                ? new[] { Key(VK_CONTROL), Key(key), Key(key, true), Key(VK_CONTROL, true) }
                : new[] { Key(key), Key(key, true) };
            uint written = SendInput((uint)events.Length, events, InputSize);
            if (written == (uint)events.Length) return true;
            // On partial delivery release only the keys that were pressed. Never retry the action.
            if (written > 0)
            {
                if ((!control && written == 1) || (control && written == 2)) SendInput(1, new[] { Key(key, true) }, InputSize);
                if (control) SendInput(1, new[] { Key(VK_CONTROL, true) }, InputSize);
            }
            return false;
        }

        internal static bool SendCtrlV() => Send(VK_V, true);
        internal static bool SendEnter() => Send(VK_RETURN, false);
        internal static bool SendCtrlN() => Send(VK_N, true);
    }
}
