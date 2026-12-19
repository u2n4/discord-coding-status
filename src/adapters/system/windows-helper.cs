// Compiled with the .NET Framework compiler during Windows setup. Each mode
// gets its own process and pipe so a slow WMI call cannot stall focus events.
using System;
using System.Globalization;
using System.IO;
using System.Management;
using System.Text;
using System.Text.RegularExpressions;

static class WindowsHelper
{
    const string Query = "SELECT Name,ProcessId,ParentProcessId,ExecutablePath,CommandLine," +
                         "UserModeTime,KernelModeTime,CreationDate FROM Win32_Process WHERE ";
    static readonly DateTime Epoch = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc);

    static long? CreatedAt(object value)
    {
        string text = value as string;
        if (String.IsNullOrEmpty(text)) return null;
        DateTime time = ManagementDateTimeConverter.ToDateTime(text).ToUniversalTime();
        return (time - Epoch).Ticks / TimeSpan.TicksPerMillisecond;
    }

    // Encode the two string columns directly. A whole-snapshot serializer
    // allocates several large copies of every process command line per pass.
    static void AppendString(StringBuilder row, string text)
    {
        if (text == null) { row.Append("null"); return; }
        row.Append('"');
        foreach (char ch in text)
        {
            if (ch == '"' || ch == '\\') row.Append('\\').Append(ch);
            else if (ch < ' ' || Char.IsSurrogate(ch)) row.Append("\\u").Append(((int)ch).ToString("x4"));
            else row.Append(ch);
        }
        row.Append('"');
    }

    static void Snapshot(string filter)
    {
        var row = new StringBuilder(1024);
        using (var search = new ManagementObjectSearcher(Query + filter))
        {
            search.Options.Rewindable = false;
            search.Options.BlockSize = 32;
            using (var results = search.Get())
            {
                Console.Write("[");
                bool first = true;
                foreach (ManagementObject process in results)
                using (process)
                {
                    row.Clear();
                    bool skydive = String.Equals((string)process["Name"], "Skydive.exe", StringComparison.OrdinalIgnoreCase);
                    if (skydive && !Win32.SkydiveWindow.IsOpen(Convert.ToUInt32(process["ProcessId"]))) continue;
                    if (!first) row.Append(',');
                    first = false;
                    row.Append('{');
                    if (skydive)
                        row.Append("\"Name\":\"Skydive.exe\",\"SkydiveVisible\":true,");
                    row.Append("\"ProcessId\":").Append(process["ProcessId"])
                       .Append(",\"ParentProcessId\":").Append(process["ParentProcessId"] ?? "null")
                       .Append(",\"UserModeTime\":").Append(process["UserModeTime"] ?? "null")
                       .Append(",\"KernelModeTime\":").Append(process["KernelModeTime"] ?? "null")
                       .Append(",\"CreationDate\":").Append((object)CreatedAt(process["CreationDate"]) ?? "null")
                       .Append(",\"ExecutablePath\":");
                    AppendString(row, (string)process["ExecutablePath"]);
                    row.Append(",\"CommandLine\":");
                    AppendString(row, (string)process["CommandLine"]);
                    Console.Write(row.Append('}').ToString());
                }
                Console.WriteLine("]");
            }
        }
    }

    static int Census(int parent, string filter)
    {
        Win32.ForegroundSampler.WatchParent(parent);
        string request;
        while ((request = Console.ReadLine()) != null)
        {
            try
            {
                if (request == "census") request = filter;
                else if (!Regex.IsMatch(request,
                    @"\A(?:ProcessId=[0-9]{1,10}|ParentProcessId=[0-9]{1,10}(?: OR ParentProcessId=[0-9]{1,10}){0,7})\z"))
                    throw new ArgumentException();
                Snapshot(request);
            }
            catch (Exception error)
            {
                // Never include command lines or query data in diagnostics.
                Console.WriteLine("!" + error.GetType().Name);
            }
            Console.WriteLine("<<dcs-census-end>>");
            Console.Out.Flush();
        }
        return 0;
    }

    static int Main(string[] args)
    {
        int parent, sample;
        if (args.Length != 3 || !Int32.TryParse(args[1], out parent) || parent <= 0) return 2;
        try
        {
            System.Threading.Thread.CurrentThread.CurrentCulture = CultureInfo.InvariantCulture;
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false), 8192));
            if (args[0] == "foreground" && Int32.TryParse(args[2], out sample) && sample >= 50 && sample <= 1000)
                return Win32.ForegroundSampler.Run(parent, sample);
            if (args[0] == "census") return Census(parent, args[2]);
            return 2;
        }
        catch (IOException) { return 0; }
        catch (Exception error)
        {
            Console.Error.WriteLine(error.GetType().Name);
            return 2;
        }
    }
}
