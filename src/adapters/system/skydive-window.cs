using System;
using System.Runtime.InteropServices;
using System.Text;

namespace Win32
{
    // MainWindowTitle may name a setup or WinUI host window instead of the
    // floating bar. Read captions only for windows owned by the Skydive PID.
    public static class SkydiveWindow
    {
        private delegate bool Callback(IntPtr hwnd, IntPtr data);
        [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr data);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int length);

        public static bool IsOpen(uint pid)
        {
            bool found = false;
            EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
                uint owner;
                GetWindowThreadProcessId(hwnd, out owner);
                if (owner != pid || !IsWindowVisible(hwnd) || IsIconic(hwnd)) return true;
                var text = new StringBuilder(64);
                if (GetWindowText(hwnd, text, text.Capacity) == 0) return true;
                string title = text.ToString();
                found = title == "Skydive" || title == "Skydive task";
                return !found;
            }, IntPtr.Zero);
            return found;
        }
    }
}
