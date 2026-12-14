using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

// Windows AppContainer and Job Objects enforce the boundary. The helper supplies no capability SIDs.
internal static class PineRunner
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup {
        internal uint Size;
        internal string Reserved, Desktop, Title;
        internal uint X, Y, XSize, YSize, XCount, YCount, Fill, Flags;
        internal ushort Show, ReservedSize;
        internal IntPtr ReservedPtr, Input, Output, Error, Attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Child { internal IntPtr Process, Thread; internal int Id, ThreadId; }
    [StructLayout(LayoutKind.Sequential)]
    struct WindowBounds { internal int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)]
    struct Capabilities { internal IntPtr Sid, Groups; internal uint Count, Reserved; }
    [StructLayout(LayoutKind.Sequential)]
    struct Inheritance { internal int Size; internal IntPtr Descriptor; [MarshalAs(UnmanagedType.Bool)] internal bool Inherit; }
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        internal long PerProcess, PerJob;
        internal uint Flags;
        internal IntPtr Minimum, Maximum;
        internal uint ActiveLimit;
        internal UIntPtr Affinity;
        internal uint Priority, Schedule;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        internal BasicLimits Basic;
        internal ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        internal UIntPtr ProcessLimit, JobLimit, PeakProcess, PeakJob;
    }

    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int CreateAppContainerProfile(string name, string label, string description, IntPtr caps, uint count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)]
    static extern int DeleteAppContainerProfile(string name);
    [DllImport("advapi32.dll")] static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetTokenInformation(IntPtr token, int information, IntPtr output, int size, out int used);
    [DllImport("advapi32.dll")] static extern bool EqualSid(IntPtr first, IntPtr second);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr bytes);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr used);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string executable, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity,
        bool inherit, uint flags, IntPtr environment, string directory, ref Startup startup, out Child child);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateFileW(string path, uint access, uint share, ref Inheritance security, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr value, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool QueryInformationJobObject(IntPtr job, int type, IntPtr value, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint exit);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr process, uint exit);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exit);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DuplicateHandle(IntPtr source, IntPtr handle, IntPtr target, out IntPtr duplicate,
        uint access, bool inherit, uint options);
    [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, int id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder image, ref int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool inJob);
    delegate bool WindowVisitor(IntPtr window, IntPtr ignored);
    [DllImport("user32.dll")] static extern bool EnumWindows(WindowVisitor visitor, IntPtr parameter);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr window, out WindowBounds bounds);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr window, StringBuilder text, int length);
    [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out int id);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int data, int bytes);
    [StructLayout(LayoutKind.Sequential)]
    struct FileIdentity {
        internal uint Attributes, CreatedLow, CreatedHigh, AccessedLow, AccessedHigh, ModifiedLow, ModifiedHigh;
        internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandle(IntPtr file, out FileIdentity information);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandle(IntPtr file, StringBuilder path, uint size, uint flags);
    [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(
        IntPtr file, int type, uint information, IntPtr owner, IntPtr group, IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetAce(IntPtr acl, int index, out IntPtr ace);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr pointer);

    static void Check(bool success, string operation) {
        if (success) return;
        int code = Marshal.GetLastWin32Error();
        if (code == 623 && operation == "Create suspended sandbox process")
            throw new Win32Exception(code, "Windows rejected this executable because of a DLL relocation conflict (623). Use a compatible installer or an extracted game executable.");
        throw new Win32Exception(code, operation + " failed (" + code + ").");
    }
    static void SetGrant(string folder, SecurityIdentifier sid, FileSystemRights rights, bool remove = false) {
        var info = new DirectoryInfo(folder);
        var acl = info.GetAccessControl();
        var rule = new FileSystemAccessRule(sid, rights, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow);
        if (remove) acl.RemoveAccessRuleSpecific(rule);
        else acl.AddAccessRule(rule);
        info.SetAccessControl(acl);
    }

    static void RequireMediumLabel(IntPtr file) {
        IntPtr acl, descriptor;
        uint error = GetSecurityInfo(file, 1, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out acl, out descriptor);
        try {
            if (error != 0) throw new Win32Exception((int)error, "Could not verify the installed game's integrity label.");
            // Windows applies medium integrity to objects without a mandatory label.
            if (acl == IntPtr.Zero) return;
            int count = Marshal.ReadInt16(acl, 4);
            for (int i = 0; i < count; i++) {
                IntPtr ace;
                Check(GetAce(acl, i, out ace), "Read installed game's mandatory label");
                if (Marshal.ReadByte(ace) != 0x11 || (Marshal.ReadByte(ace, 1) & 8) != 0) continue;
                var sid = new SecurityIdentifier(IntPtr.Add(ace, 8)).Value;
                uint integrity;
                if (!sid.StartsWith("S-1-16-", StringComparison.Ordinal) || !UInt32.TryParse(sid.Substring(7), out integrity) ||
                    integrity < 8192 || (Marshal.ReadInt32(ace, 4) & 1) == 0)
                    throw new InvalidOperationException("The installed folder does not have a read-only integrity boundary. Use the isolated copy.");
            }
        } finally { if (descriptor != IntPtr.Zero) LocalFree(descriptor); }
    }

    static void CheckInstalledEntry(string path, bool directory) {
        var attributes = new Inheritance { Size = Marshal.SizeOf(typeof(Inheritance)) };
        var handle = CreateFileW(path, 0x20080, 7, ref attributes, 3, 0x02200000, IntPtr.Zero);
        Check(handle != new IntPtr(-1), "Inspect installed file");
        try {
            FileIdentity info;
            Check(GetFileInformationByHandle(handle, out info), "Read installed file information");
            const FileAttributes blocked = FileAttributes.ReparsePoint | FileAttributes.Offline | FileAttributes.Encrypted | FileAttributes.Device;
            if ((((FileAttributes)info.Attributes & FileAttributes.Directory) != 0) != directory ||
                ((FileAttributes)info.Attributes & blocked) != 0 || !directory && info.Links != 1)
                throw new InvalidOperationException("The installed game contains a linked or special file. Use the isolated copy.");
            RequireMediumLabel(handle);
        } finally { CloseHandle(handle); }
    }

    static void CheckInstalledTree(string install, string session) {
        LocalNtfs(install);
        CheckPlainPath(install);
        if (ContainsPath(install, session) || ContainsPath(session, install) ||
            !Regex.IsMatch(Path.GetFileName(install), @" - [a-f0-9]{8}$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant))
            throw new InvalidOperationException("Play without a copy requires a separate PineLauncher-managed folder.");
        var pending = new Stack<string>();
        pending.Push(@"\\?\" + install);
        int count = 0;
        while (pending.Count > 0) {
            var folder = pending.Pop();
            CheckInstalledEntry(folder, true);
            foreach (var item in Directory.EnumerateFileSystemEntries(folder)) {
                if (++count > 200000) throw new InvalidOperationException("The installed game contains too many files to verify.");
                var attributes = File.GetAttributes(item);
                if ((attributes & FileAttributes.Directory) != 0) pending.Push(item);
                else CheckInstalledEntry(item, false);
            }
        }
    }
    static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (var character in value) {
            if (character == '\\') { slashes++; continue; }
            result.Append('\\', character == '"' ? slashes * 2 + 1 : slashes);
            result.Append(character);
            slashes = 0;
        }
        return result.Append('\\', slashes * 2).Append('"').ToString();
    }
    static void JobSetting<T>(IntPtr job, int type, T value) where T : struct {
        int bytes = Marshal.SizeOf(typeof(T));
        var memory = Marshal.AllocHGlobal(bytes);
        try {
            Marshal.StructureToPtr(value, memory, false);
            Check(SetInformationJobObject(job, type, memory, bytes), "Set Windows job restrictions");
        } finally { Marshal.FreeHGlobal(memory); }
    }
    static IntPtr QueryToken(IntPtr token, int field) {
        int length;
        GetTokenInformation(token, field, IntPtr.Zero, 0, out length);
        if (length <= 0) throw new InvalidOperationException("Windows could not verify the process token.");
        var memory = Marshal.AllocHGlobal(length);
        if (GetTokenInformation(token, field, memory, length, out length)) return memory;
        Marshal.FreeHGlobal(memory);
        throw new InvalidOperationException("Windows could not read the process token.");
    }
    static int TokenNumber(IntPtr token, int field) {
        var memory = QueryToken(token, field);
        try { return Marshal.ReadInt32(memory); } finally { Marshal.FreeHGlobal(memory); }
    }
    static void VerifyToken(IntPtr process, IntPtr expected, bool readOnlyInstall) {
        IntPtr token;
        Check(OpenProcessToken(process, 8, out token), "Read child token");
        try {
            // TokenIsAppContainer, TokenCapabilities, and TokenElevation.
            if (TokenNumber(token, 29) != 1 || TokenNumber(token, 30) != 0 || TokenNumber(token, 20) != 0)
                throw new InvalidOperationException("AppContainer, zero capabilities, and standard privileges are required.");
            var container = QueryToken(token, 31);
            try {
                if (!EqualSid(expected, Marshal.ReadIntPtr(container))) throw new InvalidOperationException("AppContainer identity mismatch.");
            } finally { Marshal.FreeHGlobal(container); }
            if (readOnlyInstall) {
                var integrity = QueryToken(token, 25);
                try {
                    if (new SecurityIdentifier(Marshal.ReadIntPtr(integrity)).Value != "S-1-16-4096" || (TokenNumber(token, 27) & 1) == 0)
                        throw new InvalidOperationException("The read-only installation needs a low-integrity, no-write-up token.");
                } finally { Marshal.FreeHGlobal(integrity); }
            }
        } finally { CloseHandle(token); }
    }
    static bool ActiveChildren(IntPtr job) {
        var memory = Marshal.AllocHGlobal(48);
        try {
            Check(QueryInformationJobObject(job, 1, memory, 48, IntPtr.Zero), "Read sandbox process tree");
            return Marshal.ReadInt32(memory, 40) > 0;
        } finally { Marshal.FreeHGlobal(memory); }
    }

    static bool ContainsPath(string parent, string child) {
        parent = parent.TrimEnd(Path.DirectorySeparatorChar);
        child = child.TrimEnd(Path.DirectorySeparatorChar);
        return child.Equals(parent, StringComparison.OrdinalIgnoreCase) ||
            child.StartsWith(parent + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    static void RequireStandardUser() {
        if (new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator))
            throw new InvalidOperationException("Start PineLauncher without Administrator privileges.");
    }

    static DriveInfo LocalNtfs(string directory) {
        var drive = new DriveInfo(Path.GetPathRoot(directory));
        if (drive.DriveType != DriveType.Fixed || !drive.IsReady || drive.DriveFormat != "NTFS")
            throw new InvalidOperationException("Use a fixed local NTFS drive for the game folder and PineLauncher launch copies.");
        return drive;
    }

    static void CheckPlainPath(string path) {
        const FileAttributes blocked = FileAttributes.ReparsePoint | FileAttributes.Offline | FileAttributes.Encrypted;
        for (var directory = new DirectoryInfo(path); directory != null; directory = directory.Parent) {
            if ((File.GetAttributes(directory.FullName) & blocked) != 0)
                throw new InvalidOperationException("The game or launch-copy path contains a junction, cloud placeholder, encrypted file, or symbolic link. Choose a plain local game folder.");
        }
    }

    static void Stage(string game, string session) {
        RequireStandardUser();
        game = Path.GetFullPath(game).TrimEnd(Path.DirectorySeparatorChar);
        session = Path.GetFullPath(session).TrimEnd(Path.DirectorySeparatorChar);
        LocalNtfs(game);
        var drive = LocalNtfs(session);
        CheckPlainPath(game);
        CheckPlainPath(session);
        string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        string windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        if (ContainsPath(game, session) || ContainsPath(session, game) || ContainsPath(game, profile) || ContainsPath(windows, game))
            throw new InvalidOperationException("Choose the game installation folder itself, away from Windows, your profile root, and the launch-copy folder.");
        var broad = new List<string>();
        foreach (string name in new[] { "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "APPDATA", "LOCALAPPDATA" })
            broad.Add(Environment.GetEnvironmentVariable(name));
        foreach (string name in new[] { "Desktop", "Documents", "Downloads", "Pictures", "Videos" })
            broad.Add(Path.Combine(profile, name));
        if (broad.Exists(path => game.Equals(path, StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException("Select a dedicated game folder instead of a folder shared by multiple apps or personal files.");

        CopyTree(game, Path.Combine(session, "game"), drive, true);
    }

    static void StageFile(string target, string session) {
        RequireStandardUser();
        target = Path.GetFullPath(target);
        session = Path.GetFullPath(session);
        LocalNtfs(target);
        var drive = LocalNtfs(session);
        CheckPlainPath(target);
        CheckPlainPath(session);
        if (!Path.GetExtension(target).Equals(".exe", StringComparison.OrdinalIgnoreCase) || ContainsPath(session, target))
            throw new InvalidOperationException("Choose a Windows executable outside the sandbox workspace.");
        string destination = Path.Combine(session, "game");
        if (Directory.Exists(destination)) throw new InvalidOperationException("The copy destination must be a new folder.");
        Directory.CreateDirectory(destination);
        var copy = new WorkspaceCopy(drive, true);
        copy.File(@"\\?\" + target, @"\\?\" + Path.Combine(destination, Path.GetFileName(target)));
    }

    sealed class WorkspaceCopy {
        const long Reserve = 2L * 1024 * 1024 * 1024;
        const long Refresh = 64L * 1024 * 1024;
        readonly byte[] buffer = new byte[1024 * 1024];
        readonly DriveInfo drive;
        readonly bool progress;
        readonly StringBuilder resolved = new StringBuilder(32768);
        readonly Stopwatch clock = Stopwatch.StartNew();
        long remaining, nextRefresh, sent, lastReport;

        internal WorkspaceCopy(DriveInfo drive, bool progress) {
            this.drive = drive;
            this.progress = progress;
        }

        internal void File(string input, string output) {
            using (var reader = new FileStream(input, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, FileOptions.SequentialScan)) {
                var handle = reader.SafeFileHandle.DangerousGetHandle();
                uint length = GetFinalPathNameByHandle(handle, resolved, (uint)resolved.Capacity, 0);
                if (length == 0 || length >= resolved.Capacity || !input.Equals(resolved.ToString(), StringComparison.OrdinalIgnoreCase) || !IsPlainSaveFile(handle))
                    throw new InvalidOperationException("The copy contains a linked or special file, or a file changed locations.");
                if (sent >= nextRefresh || reader.Length > remaining) {
                    remaining = drive.AvailableFreeSpace - Reserve;
                    nextRefresh = sent + Refresh;
                }
                if (reader.Length > remaining) throw new InvalidOperationException("Free more space on the launch-copy drive and try again.");
                using (var writer = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536)) {
                    int count;
                    while ((count = reader.Read(buffer, 0, buffer.Length)) != 0) {
                        writer.Write(buffer, 0, count);
                        sent += count;
                        remaining -= count;
                        if (progress && clock.ElapsedMilliseconds - lastReport >= 250) {
                            lastReport = clock.ElapsedMilliseconds;
                            Console.WriteLine("COPIED_BYTES " + sent);
                        }
                    }
                }
            }
        }
    }

    static void CopyTree(string source, string destination, DriveInfo drive, bool progress = false) {
        if (ContainsPath(source, destination) || ContainsPath(destination, source) || Directory.Exists(destination))
            throw new InvalidOperationException("The copy destination must be a new, separate folder.");
        // Use extended paths for ordinary local NTFS file operations, after validating the roots.
        source = @"\\?\" + source;
        destination = @"\\?\" + destination;
        Directory.CreateDirectory(destination);
        var pending = new Stack<Tuple<string, string>>();
        pending.Push(Tuple.Create(source, destination));
        var unsupportedName = new Regex(@"[\x00-\x1f<>:""/|?*]|[. ]$|^(CON|PRN|AUX|NUL|COM[1-9\u00B9\u00B2\u00B3]|LPT[1-9\u00B9\u00B2\u00B3])(\s*\.|$)",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        const FileAttributes blocked = FileAttributes.ReparsePoint | FileAttributes.Offline | FileAttributes.Encrypted | FileAttributes.Device;
        var copy = new WorkspaceCopy(drive, progress);
        int count = 0;
        while (pending.Count > 0) {
            var pair = pending.Pop();
            foreach (string input in Directory.EnumerateFileSystemEntries(pair.Item1)) {
                if (++count > 200000) throw new InvalidOperationException("The folder contains too many files to copy safely.");
                string name = Path.GetFileName(input);
                if (unsupportedName.IsMatch(name)) throw new InvalidOperationException("A game file has an unsupported Windows filename.");
                var attributes = File.GetAttributes(input);
                if ((attributes & blocked) != 0)
                    throw new InvalidOperationException("The game folder contains a link, offline, special or encrypted file. Import a plain local copy.");
                string output = Path.Combine(pair.Item2, name);
                if ((attributes & FileAttributes.Directory) != 0) {
                    Directory.CreateDirectory(output);
                    pending.Push(Tuple.Create(input, output));
                    continue;
                }
                // Stream only the file contents into a new file, without copying links, ACLs or alternate streams.
                copy.File(input, output);
            }
        }
    }

    static void CheckFolder(string folder) {
        RequireStandardUser();
        LocalNtfs(folder);
        CheckPlainPath(folder);
    }

    static void Publish(string source, string destination) {
        CheckFolder(source);
        CheckFolder(Path.GetDirectoryName(destination));
        CopyTree(source, destination, LocalNtfs(destination));
    }

    static string ExitCode(uint code) {
        return "0x" + code.ToString("X8") + (code == 0xC0000008 ? " (invalid Windows handle)" : "");
    }

    static int FindVisibleWindow(IntPtr job, IntPtr focusOwner, out bool steamVisible, out bool crashDialog) {
        int found = 0;
        bool steamWindow = false;
        bool crashed = false;
        EnumWindows(delegate(IntPtr window, IntPtr ignored) {
            if (!IsWindowVisible(window)) return true;
            WindowBounds bounds;
            // Message and event-target windows can be marked visible before the app has a usable window.
            if (!GetWindowRect(window, out bounds) || bounds.Right - bounds.Left < 32 || bounds.Bottom - bounds.Top < 32) return true;
            int cloaked;
            if (DwmGetWindowAttribute(window, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
            bool steam;
            int process = WindowProcessInJob(window, job, true, out steam);
            if (steam) steamWindow = true;
            if (process == 0 || steam) return true;
            var title = new StringBuilder(80);
            if (GetWindowText(window, title, title.Capacity) != 0 && String.Equals(title.ToString(), "Unhandled Exception", StringComparison.OrdinalIgnoreCase)) {
                crashed = true;
                return false;
            }
            found = process;
            if (focusOwner != IntPtr.Zero && IsWindowEnabled(window) && GetForegroundWindow() == focusOwner)
                SetForegroundWindow(window);
            return false;
        }, IntPtr.Zero);
        steamVisible = steamWindow;
        crashDialog = crashed;
        return found;
    }

    static int WindowProcessInJob(IntPtr window, IntPtr job) {
        bool ignored;
        return WindowProcessInJob(window, job, false, out ignored);
    }

    static int WindowProcessInJob(IntPtr window, IntPtr job, bool inspectImage, out bool steam) {
        steam = false;
        int id;
        GetWindowThreadProcessId(window, out id);
        if (id == 0) return 0;
        IntPtr process = OpenProcess(0x1000, false, id);
        if (process == IntPtr.Zero) return 0;
        try {
            bool member;
            if (!IsProcessInJob(process, job, out member) || !member) return 0;
            if (inspectImage) {
                var image = new StringBuilder(1024);
                int length = image.Capacity;
                if (QueryFullProcessImageName(process, 0, image, ref length)) {
                    string name = Path.GetFileName(image.ToString()).ToLowerInvariant();
                    steam = name == "steam.exe" || name == "steamwebhelper.exe" || name == "steamerrorreporter.exe";
                }
            }
            return id;
        } finally { CloseHandle(process); }
    }

    static void LabelLow(string windows, string folder) {
        using (var labels = Process.Start(new ProcessStartInfo(Path.Combine(windows, "System32", "icacls.exe"),
            Quote(folder) + " /setintegritylevel (OI)(CI)L /Q") { UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true })) {
            var message = labels.StandardOutput.ReadToEnd() + labels.StandardError.ReadToEnd();
            labels.WaitForExit();
            if (labels.ExitCode != 0) throw new InvalidOperationException("Could not label the game workspace: " + message.Trim());
        }
    }

    static int StorageCheck(GameStorage storage, IntPtr job, bool final) {
        if (storage == null) return 0;
        int result = storage.Check(final);
        if (result == 0) return 0;
        if (job != IntPtr.Zero && ActiveChildren(job))
            Check(TerminateJobObject(job, (uint)result), "Stop the isolated session");
        Console.Error.WriteLine(result == GameStorage.LimitExit ?
            "The isolated session reached its game storage limit. The previous save was kept." :
            "The game workspace drive is running low on free space.");
        return result;
    }

    static bool StopRequested(string marker, IntPtr job, ref Stopwatch stopping) {
        if (stopping == null && !File.Exists(marker)) return false;
        if (stopping == null) {
            stopping = Stopwatch.StartNew();
            EnumWindows(delegate(IntPtr window, IntPtr ignored) {
                if (IsWindowVisible(window) && WindowProcessInJob(window, job) != 0)
                    PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
                return true;
            }, IntPtr.Zero);
        }
        if (stopping.Elapsed.TotalSeconds < 7 || !ActiveChildren(job)) return false;
        Check(TerminateJobObject(job, 249), "Stop the isolated session");
        return true;
    }

    static int CaptureStoppedSession(GameStorage storage, IntPtr job) {
        var ending = Stopwatch.StartNew();
        while (ActiveChildren(job)) {
            if (ending.Elapsed.TotalSeconds > 5) return 249;
            Thread.Sleep(50);
        }
        int issue = StorageCheck(storage, job, true);
        if (issue != 0) return issue;
        storage.Capture();
        Console.WriteLine("STORAGE_STOP_CAPTURED");
        return 249;
    }

    internal static bool IsPlainSaveFile(IntPtr handle) {
        FileIdentity file;
        Check(GetFileInformationByHandle(handle, out file), "Check game storage file");
        return file.Links == 1 &&
            (file.Attributes & (uint)(FileAttributes.ReparsePoint | FileAttributes.Offline | FileAttributes.Encrypted | FileAttributes.Device)) == 0;
    }

    static int Run(string[] arguments, bool expectWindow, GameStorage storage, bool clipboardWrite = false,
        string install = null) {
        RequireStandardUser();
        var root = Path.GetFullPath(arguments[0]);
        var file = Path.GetFullPath(arguments[1]);
        CheckPlainPath(root);
        CheckPlainPath(file);
        if (install != null) {
            install = Path.GetFullPath(install).TrimEnd(Path.DirectorySeparatorChar);
            CheckInstalledTree(install, root);
        }
        var readOnly = (install ?? Path.Combine(root, "game")) + Path.DirectorySeparatorChar;
        var tools = Path.Combine(root, "tools") + Path.DirectorySeparatorChar;
        var scratch = Path.Combine(root, "scratch");
        var extracted = Path.Combine(scratch, "extracted") + Path.DirectorySeparatorChar;
        var windows = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
        var commandHost = Path.Combine(windows, "System32", "cmd.exe");
        var command = new StringBuilder(Quote(file));
        var setup = file.Equals(commandHost, StringComparison.OrdinalIgnoreCase);
        var runInGame = file.StartsWith(readOnly, StringComparison.OrdinalIgnoreCase);
        var runInTools = file.StartsWith(tools, StringComparison.OrdinalIgnoreCase);
        var runSetupExe = file.StartsWith(extracted, StringComparison.OrdinalIgnoreCase) &&
            Array.IndexOf(new[] { "setup.exe", "install.exe", "applydreamm.exe" }, Path.GetFileName(file).ToLowerInvariant()) >= 0;
        if ((!setup && !runInGame && !runInTools && !runSetupExe) || !File.Exists(file) || !Directory.Exists(readOnly))
            throw new InvalidOperationException("Sandbox target is outside the staged game and tools folders.");
        if (install != null && (!runInGame || !Path.GetExtension(file).Equals(".exe", StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException("Choose a Windows executable inside the managed installation.");
        if (storage != null && (!expectWindow || (!runInGame && !runInTools)))
            throw new InvalidOperationException("Managed storage is available only for sandboxed play.");
        if (setup) {
            if (arguments.Length != 3 || !arguments[2].StartsWith(extracted, StringComparison.OrdinalIgnoreCase) ||
                !File.Exists(arguments[2]) || arguments[2].IndexOfAny(new char[] { '%', '!', '"', '\r', '\n' }) >= 0 ||
                Array.IndexOf(new[] { ".bat", ".cmd" }, Path.GetExtension(arguments[2]).ToLowerInvariant()) == -1)
                throw new InvalidOperationException("The setup script path is invalid.");
            CheckPlainPath(arguments[2]);
            command.Append(" /d /v:off /s /c \"\"").Append(arguments[2]).Append("\"\"");
        } else {
            for (int i = 2; i < arguments.Length; i++) command.Append(' ').Append(Quote(arguments[i]));
        }

        string profile = "PineLauncher." + Guid.NewGuid().ToString("N");
        string logPath = storage == null ? Path.Combine(scratch, profile + ".log") : storage.Log;
        IntPtr sid = IntPtr.Zero, list = IntPtr.Zero, tokenData = IntPtr.Zero, environment = IntPtr.Zero, job = IntPtr.Zero;
        IntPtr handles = IntPtr.Zero, output = new IntPtr(-1), input = new IntPtr(-1), errorOutput = IntPtr.Zero;
        bool initialized = false, resumed = false;
        bool installedGrant = false;
        Child child = new Child();
        Stopwatch stopping = null;
        FullscreenCursor cursor = null;
        string stopMarker = Path.Combine(root, "stop-requested");
        try {
            if (storage != null) storage.Prepare(profile);
            int created = CreateAppContainerProfile(profile, "PineLauncher", "One offline game session", IntPtr.Zero, 0, out sid);
            if (created < 0) Marshal.ThrowExceptionForHR(created);
            // Windows resolves AppContainer known folders beneath USERPROFILE and appends the package path to LOCALAPPDATA.
            string appData = Path.Combine(scratch, "AppData");
            string local = Path.Combine(appData, "Local");
            string roaming = Path.Combine(appData, "Roaming");
            string containerLocal = Path.Combine(local, "Packages", profile.ToLowerInvariant(), "AC");
            string temp = Path.Combine(containerLocal, "Temp");
            string webview = Path.Combine(scratch, "WebView2");
            string publicProfile = Path.Combine(scratch, "Public");
            string programData = Path.Combine(scratch, "ProgramData");
            Directory.CreateDirectory(temp);
            Directory.CreateDirectory(roaming);
            Directory.CreateDirectory(Path.Combine(appData, "LocalLow"));
            Directory.CreateDirectory(Path.Combine(scratch, "Saved Games"));
            Directory.CreateDirectory(Path.Combine(scratch, "Documents"));
            if (storage != null || setup || runSetupExe) {
                foreach (string name in new[] { "Desktop", "Downloads", "Pictures", "Videos", "Music" })
                    Directory.CreateDirectory(Path.Combine(scratch, name));
                Directory.CreateDirectory(Path.Combine(publicProfile, "Documents"));
                Directory.CreateDirectory(programData);
                if (runInGame) Directory.CreateDirectory(webview);
            }
            var identity = new SecurityIdentifier(sid);
            if (storage != null && runInGame) {
                string snapshot = Path.Combine(root, "unity-migrated.bin");
                if (!File.Exists(snapshot)) snapshot = storage.PreviousPreferences;
                storage.Preferences = UnityPreferences.TryOpen(file, identity, snapshot, CheckPlainPath);
            }
            SetGrant(readOnly, identity, install != null || storage == null ? FileSystemRights.ReadAndExecute : FileSystemRights.Modify);
            installedGrant = install != null;
            if (Directory.Exists(tools)) SetGrant(tools, identity, FileSystemRights.ReadAndExecute);
            SetGrant(scratch, identity, FileSystemRights.Modify);
            LabelLow(windows, scratch);
            if (storage != null) {
                if (install == null) LabelLow(windows, readOnly.TrimEnd(Path.DirectorySeparatorChar));
                int storageIssue = StorageCheck(storage, IntPtr.Zero, true);
                if (storageIssue != 0) return storageIssue;
            }

            IntPtr bytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref bytes);
            if (bytes == IntPtr.Zero) throw new InvalidOperationException("AppContainer process attributes are unavailable.");
            list = Marshal.AllocHGlobal(bytes);
            Check(InitializeProcThreadAttributeList(list, 2, 0, ref bytes), "Initialize AppContainer");
            initialized = true;
            int size = Marshal.SizeOf(typeof(Capabilities));
            tokenData = Marshal.AllocHGlobal(size);
            Marshal.StructureToPtr(new Capabilities { Sid = sid }, tokenData, false);
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x00020009), tokenData, new IntPtr(size), IntPtr.Zero, IntPtr.Zero), "Set AppContainer token");
            var inherited = new Inheritance { Size = Marshal.SizeOf(typeof(Inheritance)), Inherit = true };
            input = CreateFileW("NUL", 0x80000000, 3, ref inherited, 3, 0x80, IntPtr.Zero);
            Check(input != new IntPtr(-1), "Prepare sandbox input");
            output = CreateFileW(logPath, 0x40000000, 1, ref inherited, 2, 0x80, IntPtr.Zero);
            Check(output != new IntPtr(-1), "Prepare sandbox output");
            IntPtr self = GetCurrentProcess();
            // Some runtimes close or replace one standard stream without closing the other.
            Check(DuplicateHandle(self, output, self, out errorOutput, 0, true, 2), "Prepare separate sandbox error handle");
            handles = Marshal.AllocHGlobal(3 * IntPtr.Size);
            Marshal.WriteIntPtr(handles, input);
            Marshal.WriteIntPtr(handles, IntPtr.Size, output);
            Marshal.WriteIntPtr(handles, 2 * IntPtr.Size, errorOutput);
            Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x00020002), handles, new IntPtr(3 * IntPtr.Size),
                IntPtr.Zero, IntPtr.Zero), "Constrain inherited handles");
            job = CreateJobObject(IntPtr.Zero, null);
            Check(job != IntPtr.Zero, "Create Windows job");
            JobSetting(job, 9, new ExtendedLimits { Basic = new BasicLimits { Flags = 0x2000 } });
            // Clipboard read/write, system parameters, display switching, desktop switching, and exit Windows.
            JobSetting(job, 4, clipboardWrite ? (uint)0xda : (uint)0xde);
            var variables = new List<string> {
                "APPDATA=" + roaming, "LOCALAPPDATA=" + local, "PATH=" + windows + "\\System32",
                "SystemRoot=" + windows, "TEMP=" + temp, "TMP=" + temp, "USERPROFILE=" + scratch, "WINDIR=" + windows
            };
            if (storage != null || setup || runSetupExe) {
                variables.Add("ALLUSERSPROFILE=" + programData);
                variables.Add("APPDATALOW=" + containerLocal);
                variables.Add("HOME=" + scratch);
                variables.Add("HOMEDRIVE=" + Path.GetPathRoot(scratch).TrimEnd('\\'));
                variables.Add("HOMEPATH=" + scratch.Substring(2));
                variables.Add("PROGRAMDATA=" + programData);
                variables.Add("PUBLIC=" + publicProfile);
                if (runInGame) variables.Add("WEBVIEW2_USER_DATA_FOLDER=" + webview);
            }
            variables.Sort(StringComparer.OrdinalIgnoreCase);
            string block = String.Join("\0", variables) + "\0\0";
            environment = Marshal.StringToHGlobalUni(block);
            var startup = new Startup { Size = (uint)Marshal.SizeOf(typeof(Startup)), Attributes = list,
                Flags = 0x100, Input = input, Output = output, Error = errorOutput };
            string cwd = runInGame || runSetupExe ? Path.GetDirectoryName(file) : (setup ? Path.GetDirectoryName(arguments[2]) : scratch);
            const uint flags = 0x00080000 | 0x400 | 0x08000000 | 4; // Extended startup, Unicode, no console window, suspended.
            Check(CreateProcessW(file, command, IntPtr.Zero, IntPtr.Zero, true, flags, environment, cwd, ref startup, out child),
                "Create suspended sandbox process");
            VerifyToken(child.Process, sid, installedGrant);
            Check(AssignProcessToJobObject(job, child.Process), "Assign isolated process tree");
            Check(ResumeThread(child.Thread) != uint.MaxValue, "Start verified sandbox process");
            resumed = true;
            if (storage != null) cursor = new FullscreenCursor(window => WindowProcessInJob(window, job) != 0);
            Console.WriteLine("STARTED " + child.Id);
            if (expectWindow) {
                var elapsed = Stopwatch.StartNew();
                long steamOnlySince = -1;
                long rawHandle;
                var focusOwner = Int64.TryParse(Environment.GetEnvironmentVariable("PINELAUNCHER_FOCUS_OWNER"), out rawHandle)
                    ? new IntPtr(rawHandle) : IntPtr.Zero;
                while (true) {
                    if (storage != null && StopRequested(stopMarker, job, ref stopping)) return CaptureStoppedSession(storage, job);
                    int storageIssue = StorageCheck(storage, job, false);
                    if (storageIssue != 0) return storageIssue;
                    bool steamVisible, crashDialog;
                    int visible = FindVisibleWindow(job, focusOwner, out steamVisible, out crashDialog);
                    if (crashDialog) {
                        Console.Error.WriteLine("The game showed an unhandled exception during startup.");
                        ReadLog(logPath);
                        return 246;
                    }
                    if (visible != 0) { Console.WriteLine("VISIBLE " + visible); break; }
                    if (!steamVisible) steamOnlySince = -1;
                    else if (steamOnlySince == -1) steamOnlySince = elapsed.ElapsedMilliseconds;
                    else if (elapsed.ElapsedMilliseconds - steamOnlySince >= 2500 &&
                        WaitForSingleObject(child.Process, 0) == 0) {
                        Console.Error.WriteLine("This game handed startup to Steam. PineLauncher’s isolated session cannot use your signed-in Steam client.");
                        return 253;
                    }
                    if (!ActiveChildren(job)) {
                        storageIssue = StorageCheck(storage, job, true);
                        if (storageIssue != 0) return storageIssue;
                        uint code;
                        Check(GetExitCodeProcess(child.Process, out code), "Read sandbox exit code");
                        Console.Error.WriteLine("The program closed before opening a visible game window. Exit: " + ExitCode(code) + ".");
                        ReadLog(logPath);
                        return code == 0 ? 252 : unchecked((int)code);
                    }
                    if (elapsed.Elapsed.TotalSeconds >= 60) {
                        Console.Error.WriteLine("No game window opened within 60 seconds. PineLauncher stopped the isolated session. This program may need resources unavailable inside AppContainer.");
                        ReadLog(logPath);
                        return 251;
                    }
                    Thread.Sleep(125);
                }
            }
            if (storage == null && Environment.GetEnvironmentVariable("PINELAUNCHER_ARCHIVE_PROGRESS") == "1") {
                uint wait;
                int lastPercent = -1;
                while ((wait = WaitForSingleObject(child.Process, 250)) == 258) {
                    var entries = Regex.Matches(TailLog(logPath), @"(?:^|[\r\n\x08])\s*(\d{1,3})%");
                    int percent;
                    if (entries.Count > 0 && Int32.TryParse(entries[entries.Count - 1].Groups[1].Value, out percent) &&
                        percent > lastPercent && percent <= 100) {
                        lastPercent = percent;
                        Console.WriteLine("PROGRESS " + percent);
                    }
                }
                Check(wait == 0, "Wait for sandbox process");
            }
            else if (storage == null) Check(WaitForSingleObject(child.Process, uint.MaxValue) == 0, "Wait for sandbox process");
            else {
                uint wait;
                while ((wait = WaitForSingleObject(child.Process, 125)) == 258) {
                    if (StopRequested(stopMarker, job, ref stopping)) return CaptureStoppedSession(storage, job);
                    int storageIssue = StorageCheck(storage, job, false);
                    if (storageIssue != 0) return storageIssue;
                }
                Check(wait == 0, "Wait for sandbox process");
            }
            uint result;
            Check(GetExitCodeProcess(child.Process, out result), "Read sandbox exit code");
            if (storage != null && stopping != null && result != 0 && !ActiveChildren(job))
                return CaptureStoppedSession(storage, job);
            if (result == 0 || (storage != null && !ActiveChildren(job))) {
                while (ActiveChildren(job)) {
                    if (storage != null && StopRequested(stopMarker, job, ref stopping)) return CaptureStoppedSession(storage, job);
                    int storageIssue = StorageCheck(storage, job, false);
                    if (storageIssue != 0) return storageIssue;
                    Thread.Sleep(125);
                }
                int finalIssue = StorageCheck(storage, job, true);
                if (finalIssue != 0) return finalIssue;
                if (storage != null) {
                    storage.Capture();
                    Console.WriteLine("STORAGE_CAPTURED");
                }
            }
            if (result != 0) {
                CloseHandle(output);
                output = new IntPtr(-1);
                CloseHandle(errorOutput);
                errorOutput = IntPtr.Zero;
                Console.Error.WriteLine("The sandboxed program exited with " + ExitCode(result) + ".");
                ReadLog(logPath);
            }
            return unchecked((int)result);
        } finally {
            if (cursor != null) cursor.Dispose();
            if (child.Process != IntPtr.Zero && !resumed) TerminateProcess(child.Process, 1);
            if (job != IntPtr.Zero) CloseHandle(job);
            if (child.Process != IntPtr.Zero) CloseHandle(child.Process);
            if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
            if (environment != IntPtr.Zero) Marshal.FreeHGlobal(environment);
            if (output != new IntPtr(-1)) CloseHandle(output);
            if (errorOutput != IntPtr.Zero) CloseHandle(errorOutput);
            if (input != new IntPtr(-1)) CloseHandle(input);
            if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
            if (tokenData != IntPtr.Zero) Marshal.FreeHGlobal(tokenData);
            if (initialized) DeleteProcThreadAttributeList(list);
            if (list != IntPtr.Zero) Marshal.FreeHGlobal(list);
            if (installedGrant) {
                var identity = new SecurityIdentifier(sid);
                try { SetGrant(readOnly, identity, FileSystemRights.ReadAndExecute, true); }
                catch (Exception error) { Console.Error.WriteLine("Could not remove the expired game access rule: " + error.Message); }
            }
            if (storage != null && storage.Preferences != null) {
                try { storage.Preferences.Dispose(); }
                catch (Exception error) { Console.Error.WriteLine("Could not clean up the isolated preferences: " + error.Message); }
            }
            if (sid != IntPtr.Zero) { FreeSid(sid); DeleteAppContainerProfile(profile); }
        }
    }

    static void ReadLog(string path) {
        string tail = TailLog(path);
        if (tail.Length > 0) Console.Error.WriteLine(tail);
    }

    static string TailLog(string path) {
        try {
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite)) {
                if (stream.Length > 6000) stream.Seek(-6000, SeekOrigin.End);
                using (var reader = new StreamReader(stream)) {
                    var buffer = new char[6000];
                    int count = reader.ReadBlock(buffer, 0, buffer.Length);
                    return new String(buffer, 0, count);
                }
            }
        } catch (IOException) { return ""; }
        catch (UnauthorizedAccessException) { return ""; }
    }

    static int Main(string[] args) {
        try {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);
            if (args.Length == 1 && args[0] == "--version") { Console.WriteLine("PineRunner AppContainer 6"); return 0; }
            if (args.Length == 3 && args[0] == "--stage") { Stage(args[1], args[2]); Console.WriteLine("STAGED"); return 0; }
            if (args.Length == 3 && args[0] == "--stage-file") { StageFile(args[1], args[2]); Console.WriteLine("STAGED"); return 0; }
            if (args.Length == 2 && args[0] == "--check-folder") { CheckFolder(args[1]); Console.WriteLine("VERIFIED"); return 0; }
            if (args.Length == 3 && args[0] == "--publish") { Publish(args[1], args[2]); Console.WriteLine("COPIED"); return 0; }
            if (args.Length == 4 && args[0] == "--migrate-preferences") {
                RequireStandardUser();
                CheckPlainPath(args[1]);
                UnityPreferences.Migrate(args[1], args[2], args[3], CheckPlainPath);
                Console.WriteLine("MIGRATED");
                return 0;
            }
            bool installed = args.Length == 7 && args[0] == "--play-installed";
            if (installed || args.Length >= 6 && (args[0] == "--play-storage" ||
                args[0] == "--play-storage-clipboard-write")) {
                long limit;
                if (!long.TryParse(args[1], out limit) || limit < 0 || (args[2] != "keep" && args[2] != "temporary"))
                    throw new ArgumentException("The game storage settings are invalid.");
                if (args[3] != "-") CheckFolder(args[3]);
                CheckFolder(args[4]);
                var storage = new GameStorage(args[4], args[3], limit, args[2] == "keep", !installed);
                var arguments = new string[installed ? 2 : args.Length - 4];
                Array.Copy(args, 4, arguments, 0, arguments.Length);
                return Run(arguments, true, storage, args[0] == "--play-storage-clipboard-write", installed ? args[6] : null);
            }
            bool expectWindow = args.Length > 0 && args[0] == "--window";
            if (expectWindow) {
                string[] remaining = new string[args.Length - 1];
                Array.Copy(args, 1, remaining, 0, remaining.Length);
                args = remaining;
            }
            if (args.Length < 2) throw new ArgumentException("Expected a staging folder and executable.");
            return Run(args, expectWindow, null);
        } catch (Exception error) {
            Console.Error.WriteLine(error.Message);
            return 250;
        }
    }
}

