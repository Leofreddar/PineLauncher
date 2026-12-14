using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

internal sealed class UnityPreferences : IDisposable
{
    internal const string Snapshot = "unity-preferences.bin";
    const string LowSoftware = @"Software\AppDataLow\Software";
    internal const int MaxBytes = 2 * 1024 * 1024;
    const int MaxValues = 512;
    const int Magic = 0x31504655;
    static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    static readonly Regex Segment = new Regex(@"\A[\p{L}\p{N}][\p{L}\p{N}\p{M} ._()&'-]{0,95}\z", RegexOptions.CultureInvariant);
    static readonly HashSet<string> SystemNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
        "Microsoft", "Windows", "Classes", "Policies"
    };
    static readonly RegistryRights WritePreferences = RegistryRights.ReadKey | RegistryRights.SetValue;

    readonly RegistryKey parent, key;
    readonly string product, identity;
    readonly RegistryAccessRule rule;

    [StructLayout(LayoutKind.Sequential)]
    struct SecurityAttributes {
        internal int Size;
        internal IntPtr Descriptor;
        internal int Inherit;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint version, out IntPtr descriptor, out uint size);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    static extern int RegCreateKeyExW(SafeRegistryHandle parent, string subkey, uint reserved, string type, uint options, uint access,
        ref SecurityAttributes security, out SafeRegistryHandle opened, out uint disposition);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    static extern int RegQueryInfoKeyW(SafeRegistryHandle key, IntPtr keyClass, IntPtr classSize, IntPtr reserved, out uint subkeys,
        IntPtr maxSubkey, IntPtr maxClass, out uint values, out uint maxValueName, out uint maxValueData, IntPtr descriptor, IntPtr written);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    static extern int RegRenameKey(SafeRegistryHandle key, string subkey, string newName);
    [DllImport("ntdll.dll")]
    static extern int NtQueryKey(SafeRegistryHandle key, int information, IntPtr data, int bytes, out int used);
    [DllImport("advapi32.dll")]
    static extern uint GetSecurityInfo(SafeRegistryHandle key, int type, uint information, IntPtr owner, IntPtr group,
        IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetAce(IntPtr acl, int index, out IntPtr ace);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr pointer);

    static bool ExactName(SafeRegistryHandle handle, string expected) {
        const int bufferSize = 1024;
        IntPtr buffer = Marshal.AllocHGlobal(bufferSize);
        try {
            int used;
            if (NtQueryKey(handle, 3, buffer, bufferSize, out used) != 0 || used < 4 || used > bufferSize) return false;
            int length = Marshal.ReadInt32(buffer);
            return length > 0 && length <= used - 4 && (length & 1) == 0 &&
                String.Equals(Marshal.PtrToStringUni(IntPtr.Add(buffer, 4), length / 2), expected, StringComparison.OrdinalIgnoreCase);
        } finally { Marshal.FreeHGlobal(buffer); }
    }

    static bool LowLabel(SafeRegistryHandle handle) {
        IntPtr acl, descriptor;
        uint error = GetSecurityInfo(handle, 4, 0x10, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out acl, out descriptor);
        try {
            if (error != 0 || acl == IntPtr.Zero) return false;
            for (int i = 0; i < Marshal.ReadInt16(acl, 4); i++) {
                IntPtr ace;
                if (GetAce(acl, i, out ace) && Marshal.ReadByte(ace) == 0x11 &&
                    (Marshal.ReadByte(ace, 1) & 8) == 0 &&
                    new SecurityIdentifier(IntPtr.Add(ace, 8)).Value == "S-1-16-4096") return true;
            }
            return false;
        } finally { if (descriptor != IntPtr.Zero) LocalFree(descriptor); }
    }

    static string[] GameIdentity(string executable, Action<string> verify) {
        string folder = Path.GetDirectoryName(executable);
        string data = Path.Combine(folder, Path.GetFileNameWithoutExtension(executable) + "_Data");
        string info = Path.Combine(data, "app.info");
        if (!File.Exists(info) || !File.Exists(Path.Combine(folder, "UnityPlayer.dll")) ||
            !File.Exists(Path.Combine(data, "globalgamemanagers"))) return null;
        verify(info);
        var bytes = new byte[1024];
        int length = 0;
        using (var stream = new FileStream(info, FileMode.Open, FileAccess.Read, FileShare.Read)) {
            if (stream.Length >= bytes.Length) return null;
            int read;
            while (length < bytes.Length && (read = stream.Read(bytes, length, bytes.Length - length)) != 0) length += read;
        }
        if (length == bytes.Length) return null;
        string text;
        try { text = Utf8.GetString(bytes, 0, length); }
        catch (DecoderFallbackException) { return null; }
        string[] names = text.TrimStart('\ufeff').TrimEnd('\r', '\n').Replace("\r\n", "\n").Split('\n');
        if (names.Length != 2 || !Segment.IsMatch(names[0]) || !Segment.IsMatch(names[1]) ||
            names[0] != names[0].TrimEnd(' ', '.') || names[1] != names[1].TrimEnd(' ', '.') ||
            SystemNames.Contains(names[0])) return null;
        return names;
    }

    static RegistryKey OpenParent(string company, string owner, bool create = true) {
        const RegistryRights rights = RegistryRights.ReadKey | RegistryRights.CreateSubKey;
        string prefix = @"\REGISTRY\USER\" + owner + @"\";
        using (var userSoftware = Registry.CurrentUser.OpenSubKey("Software", RegistryKeyPermissionCheck.ReadWriteSubTree, rights)) {
            if (userSoftware == null || !ExactName(userSoftware.Handle, prefix + "Software")) return null;
            using (var low = create ? userSoftware.CreateSubKey("AppDataLow", RegistryKeyPermissionCheck.ReadWriteSubTree) :
                userSoftware.OpenSubKey("AppDataLow", RegistryKeyPermissionCheck.ReadWriteSubTree, rights)) {
                if (low == null || !ExactName(low.Handle, prefix + @"Software\AppDataLow")) return null;
                using (var software = create ? low.CreateSubKey("Software", RegistryKeyPermissionCheck.ReadWriteSubTree) :
                    low.OpenSubKey("Software", RegistryKeyPermissionCheck.ReadWriteSubTree, rights)) {
                    if (software == null || !ExactName(software.Handle, prefix + LowSoftware)) return null;
                    var parent = create ? software.CreateSubKey(company, RegistryKeyPermissionCheck.ReadWriteSubTree) :
                        software.OpenSubKey(company, RegistryKeyPermissionCheck.ReadWriteSubTree, rights);
                    if (parent == null) return null;
                    if (ExactName(parent.Handle, prefix + LowSoftware + @"\" + company)) return parent;
                    parent.Dispose();
                    return null;
                }
            }
        }
    }

    static bool IsLegacyKey(RegistryKey key, string expected, string owner) {
        if (!ExactName(key.Handle, expected) || !LowLabel(key.Handle) || key.SubKeyCount != 0) return false;
        var acl = key.GetAccessControl(AccessControlSections.Access | AccessControlSections.Owner);
        if (!acl.AreAccessRulesProtected || acl.GetOwner(typeof(SecurityIdentifier)).Value != owner) return false;
        var rules = acl.GetAccessRules(true, true, typeof(SecurityIdentifier));
        if (rules.Count != 2) return false;
        var identities = new HashSet<string>(StringComparer.Ordinal);
        foreach (RegistryAccessRule access in rules) {
            if (access.IsInherited || access.AccessControlType != AccessControlType.Allow ||
                access.RegistryRights != RegistryRights.FullControl || access.InheritanceFlags != InheritanceFlags.None)
                return false;
            identities.Add(access.IdentityReference.Value);
        }
        return identities.SetEquals(new[] { owner, "S-1-5-18" });
    }

    internal static void Migrate(string executable, string approved, string seed, Action<string> verify) {
        var names = GameIdentity(executable, verify);
        string identity = names == null ? "" : names[0] + @"\" + names[1];
        if (identity.Length == 0 || !String.Equals(identity, approved, StringComparison.Ordinal))
            throw new InvalidOperationException("The selected game’s preference location changed.");
        verify(Path.GetDirectoryName(seed));
        string owner;
        using (var user = WindowsIdentity.GetCurrent()) owner = user.User.Value;
        using (var parent = OpenParent(names[0], owner, false))
        using (var key = parent == null ? null : parent.OpenSubKey(names[1], RegistryKeyPermissionCheck.ReadWriteSubTree,
            RegistryRights.ReadKey | RegistryRights.WriteKey | RegistryRights.Delete)) {
            string expected = @"\REGISTRY\USER\" + owner + @"\" + LowSoftware + @"\" + identity;
            if (key == null || !IsLegacyKey(key, expected, owner))
                throw new InvalidOperationException("These existing Windows preferences are outside PineLauncher’s migration scope or still in use.");
            string backup = names[1] + " (PineLauncher backup " + Guid.NewGuid().ToString("N") + ")";
            string temporary = seed + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try {
                WriteSnapshot(key, identity, temporary);
                File.Move(temporary, seed);
            } finally { File.Delete(temporary); }
            int status = RegRenameKey(key.Handle, null, backup);
            if (status != 0) {
                File.Delete(seed);
                throw new Win32Exception(status, "Windows could not move the old preferences to their backup.");
            }
        }
    }

    internal static UnityPreferences TryOpen(string executable, SecurityIdentifier container, string snapshot, Action<string> verify) {
        var names = GameIdentity(executable, verify);
        if (names == null) return null;
        string owner;
        using (var user = WindowsIdentity.GetCurrent()) owner = user.User.Value;
        RegistryKey parent = OpenParent(names[0], owner);
        if (parent == null) {
            Console.WriteLine("PREFERENCES_UNAVAILABLE");
            return null;
        }
        bool adopted = false;
        try {
            string sddl = "D:P(A;;KA;;;SY)(A;;KA;;;" + owner + ")S:(ML;;NW;;;LW)";
            IntPtr descriptor;
            uint size;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, out size))
                throw new Win32Exception(Marshal.GetLastWin32Error(), "Could not prepare isolated Unity preferences.");
            try {
                var security = new SecurityAttributes { Size = Marshal.SizeOf(typeof(SecurityAttributes)), Descriptor = descriptor };
                SafeRegistryHandle handle;
                uint disposition;
                int status = RegCreateKeyExW(parent.Handle, names[1], 0, null,
                    1, (uint)(WritePreferences | RegistryRights.ChangePermissions), ref security, out handle, out disposition);
                string identity = names[0] + @"\" + names[1];
                string expected = @"\REGISTRY\USER\" + owner + @"\" + LowSoftware + @"\" + identity;
                if (status != 0) {
                    if (handle != null) handle.Dispose();
                    Console.WriteLine("PREFERENCES_UNAVAILABLE");
                    return null;
                }
                var key = RegistryKey.FromHandle(handle, RegistryView.Registry64);
                if (disposition != 1) {
                    using (key) Console.WriteLine(IsLegacyKey(key, expected, owner) ?
                        "PREFERENCES_MIGRATABLE " + identity : "PREFERENCES_UNAVAILABLE");
                    return null;
                }
                try {
                    if (!ExactName(handle, expected) || !LowLabel(handle))
                        throw new InvalidOperationException("Windows could not verify the isolated Unity preferences key.");
                    var result = new UnityPreferences(parent, key, names[1], identity, container);
                    result.Restore(snapshot, verify);
                    var acl = key.GetAccessControl(AccessControlSections.Access);
                    acl.AddAccessRule(result.rule);
                    key.SetAccessControl(acl);
                    adopted = true;
                    return result;
                } finally {
                    if (!adopted) {
                        key.Dispose();
                        parent.DeleteSubKey(names[1], false);
                    }
                }
            } finally { LocalFree(descriptor); }
        } finally { if (!adopted) parent.Dispose(); }
    }

    UnityPreferences(RegistryKey parent, RegistryKey key, string product, string identity, SecurityIdentifier container) {
        this.parent = parent;
        this.key = key;
        this.product = product;
        this.identity = identity;
        rule = new RegistryAccessRule(container, WritePreferences, AccessControlType.Allow);
    }

    internal long Size() { return Measure(key); }

    static long Measure(RegistryKey key) {
        uint subkeys, count, name, data;
        int status = RegQueryInfoKeyW(key.Handle, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, out subkeys,
            IntPtr.Zero, IntPtr.Zero, out count, out name, out data, IntPtr.Zero, IntPtr.Zero);
        long estimated = 512 + count * (8L + name * 3L + data * 2L);
        if (status != 0 || subkeys != 0 || count > MaxValues || estimated > MaxBytes)
            throw new InvalidOperationException("The game exceeded the isolated Unity preferences limit.");
        return estimated;
    }

    static byte[] ReadBytes(BinaryReader input, int max) {
        int length = input.ReadInt32();
        if (length < 0 || length > max || length > input.BaseStream.Length - input.BaseStream.Position)
            throw new InvalidDataException("A saved preference is invalid.");
        return input.ReadBytes(length);
    }

    static void WriteBytes(BinaryWriter output, byte[] bytes) {
        output.Write(bytes.Length);
        output.Write(bytes);
    }

    void Restore(string file, Action<string> verify) {
        if (file == null || !File.Exists(file)) return;
        verify(file);
        using (var input = new BinaryReader(new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))) {
            if (input.BaseStream.Length > MaxBytes || input.ReadInt32() != Magic) throw new InvalidDataException("The saved preferences are invalid.");
            if (!String.Equals(Utf8.GetString(ReadBytes(input, 576)), identity, StringComparison.Ordinal)) return;
            int count = input.ReadInt32();
            if (count < 0 || count > MaxValues) throw new InvalidDataException("The saved preferences are invalid.");
            for (int i = 0; i < count; i++) {
                string name = Utf8.GetString(ReadBytes(input, 16384));
                if (name.IndexOf('\0') >= 0) throw new InvalidDataException("A saved preference name is invalid.");
                RegistryValueKind kind = (RegistryValueKind)input.ReadInt32();
                switch (kind) {
                    case RegistryValueKind.String: key.SetValue(name, Utf8.GetString(ReadBytes(input, MaxBytes)), kind); break;
                    case RegistryValueKind.DWord: key.SetValue(name, input.ReadInt32(), kind); break;
                    case RegistryValueKind.QWord: key.SetValue(name, input.ReadInt64(), kind); break;
                    case RegistryValueKind.Binary: key.SetValue(name, ReadBytes(input, MaxBytes), kind); break;
                    default: throw new InvalidDataException("A saved preference type is unsupported.");
                }
            }
            if (input.BaseStream.Position != input.BaseStream.Length) throw new InvalidDataException("The saved preferences are invalid.");
        }
    }

    internal void Capture(string file) { WriteSnapshot(key, identity, file); }

    static void WriteSnapshot(RegistryKey key, string identity, string file) {
        Measure(key);
        var values = new List<string>();
        foreach (var name in key.GetValueNames()) {
            var kind = key.GetValueKind(name);
            if (kind == RegistryValueKind.String || kind == RegistryValueKind.DWord ||
                kind == RegistryValueKind.QWord || kind == RegistryValueKind.Binary) values.Add(name);
        }
        using (var output = new BinaryWriter(new FileStream(file, FileMode.CreateNew, FileAccess.Write, FileShare.None))) {
            output.Write(Magic);
            WriteBytes(output, Utf8.GetBytes(identity));
            output.Write(values.Count);
            foreach (var name in values) {
                WriteBytes(output, Utf8.GetBytes(name));
                var kind = key.GetValueKind(name);
                output.Write((int)kind);
                var value = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
                switch (kind) {
                    case RegistryValueKind.String: WriteBytes(output, Utf8.GetBytes((string)value)); break;
                    case RegistryValueKind.DWord: output.Write((int)value); break;
                    case RegistryValueKind.QWord: output.Write((long)value); break;
                    case RegistryValueKind.Binary: WriteBytes(output, (byte[])value); break;
                }
            }
            if (output.BaseStream.Position > MaxBytes) throw new InvalidDataException("The saved preferences are too large.");
        }
    }

    public void Dispose() {
        using (parent)
        using (key) {
            try { parent.DeleteSubKey(product, false); }
            catch {
                var acl = key.GetAccessControl(AccessControlSections.Access);
                acl.RemoveAccessRuleSpecific(rule);
                key.SetAccessControl(acl);
                throw;
            }
        }
    }
}
