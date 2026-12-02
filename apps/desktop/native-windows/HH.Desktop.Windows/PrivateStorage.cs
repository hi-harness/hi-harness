using System;
using System.IO;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;

namespace HH.Desktop.Windows;

internal static class PrivateStorage
{
    internal static string Root(bool installed)
    {
        var name = WindowsEdition.Workspace == "public" ? "hiharness" : "HH";
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            installed ? name : name + "-Development");
    }

    public static string PrepareWorkspace(string profile, bool installed = false)
    {
        var root = Root(installed);
        var parent = Path.Combine(root, "workspaces");
        foreach (var path in new[] { root, parent })
        {
            var info = Directory.CreateDirectory(path);
            if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new IOException("workspace_reparse_point");
        }
        var directory = new DirectoryInfo(Path.Combine(parent, profile));
        using var identity = WindowsIdentity.GetCurrent();
        var user = identity.User ?? throw new InvalidOperationException("current_user_required");
        var system = new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null);
        var acl = new DirectorySecurity();
        acl.SetOwner(user);
        acl.SetAccessRuleProtection(true, false);
        foreach (var sid in new[] { user, system })
            acl.AddAccessRule(new FileSystemAccessRule(sid, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                PropagationFlags.None, AccessControlType.Allow));
        if (!directory.Exists)
        {
            directory.Create(acl);
            directory.Refresh();
        }
        if ((directory.Attributes & FileAttributes.ReparsePoint) != 0)
            throw new IOException("workspace_reparse_point");
        var actual = directory.GetAccessControl();
        if (!user.Equals(actual.GetOwner(typeof(SecurityIdentifier))) || !actual.AreAccessRulesProtected)
            throw new IOException("workspace_permissions_invalid");
        foreach (FileSystemAccessRule rule in actual.GetAccessRules(true, true, typeof(SecurityIdentifier)))
            if (rule.AccessControlType == AccessControlType.Allow &&
                !user.Equals(rule.IdentityReference) && !system.Equals(rule.IdentityReference))
                throw new IOException("workspace_permissions_invalid");
        return directory.FullName;
    }

    public static int Transform(bool protect, string entropy)
    {
        try
        {
            using var input = Console.OpenStandardInput();
            using var buffer = new MemoryStream();
            var chunk = new byte[8192];
            for (int read; (read = input.Read(chunk)) > 0;)
            {
                if (buffer.Length + read > 1024 * 1024) return 1;
                buffer.Write(chunk, 0, read);
            }
            var bytes = buffer.ToArray();
            var scope = Convert.FromHexString(entropy);
            var result = protect
                ? ProtectedData.Protect(bytes, scope, DataProtectionScope.CurrentUser)
                : ProtectedData.Unprotect(bytes, scope, DataProtectionScope.CurrentUser);
            using var output = Console.OpenStandardOutput();
            output.Write(result);
            return 0;
        }
        catch (CryptographicException) { return 1; }
    }
}
