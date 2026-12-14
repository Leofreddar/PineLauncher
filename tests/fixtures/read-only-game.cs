using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.AccessControl;
using System.Windows.Forms;
using Microsoft.Win32;

class Fixture {
    [DllImport("shell32.dll")] static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);

    static void CheckProfileStorage(int expected) {
        var localLow = new Guid("A520A1A4-1780-4FF6-BD18-167343C5AF16");
        IntPtr path;
        Marshal.ThrowExceptionForHR(SHGetKnownFolderPath(ref localLow, 0, IntPtr.Zero, out path));
        string directory;
        try { directory = Marshal.PtrToStringUni(path); }
        finally { Marshal.FreeCoTaskMem(path); }
        if (!directory.StartsWith(Environment.GetEnvironmentVariable("USERPROFILE") + "\\", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("LocalLow returned a host directory.");
        var current = Path.Combine(directory, "PineReadOnly", "progress.txt");
        Directory.CreateDirectory(Path.GetDirectoryName(current));
        if (expected > 0 && File.ReadAllText(current) != expected.ToString())
            throw new InvalidOperationException("The private LocalLow save was not restored.");
        File.WriteAllText(current, (expected + 1).ToString());
        var cache = Path.Combine(Environment.GetEnvironmentVariable("USERPROFILE"), @"AppData\Local\NVIDIA\DXCache");
        Directory.CreateDirectory(cache);
        File.WriteAllText(Path.Combine(cache, "fixture.cache"), "rebuildable");
    }

    static void Blocked(string operation, Action action) {
        try { action(); }
        catch (UnauthorizedAccessException) { return; }
        catch (SecurityException) { return; }
        throw new InvalidOperationException("Unexpected access: " + operation);
    }

    static void CheckPreferences(string game, int count) {
        string info = Path.Combine(game, "Fixture_Data", "app.info");
        if (!File.Exists(info)) return;
        var names = File.ReadAllLines(info);
        string company = @"Software\AppDataLow\Software\" + names[0] + @"\";
        using (var preferences = Registry.CurrentUser.OpenSubKey(company + names[1],
            RegistryKeyPermissionCheck.ReadWriteSubTree, RegistryRights.ReadKey | RegistryRights.SetValue)) {
            if (preferences == null || (int)preferences.GetValue("Count", 0) != count)
                throw new InvalidOperationException("The preferences snapshot was not restored.");
            preferences.SetValue("Count", count + 1);
            preferences.SetValue("Text", "private data");
            Blocked("create nested preferences key", () => preferences.CreateSubKey("Forbidden").Dispose());
        }
        try {
            using (var other = Registry.CurrentUser.OpenSubKey(company + "Protected", true)) {
                if (other != null) throw new InvalidOperationException("The game can access an existing settings key.");
            }
        } catch (UnauthorizedAccessException) {} catch (SecurityException) {}
    }

    [STAThread] static void Main() {
        bool ignoreClose = false;
        try {
            string game = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
            string asset = Path.Combine(game, "asset.txt");
            string host = Path.Combine(Path.GetDirectoryName(game), "host-private.txt");
            if (File.ReadAllText(asset) != "original") throw new InvalidOperationException("Game files are not readable.");
            bool writableCopy = File.Exists(Path.Combine(game, "relative-save.txt"));
            if (!writableCopy) {
                Blocked("write asset", () => File.WriteAllText(asset, "modified"));
                Blocked("delete asset", () => File.Delete(asset));
                Blocked("create file", () => File.WriteAllText(Path.Combine(game, "new.txt"), "modified"));
                Blocked("change asset permissions", () => {
                    var acl = File.GetAccessControl(asset);
                    acl.SetAccessRuleProtection(true, false);
                    File.SetAccessControl(asset, acl);
                });
            }
            if (!writableCopy) Blocked("read adjacent private file", () => File.ReadAllText(host));
            string save = Path.Combine(Environment.GetEnvironmentVariable("APPDATA"), "PineReadOnly", "count.txt");
            Directory.CreateDirectory(Path.GetDirectoryName(save));
            int count = File.Exists(save) ? Int32.Parse(File.ReadAllText(save)) : 0;
            if (writableCopy) {
                string destination = Path.Combine(game, @"saves\deep\checkpoint.bin");
                Directory.CreateDirectory(Path.GetDirectoryName(destination));
                if (File.Exists(destination)) {
                    if (File.ReadAllText(destination) != count.ToString()) throw new InvalidOperationException("Relative save was not restored.");
                    File.Delete(destination);
                }
                File.WriteAllText(destination + ".tmp", (count + 1).ToString());
                File.Move(destination + ".tmp", destination);
            }
            CheckPreferences(game, count);
            CheckProfileStorage(count);
            File.WriteAllText(save, (count + 1).ToString());
            ignoreClose = File.Exists(Path.Combine(game, "force-stop.txt"));
        } catch (Exception error) { Console.Error.WriteLine(error); Environment.Exit(7); }
        bool crashDialog = File.Exists(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "crash-dialog.txt"));
        var window = new Form { Text = crashDialog ? "Unhandled Exception" : "Read-only PineLauncher fixture", Width = 480, Height = 190 };
        var timer = new Timer { Interval = 750 };
        timer.Tick += delegate { window.Close(); };
        if (ignoreClose) window.FormClosing += (sender, args) => args.Cancel = true;
        else window.Shown += delegate { timer.Start(); };
        Application.Run(window);
    }
}
