using System;
using System.Runtime.InteropServices;
using System.Threading;

internal sealed class FullscreenCursor : IDisposable {
    [StructLayout(LayoutKind.Sequential)]
    struct Rect {
        internal int Left, Top, Right, Bottom;

        internal bool Covers(Rect other, int tolerance) {
            return Math.Abs(Left - other.Left) <= tolerance && Math.Abs(Top - other.Top) <= tolerance &&
                Math.Abs(Right - other.Right) <= tolerance && Math.Abs(Bottom - other.Bottom) <= tolerance;
        }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Point { internal int X, Y; }
    [StructLayout(LayoutKind.Sequential)]
    struct MonitorInfo { internal int Size; internal Rect Monitor, Work; internal uint Flags; }

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out Rect bounds);
    [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref Point point);
    [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr window, uint flags);
    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")] static extern bool GetMonitorInfo(IntPtr monitor, ref MonitorInfo info);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] static extern bool GetClipCursor(out Rect clip);
    [DllImport("user32.dll")] static extern bool ClipCursor(ref Rect clip);
    [DllImport("user32.dll")] static extern bool ClipCursor(IntPtr clip);
    [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    readonly object gate = new object();
    readonly Func<IntPtr, bool> ownsWindow;
    readonly Timer timer;
    Rect? ownedClip;
    bool disposed;

    internal FullscreenCursor(Func<IntPtr, bool> ownsWindow) {
        this.ownsWindow = ownsWindow;
        timer = new Timer(Tick, null, 0, 75);
    }

    bool FullscreenMonitor(IntPtr window, out Rect monitor) {
        monitor = default(Rect);
        if (window == IntPtr.Zero || IsIconic(window) || !IsWindowEnabled(window) || !ownsWindow(window)) return false;
        Rect client;
        if (!GetClientRect(window, out client)) return false;
        var topLeft = new Point { X = client.Left, Y = client.Top };
        var bottomRight = new Point { X = client.Right, Y = client.Bottom };
        if (!ClientToScreen(window, ref topLeft) || !ClientToScreen(window, ref bottomRight)) return false;
        var info = new MonitorInfo { Size = Marshal.SizeOf(typeof(MonitorInfo)) };
        if (!GetMonitorInfo(MonitorFromWindow(window, 0), ref info)) return false;
        monitor = info.Monitor;
        return monitor.Covers(new Rect { Left = topLeft.X, Top = topLeft.Y,
            Right = bottomRight.X, Bottom = bottomRight.Y }, 2);
    }

    void Tick(object ignored) {
        lock (gate) {
            if (disposed) return;
            var oldDpi = SetThreadDpiAwarenessContext(new IntPtr(-4));
            try {
                var window = GetForegroundWindow();
                Rect monitor;
                if (GetSystemMetrics(80) < 2 || !FullscreenMonitor(window, out monitor)) {
                    Release();
                    return;
                }
                if (ownedClip.HasValue && !ownedClip.Value.Covers(monitor, 0)) Release();
                Rect clip;
                if (!GetClipCursor(out clip)) return;
                if (ownedClip.HasValue && ownedClip.Value.Covers(clip, 0)) return;
                ownedClip = null;
                var desktop = new Rect { Left = GetSystemMetrics(76), Top = GetSystemMetrics(77) };
                desktop.Right = desktop.Left + GetSystemMetrics(78);
                desktop.Bottom = desktop.Top + GetSystemMetrics(79);
                if (desktop.Covers(clip, 0) && GetForegroundWindow() == window && ClipCursor(ref monitor)) {
                    ownedClip = monitor;
                    if (GetForegroundWindow() != window) Release();
                }
            } finally { if (oldDpi != IntPtr.Zero) SetThreadDpiAwarenessContext(oldDpi); }
        }
    }

    void Release() {
        Rect clip;
        if (ownedClip.HasValue && GetClipCursor(out clip) && ownedClip.Value.Covers(clip, 0)) ClipCursor(IntPtr.Zero);
        ownedClip = null;
    }

    public void Dispose() {
        lock (gate) {
            disposed = true;
            timer.Dispose();
            var oldDpi = SetThreadDpiAwarenessContext(new IntPtr(-4));
            try { Release(); }
            finally { if (oldDpi != IntPtr.Zero) SetThreadDpiAwarenessContext(oldDpi); }
        }
    }
}
