using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

internal sealed class GameStorage
{
    const long Reserve = 512L * 1024 * 1024;
    const int MaxEntries = 200000;
    internal const int LimitExit = 247;
    internal const int DiskExit = 248;
    static readonly Regex UnsafeName = new Regex(@"[\x00-\x1f<>:""/|?*]|[. ]$|^(CON|PRN|AUX|NUL|COM[1-9\u00B9\u00B2\u00B3]|LPT[1-9\u00B9\u00B2\u00B3])(\s*\.|$)",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    static readonly HashSet<string> Programs = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        ".exe", ".dll", ".asi", ".com", ".bat", ".cmd", ".ps1", ".sys", ".scr", ".cpl", ".msi", ".ocx", ".iso", ".cue"
    };
    static readonly string[] ProfileCaches = {
        @"AppData\Local\D3DSCache", @"AppData\Local\NVIDIA\DXCache", @"AppData\Local\NVIDIA\GLCache",
        @"ProgramData\Microsoft\Windows\Caches"
    };

    sealed class Item {
        internal string Path, Relative;
        internal long Length, Modified, Created;
    }

    readonly string game, scratch, log, capture, previous;
    readonly long limit;
    readonly bool retain;
    readonly bool trackGame;
    readonly DriveInfo drive;
    readonly Dictionary<string, Item> original = new Dictionary<string, Item>(StringComparer.OrdinalIgnoreCase);
    readonly Stopwatch clock = Stopwatch.StartNew();
    long lastCheck = -750;
    long retainedGameBytes;
    string packages, package;

    internal GameStorage(string root, string previous, long limit, bool retain, bool trackGame = true) {
        this.previous = previous;
        this.limit = limit;
        this.retain = retain;
        this.trackGame = trackGame;
        game = Path.Combine(root, "game");
        scratch = Path.Combine(root, "scratch");
        log = Path.Combine(root, "game-output.log");
        capture = Path.Combine(root, "captured-storage");
        drive = new DriveInfo(Path.GetPathRoot(root));
    }

    internal string Log { get { return log; } }
    internal UnityPreferences Preferences { get; set; }
    internal string PreviousPreferences {
        get { return previous == "-" ? null : Path.Combine(previous, UnityPreferences.Snapshot); }
    }

    static string Extended(string path) { return @"\\?\" + path; }

    static IEnumerable<Item> Files(string folder, bool running) {
        var pending = new Stack<Tuple<string, string>>();
        pending.Push(Tuple.Create(Extended(folder), ""));
        int count = 0;
        while (pending.Count != 0) {
            var pair = pending.Pop();
            FileSystemInfo[] entries;
            try { entries = new DirectoryInfo(pair.Item1).GetFileSystemInfos(); }
            catch (DirectoryNotFoundException) { if (running) continue; throw; }
            foreach (var entry in entries) {
                if (++count > MaxEntries) throw new InvalidOperationException("The game workspace contains too many files.");
                if (UnsafeName.IsMatch(entry.Name) ||
                    (entry.Attributes & (FileAttributes.ReparsePoint | FileAttributes.Offline | FileAttributes.Encrypted | FileAttributes.Device)) != 0)
                    continue;
                string relative = Path.Combine(pair.Item2, entry.Name);
                var directory = entry as DirectoryInfo;
                if (directory != null) {
                    pending.Push(Tuple.Create(entry.FullName, relative));
                    continue;
                }
                long? length = null;
                try { length = ((FileInfo)entry).Length; }
                catch (FileNotFoundException) { if (!running) throw; }
                catch (DirectoryNotFoundException) { if (!running) throw; }
                if (length.HasValue)
                    yield return new Item { Path = entry.FullName, Relative = relative, Length = length.Value,
                        Modified = entry.LastWriteTimeUtc.Ticks, Created = entry.CreationTimeUtc.Ticks };
            }
        }
    }

    static void Copy(Item input, string target, byte[] buffer, bool replace) {
        string destination = Extended(target);
        Directory.CreateDirectory(Path.GetDirectoryName(destination));
        using (var reader = new FileStream(input.Path, FileMode.Open, FileAccess.Read, FileShare.Read, 65536, FileOptions.SequentialScan)) {
            if (!PineRunner.IsPlainSaveFile(reader.SafeFileHandle.DangerousGetHandle())) return;
            using (var writer = new FileStream(destination, replace ? FileMode.Create : FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536)) {
                int read;
                while ((read = reader.Read(buffer, 0, buffer.Length)) != 0) writer.Write(buffer, 0, read);
            }
        }
    }

    static void Restore(string source, string destination, byte[] buffer, bool changes, bool profile = false) {
        if (!Directory.Exists(source)) return;
        foreach (var file in Files(source, false)) {
            if (changes && Programs.Contains(Path.GetExtension(file.Relative))) continue;
            if (profile && ProfileCache(file.Relative)) continue;
            Copy(file, Path.Combine(destination, file.Relative), buffer, changes);
        }
    }

    internal void Prepare(string profile) {
        if (trackGame) foreach (var file in Files(game, false)) original.Add(file.Relative, file);
        packages = Path.Combine("AppData", "Local", "Packages");
        package = Path.Combine(packages, profile.ToLowerInvariant());
        Directory.CreateDirectory(scratch);
        if (previous == "-") return;
        var buffer = new byte[1024 * 1024];
        string savedProfile = Path.Combine(previous, "profile");
        if (!Directory.Exists(savedProfile)) {
            Restore(previous, scratch, buffer, false, true);
            MigrateLocalFiles(previous, buffer);
            return;
        }
        Restore(savedProfile, scratch, buffer, false, true);
        Restore(Path.Combine(previous, "package"), Path.Combine(scratch, package), buffer, false);
        if (!File.Exists(Path.Combine(previous, "storage-v2"))) MigrateLocalFiles(savedProfile, buffer);
        string changes = Path.Combine(previous, "changes");
        if (trackGame) Restore(changes, game, buffer, true);
        else if (Directory.Exists(changes)) foreach (var file in Files(changes, false)) retainedGameBytes += file.Length;
    }

    void MigrateLocalFiles(string savedProfile, byte[] buffer) {
        string local = Path.Combine(savedProfile, "AppData", "Local");
        if (!Directory.Exists(local)) return;
        foreach (var file in Files(local, false)) {
            if (Under(file.Relative, "Packages") || ProfileCache(Path.Combine("AppData", "Local", file.Relative))) continue;
            string target = Path.Combine(scratch, package, "AC", file.Relative);
            if (!File.Exists(Extended(target))) Copy(file, target, buffer, false);
        }
    }

    bool Changed(Item file) {
        Item baseline;
        return !original.TryGetValue(file.Relative, out baseline) || file.Length != baseline.Length ||
            file.Modified != baseline.Modified || file.Created != baseline.Created;
    }

    static bool Under(string relative, string directory) {
        return relative.StartsWith(directory + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    static bool ProfileCache(string relative) {
        foreach (var cache in ProfileCaches) if (Under(relative, cache)) return true;
        return false;
    }

    internal int Check(bool final) {
        long interval = original.Count >= 10000 ? 5000 : 750;
        if (!final && clock.ElapsedMilliseconds - lastCheck < interval) return 0;
        lastCheck = clock.ElapsedMilliseconds;
        if (drive.AvailableFreeSpace < Reserve) return DiskExit;
        long preferenceBytes = Preferences == null ? 0 : Preferences.Size();
        if (limit == 0) return 0;
        long used = preferenceBytes + retainedGameBytes + (File.Exists(log) ? new FileInfo(log).Length : 0);
        foreach (var file in Files(scratch, !final)) used += file.Length;
        if (trackGame) foreach (var file in Files(game, !final)) if (Changed(file)) used += file.Length;
        if (used <= limit) return 0;
        Console.WriteLine("STORAGE_LIMIT " + used);
        return LimitExit;
    }

    internal void Capture() {
        if (!retain) return;
        var buffer = new byte[1024 * 1024];
        string profile = Path.Combine(capture, "profile");
        Directory.CreateDirectory(profile);
        File.WriteAllText(Path.Combine(capture, "storage-v2"), "");
        string preferences = Path.Combine(capture, UnityPreferences.Snapshot);
        if (Preferences != null) Preferences.Capture(preferences);
        else if (PreviousPreferences != null && File.Exists(PreviousPreferences)) {
            var old = new FileInfo(PreviousPreferences);
            if (old.Length <= UnityPreferences.MaxBytes && (old.Attributes & FileAttributes.ReparsePoint) == 0) old.CopyTo(preferences);
        }
        foreach (var file in Files(scratch, false)) {
            if (Under(file.Relative, package)) {
                string relative = file.Relative.Substring(package.Length + 1);
                if (!Under(relative, Path.Combine("AC", "Temp")))
                    Copy(file, Path.Combine(capture, "package", relative), buffer, false);
            } else if (!Under(file.Relative, packages) && !ProfileCache(file.Relative)) {
                Copy(file, Path.Combine(profile, file.Relative), buffer, false);
            }
        }
        string changedFiles = Path.Combine(capture, "changes");
        if (!trackGame && previous != "-") Restore(Path.Combine(previous, "changes"), changedFiles, buffer, true);
        if (trackGame) foreach (var file in Files(game, false)) {
            if (Changed(file) && !Programs.Contains(Path.GetExtension(file.Relative)))
                Copy(file, Path.Combine(changedFiles, file.Relative), buffer, false);
        }
    }
}
