using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

// NSIS owns elevation and launching Yan as the desktop user. No security
// settings are changed by this helper.
internal static class UpdateHelper {
    static string logPath;
    static void Log(string message) {
        try { File.AppendAllText(logPath, DateTime.UtcNow.ToString("o") + " " + message + Environment.NewLine, Encoding.UTF8); }
        catch { /* A diagnostic write must not interrupt installation. */ }
    }
    static void Reply(string message) { Console.Out.WriteLine(message); Console.Out.Flush(); }
    static string Quote(string value) { return "\"" + value + (value.EndsWith("\\") ? "\\" : "") + "\""; }

    sealed class RestartMonitor : IDisposable {
        readonly string executable, version, build, directory, attempt;
        readonly int timeout, session;
        readonly FileStream marker;
        readonly HashSet<string> recorded = new HashSet<string>();
        readonly JavaScriptSerializer json = new JavaScriptSerializer();
        public sealed class Receipt {
            public string attempt { get; set; }
            public string executable { get; set; }
            public string version { get; set; }
            public string buildId { get; set; }
            public string phase { get; set; }
            public int pid { get; set; }
        }

        public RestartMonitor(string cache, string executable, string version, string build, int timeout) {
            if (timeout <= 0) throw new ArgumentOutOfRangeException("timeout");
            this.executable = executable;
            this.version = version;
            this.build = build;
            this.timeout = timeout;
            using (var self = Process.GetCurrentProcess()) session = self.SessionId;
            directory = Path.GetDirectoryName(typeof(UpdateHelper).Assembly.Location);
            attempt = Path.GetFileName(directory);
            // An overlapping updater cannot replace the marker. Windows also
            // removes it if this helper crashes or is terminated.
            marker = new FileStream(Path.Combine(cache, "restart-pending.txt"), FileMode.Create,
                FileAccess.ReadWrite, FileShare.Read | FileShare.Delete, 4096, FileOptions.DeleteOnClose);
            try {
                byte[] bytes = Encoding.UTF8.GetBytes(attempt);
                marker.Write(bytes, 0, bytes.Length);
                marker.Flush(true);
            } catch { marker.Dispose(); throw; }
            Log("Restart target: attempt=" + attempt + " version=" + version + " build=" + build + " executable=" + executable);
        }

        public void Dispose() { marker.Dispose(); }

        bool WindowConfirmed() {
            bool shown = false;
            foreach (string file in Directory.GetFiles(directory, "*.json")) {
                if (recorded.Contains(file)) continue;
                Receipt receipt;
                try { receipt = json.Deserialize<Receipt>(File.ReadAllText(file)); }
                catch (IOException) { continue; }
                catch (ArgumentException) { recorded.Add(file); continue; }
                if (receipt == null || receipt.attempt != attempt || receipt.pid <= 0 ||
                    (receipt.phase != "started" && receipt.phase != "window-shown") ||
                    Path.GetFileName(file) != receipt.pid + "-" + receipt.phase + ".json") continue;
                recorded.Add(file);
                bool matches = String.Equals(receipt.executable, executable, StringComparison.OrdinalIgnoreCase) &&
                    String.Equals((receipt.version ?? "").TrimStart('v', 'V'), version.TrimStart('v', 'V'), StringComparison.OrdinalIgnoreCase) &&
                    (String.IsNullOrEmpty(build) || receipt.buildId == build);
                Log("Restart receipt: " + receipt.phase + " pid=" + receipt.pid + " version=" + receipt.version +
                    " build=" + receipt.buildId + " executable=" + receipt.executable + " matches=" + matches);
                if (matches && receipt.phase == "window-shown") shown = true;
            }
            return shown;
        }

        // Do not relaunch on an access-denied result; an elevated instance
        // might already be starting in the interactive user's session.
        string TargetProcessState() {
            string state = "absent";
            foreach (Process process in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(executable))) {
                using (process) {
                    try {
                        if (process.SessionId == session &&
                            String.Equals(process.MainModule.FileName, executable, StringComparison.OrdinalIgnoreCase))
                            return "running, pid=" + process.Id;
                    } catch (InvalidOperationException) { /* Process exited during enumeration. */ }
                    catch (Win32Exception) { state = "unknown, process path inaccessible"; }
                }
            }
            return state;
        }

        public int Confirm() {
            for (int launch = 0; launch < 2; launch++) {
                var clock = Stopwatch.StartNew();
                while (true) {
                    if (WindowConfirmed()) {
                        Log("Restart confirmed: target main window shown. attempt=" + attempt);
                        return 0;
                    }
                    int remaining = timeout - (int)clock.ElapsedMilliseconds;
                    if (remaining <= 0) break;
                    Thread.Sleep(Math.Min(250, remaining));
                }
                string state = TargetProcessState();
                Log("Restart unconfirmed after " + timeout + " ms: target process " + state + ". attempt=" + attempt);
                if (state != "absent" || launch == 1) return 2;
                Log("Retrying restart once as the original desktop user.");
                using (Process retry = Process.Start(new ProcessStartInfo(executable, "--updated") {
                    UseShellExecute = true, WorkingDirectory = Path.GetDirectoryName(executable)
                })) { }
            }
            return 2;
        }
    }

    [STAThread]
    static int Main(string[] args) {
        bool armed = false, parentExited = false, installed = false;
        RestartMonitor restart = null;
        string executable = null;
        try {
            // Detached processes have pipes but no console code page to change.
            Console.SetOut(new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true });
            if (args.Length != 4 && args.Length != 7) throw new ArgumentException("Invalid update arguments");
            string installer = Path.GetFullPath(args[0]);
            executable = Path.GetFullPath(args[3]);
            logPath = Path.Combine(Path.GetDirectoryName(installer), "install-update.log");
            Log("Preparing native update helper.");
            using (Process parent = Process.GetProcessById(int.Parse(args[2]))) {
                // Acquire a handle before acknowledging readiness (no PID reuse).
                IntPtr handle = parent.Handle;
                using (FileStream stream = File.OpenRead(installer))
                using (SHA512 hash = SHA512.Create()) {
                    if (Convert.ToBase64String(hash.ComputeHash(stream)) != args[1])
                        throw new InvalidDataException("Installer checksum changed. Installation was not started.");
                }
                Reply("READY");
                if (Console.ReadLine() != "INSTALL") return 1;
                if (args.Length == 7) restart = new RestartMonitor(Path.GetDirectoryName(installer), executable,
                    args[4], args[5], int.Parse(args[6]));
                Log("Armed; waiting for Yan to exit.");
                Reply("ARMED");
                armed = true;
                if (!parent.WaitForExit(120000)) throw new TimeoutException("Yan did not exit within 120 seconds. Installation was not started.");
                parentExited = true;
            }
            // Recheck after shutdown and prevent replacement of the verified EXE.
            using (FileStream stream = new FileStream(installer, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (SHA512 hash = SHA512.Create()) {
                if (Convert.ToBase64String(hash.ComputeHash(stream)) != args[1])
                    throw new InvalidDataException("Installer checksum changed. Installation was not started.");
                Log("Starting installer.");
                var start = new ProcessStartInfo(installer, "/S --updated --force-run /D=" + Quote(Path.GetDirectoryName(executable)));
                start.UseShellExecute = false;
                start.WorkingDirectory = Path.GetDirectoryName(installer);
                start.CreateNoWindow = true;
                using (Process process = Process.Start(start)) {
                    // Wait for the installer, not its relaunched Yan descendants.
                    process.WaitForExit();
                    if (process.ExitCode != 0) throw new InvalidOperationException("Installer exited with code " + process.ExitCode + ".");
                }
            }
            Log("Installation succeeded; restart requested from installer.");
            installed = true;
            return restart == null ? 0 : restart.Confirm();
        } catch (Exception error) {
            if (installed) {
                Log("Installation completed but restart could not be confirmed: " + error.Message);
                return 2;
            }
            Log("Update failed: " + error.Message);
            if (!armed) {
                try { Reply("ERROR " + error.Message.Replace('\r', ' ').Replace('\n', ' ')); } catch { }
            } else {
                // Restore Yan before a modal dialog can block the recovery path.
                if (parentExited && File.Exists(executable)) {
                    try { Process.Start(new ProcessStartInfo(executable) { UseShellExecute = true, WorkingDirectory = Path.GetDirectoryName(executable) }); }
                    catch (Exception restartError) { Log("Recovery launch failed: " + restartError.Message); }
                }
                MessageBox.Show("更新未完成。请检查安全软件拦截记录，或手动运行已下载的安装包。\n" + error.Message + "\n日志：" + logPath,
                    "Yan Agent 更新失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            return 1;
        } finally {
            if (restart != null) restart.Dispose();
        }
    }
}
