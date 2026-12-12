using System;
using System.IO;
using System.Security.AccessControl;
using System.Windows.Forms;

class Fixture {
    static void Blocked(string operation, Action action) {
        try { action(); }
        catch (UnauthorizedAccessException) { return; }
        throw new InvalidOperationException("Unexpected access: " + operation);
    }

    [STAThread] static void Main() {
        try {
            string game = AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar);
            string asset = Path.Combine(game, "asset.txt");
            string host = Path.Combine(Path.GetDirectoryName(game), "host-private.txt");
            if (File.ReadAllText(asset) != "original") throw new InvalidOperationException("Game files are not readable.");
            Blocked("write asset", () => File.WriteAllText(asset, "modified"));
            Blocked("delete asset", () => File.Delete(asset));
            Blocked("create file", () => File.WriteAllText(Path.Combine(game, "new.txt"), "modified"));
            Blocked("read adjacent private file", () => File.ReadAllText(host));
            Blocked("change asset permissions", () => {
                var acl = File.GetAccessControl(asset);
                acl.SetAccessRuleProtection(true, false);
                File.SetAccessControl(asset, acl);
            });
            string save = Path.Combine(Environment.GetEnvironmentVariable("APPDATA"), "PineReadOnly", "count.txt");
            Directory.CreateDirectory(Path.GetDirectoryName(save));
            int count = File.Exists(save) ? Int32.Parse(File.ReadAllText(save)) : 0;
            File.WriteAllText(save, (count + 1).ToString());
        } catch (Exception error) { Console.Error.WriteLine(error); Environment.Exit(7); }
        var window = new Form { Text = "Read-only PineLauncher fixture", Width = 480, Height = 190 };
        var timer = new Timer { Interval = 750 };
        timer.Tick += delegate { window.Close(); };
        window.Shown += delegate { timer.Start(); };
        Application.Run(window);
    }
}
