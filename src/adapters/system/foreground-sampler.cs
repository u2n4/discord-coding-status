// Also compiled by Add-Type when the standalone helper is unavailable.
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

namespace Win32
{
    public static class ForegroundSampler
    {
        delegate void WinEventProc(IntPtr hook, uint eventType, IntPtr hwnd, int idObject,
                                   int idChild, uint thread, uint time);
        [StructLayout(LayoutKind.Sequential)]
        struct Msg
        {
            public IntPtr hwnd;
            public uint message;
            public IntPtr wParam, lParam;
            public uint time;
            public int x, y;
            public uint reserved;
        }

        [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
        [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max,
            IntPtr module, WinEventProc callback, uint process, uint thread, uint flags);
        [DllImport("user32.dll")] static extern int GetMessage(out Msg msg, IntPtr hwnd, uint min, uint max);

        static WinEventProc hookCallback;
        static Timer checkTimer;
        static int lastForeground = -1, failures;
        static readonly object gate = new object();

        static void Emit()
        {
            lock (gate)
            {
                int foreground = 0;
                try
                {
                    IntPtr hwnd = GetForegroundWindow();
                    uint owner;
                    if (hwnd != IntPtr.Zero && GetWindowThreadProcessId(hwnd, out owner) != 0)
                        foreground = (int)owner;
                    failures = 0;
                }
                catch (Exception error)
                {
                    if (++failures >= 20)
                    {
                        Console.Error.WriteLine("foreground sampler native API failed: " + error.Message);
                        Environment.Exit(3);
                    }
                }
                if (lastForeground == foreground) return;
                lastForeground = foreground;
                Console.Out.WriteLine(foreground);
                Console.Out.Flush();
            }
        }

        // Wait on one process handle so PID reuse cannot extend our lifetime.
        public static void WatchParent(int parent)
        {
            Thread watch = new Thread(delegate()
            {
                try { using (Process p = Process.GetProcessById(parent)) p.WaitForExit(); }
                catch (ArgumentException) { }
                catch (InvalidOperationException) { }
                catch (System.ComponentModel.Win32Exception) { }
                Environment.Exit(0);
            });
            watch.IsBackground = true;
            watch.Start();
        }

        public static int Run(int parent, int sampleMs)
        {
            WatchParent(parent);
            Thread stdinWatch = new Thread(delegate()
            {
                try
                {
                    var input = Console.OpenStandardInput();
                    while (input.ReadByte() >= 0) { }
                }
                catch (System.IO.IOException) { }
                Environment.Exit(0);
            });
            stdinWatch.IsBackground = true;
            stdinWatch.Start();
            checkTimer = new Timer(delegate(object state) { Emit(); }, null, 1000, 1000);
            hookCallback = delegate { Emit(); };
            IntPtr installed = SetWinEventHook(3, 3, IntPtr.Zero, hookCallback, 0, 0, 0);
            Emit();
            if (installed == IntPtr.Zero)
            {
                while (true) { Thread.Sleep(sampleMs); Emit(); }
            }
            Msg message;
            while (GetMessage(out message, IntPtr.Zero, 0, 0) > 0) { }
            GC.KeepAlive(checkTimer);
            return 0;
        }
    }
}
