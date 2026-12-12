using System;
using System.IO;
using System.Text;
using HH.Desktop.Windows;

const string install = "/hh-api/v1/plugins/install";
const int jsonLimit = 128 * 1024;
const int trialLimit = 12 * 1024 * 1024;

static void Check(string path, string prefix, int size, bool accepted, bool binary = false)
{
    var bytes = new byte[size];
    Encoding.UTF8.GetBytes(prefix, bytes);
    using var stream = new MemoryStream(bytes);
    using var content = InstalledRequestBody.Read(stream, path, binary);
    if ((content != null) != accepted || (content != null && content.Headers.ContentLength != size))
        throw new Exception($"Unexpected request limit for {path}, {prefix}, {size} bytes");
}

foreach (var filename in args)
{
    var original = File.ReadAllBytes(filename);
    using var stream = new MemoryStream(original);
    using var body = InstalledRequestBody.Read(stream, install, false);
    if (body == null || !(await body.ReadAsByteArrayAsync()).AsSpan().SequenceEqual(original))
        throw new Exception($"Modified or rejected Client SDK request: {filename}");
}
Check(install, "{\"trial\":{", trialLimit, true);
Check(install, "{\"inspect\":true,\"trial\":{", jsonLimit + 1, true);
Check(install, "{\"trial\":{", trialLimit + 1, false);
Check(install, "{\"spec\":\"", jsonLimit, true);
Check(install, "{\"spec\":\"", jsonLimit + 1, false);
Check("/hh-api/v1/plugins/update", "{\"trial\":{", jsonLimit + 1, false);
Check("/hh-api/v1/chat/skills", "", 1024 * 1024, true);
Check("/hh-api/v1/chat/skills", "", 1024 * 1024 + 1, false);
Check("/hh-attachments/import", "", jsonLimit + 1, true, binary: true);
