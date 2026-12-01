using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

// Windows does not execute shebangs. Run the fixture with the test's Node binary
// and tie its lifetime to this executable, including forced cancellation.
internal static class FixtureCli
{
    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeFileHandle CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int type, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, IntPtr process);

    static int Main()
    {
        var assembly = Assembly.GetExecutingAssembly();
        using (var resource = new StreamReader(assembly.GetManifestResourceStream("fixture")))
        using (var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero))
        {
            var limits = new ExtendedLimits { Basic = new BasicLimits { Flags = 0x2000 } };
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)))
                throw new Win32Exception();
            var raw = Environment.CommandLine;
            var end = raw[0] == '"' ? raw.IndexOf('"', 1) + 1 : raw.IndexOf(' ');
            var start = new ProcessStartInfo(resource.ReadLine()) { UseShellExecute = false };
            start.Arguments = "-e \"process.argv.splice(1,0,process.env.HH_TEST_CLI);new Function('require',process.env.HH_TEST_CLI_SOURCE)(require)\" --" + (end < 0 ? "" : raw.Substring(end));
            start.EnvironmentVariables["HH_TEST_CLI"] = assembly.Location;
            start.EnvironmentVariables["HH_TEST_CLI_SOURCE"] = resource.ReadToEnd();
            using (var child = Process.Start(start))
            {
                if (!AssignProcessToJobObject(job, child.Handle) && !child.HasExited)
                {
                    var error = new Win32Exception();
                    child.Kill();
                    throw error;
                }
                child.WaitForExit();
                return child.ExitCode;
            }
        }
    }
}
