import Darwin
import Foundation

/// Inspect only the bundled runtime identified by this profile. A PID file alone
/// is never authority to signal a process, and recovery never removes a lock.
struct RuntimeRecovery {
    let directory: URL
    let resources: URL
    private let dataRoot: URL

    init?(directory: URL, resources: URL, busyDataRoot: String?) {
        guard let path = busyDataRoot, path.hasPrefix("/"), !path.utf8.contains(0) else { return nil }
        self.directory = directory
        self.resources = resources
        self.dataRoot = URL(fileURLWithPath: path, isDirectory: true)
    }

    private struct Ready: Decodable, Equatable {
        let hostPid: pid_t
        let workerPid: pid_t
        let nonce: String
    }
    private struct Lock: Decodable, Equatable {
        let pid: pid_t
        let token: UUID
    }
    struct Owner: Equatable {
        fileprivate let dataRoot: URL
        fileprivate let host: RuntimeProcess?
        fileprivate let worker: RuntimeProcess
        fileprivate let lockToken: UUID
        fileprivate let nonce: String
        var parent: pid_t { host?.parent ?? worker.parent }
        var orphaned: Bool { parent == 1 }
    }

    func owner() -> Owner? {
        guard let ready = read(Ready.self, at: directory.appendingPathComponent("desktop-ready.json")),
              let lock = read(Lock.self, at: dataRoot.appendingPathComponent(".storage.lock")),
              ready.workerPid == lock.pid, ready.hostPid > 1, ready.hostPid != lock.pid,
              let worker = RuntimeProcess(lock.pid), worker.group == lock.pid,
              var child = worker.arguments(), child.count >= 3 else { return nil }

        let tagged = child.last == "--hh-desktop=" + ready.nonce
        if tagged { child.removeLast() }
        guard child.count >= 3, child.last == "--supervised" else { return nil }

        let host: RuntimeProcess?
        if worker.parent == 1 {
            // A lost supervisor cannot vouch for this worker. Require the native
            // launch nonce on the worker itself and the exact profile path.
            guard tagged, child[0].hasSuffix("/bin/node"),
                  child.contains("--report-directory=" + directory.path + "/monitoring/node-reports") else { return nil }
            host = nil
        } else {
            guard worker.parent == ready.hostPid, let process = RuntimeProcess(ready.hostPid),
                  process.parent > 0, process.parent != getpid(),
                  let args = process.arguments(), (6...7).contains(args.count),
                  ["serve", "serve-setup"].contains(args[2]), args[3] == directory.path,
                  args[5] == ready.nonce, (args.count == 6 || UInt16(args[6]) != nil),
                  samePath(args[0], args[4] + "/bin/node"), args[1] == args[4] + "/app/dist/desktop.js",
                  samePath(child[0], args[0]), tagged || UUID(uuidString: ready.nonce) != nil else { return nil }
            host = process
        }
        let bundle = String(child[0].dropLast("/bin/node".count))
        guard matchesBundle(bundle, nonce: ready.nonce, parent: host?.parent ?? worker.parent),
              samePath(child[child.count - 2], bundle + "/app/dist/runtime.js"),
              Self.lockHolder(dataRoot) == lock.pid, host?.isCurrent != false, worker.isCurrent else { return nil }
        return Owner(dataRoot: dataRoot, host: host, worker: worker, lockToken: lock.token, nonce: ready.nonce)
    }

    // Foundation Process can shorten /private/var or /private/tmp when spawning
    // Node, while Node resolves the worker's path in the opposite direction.
    private func samePath(_ actual: String, _ expected: String) -> Bool {
        if actual == expected { return true }
        func canonical(_ path: String) -> String {
            path.hasPrefix("/var/") || path.hasPrefix("/tmp/") ? "/private" + path : path
        }
        return canonical(actual) == canonical(expected)
    }

    private func matchesBundle(_ path: String, nonce: String, parent: pid_t) -> Bool {
        let parts = nonce.split(separator: "-", maxSplits: 2)
        let app = resources.deletingLastPathComponent().deletingLastPathComponent()
        let components = path.components(separatedBy: "/")
        let mounted = components.count == 6 && components[0] == "" && components[1] == "Volumes"
            && !["", ".", ".."].contains(components[2])
            && components.suffix(3) == [app.lastPathComponent, "Contents", "Resources"]
        guard samePath(path, resources.path) || mounted else { return false }
        if parts.count == 3, parts[0] == "mac", let pid = pid_t(parts[1]), pid > 1,
           UUID(uuidString: String(parts[2])) != nil {
            guard parent == 1 else { return parent == pid }
            // A worker can lose its supervisor while the desktop is still alive.
            // Signal zero only probes existence. Refuse on permission errors or PID reuse.
            return Darwin.kill(pid, 0) == -1 && errno == ESRCH
        }
        // Older images used a plain UUID. Only accept a vanished image, never
        // an unmarked launch from a still accessible application or CLI.
        guard mounted, UUID(uuidString: nonce) != nil else { return false }
        return access(path + "/bin/node", F_OK) == -1 && errno == ENOENT
    }

    /// Explicit user action only. Recheck the entire ownership chain after the
    /// dialog and after the supervisor's ten-second graceful shutdown deadline.
    func recover(_ expected: Owner) async {
        guard expected.orphaned, owner() == expected, (expected.host ?? expected.worker).signal(SIGTERM) else { return }
        for _ in 0..<44 {
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            if Self.lockHolder(dataRoot) != expected.worker.pid { return }
        }
        guard !Task.isCancelled, let current = owner(), current.orphaned, current.dataRoot == expected.dataRoot,
              current.lockToken == expected.lockToken, current.nonce == expected.nonce,
              current.worker.sameProcess(as: expected.worker) else { return }
        // A supervisor may have exited during the grace period. Never signal a
        // new supervisor, a process group or a bare PID.
        if let host = current.host {
            guard host == expected.host, host.signal(SIGKILL) else { return }
        }
        _ = current.worker.signal(SIGKILL)
    }

    private func read<T: Decodable>(_ type: T.Type, at url: URL) -> T? {
        let fd = open(url.path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG,
              info.st_uid == getuid(), (1...1_048_576).contains(info.st_size),
              let bytes = try? FileHandle(fileDescriptor: fd, closeOnDealloc: false).read(upToCount: Int(info.st_size))
              else { return nil }
        return try? JSONDecoder().decode(type, from: bytes)
    }

    // Ask the kernel for SQLite's write lock on the shared-byte range.
    private static func lockHolder(_ data: URL) -> pid_t? {
        let fd = open(data.appendingPathComponent(".storage.lock.sqlite").path,
                      O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK)
        guard fd >= 0 else { return nil }
        defer { close(fd) }
        var query = flock()
        query.l_type = Int16(F_WRLCK)
        query.l_whence = Int16(SEEK_SET)
        query.l_start = 0x40000002
        query.l_len = 510
        guard fcntl(fd, F_GETLK, &query) == 0, query.l_type == Int16(F_WRLCK), query.l_pid > 1 else { return nil }
        return query.l_pid
    }
}

/// Darwin's audit token includes the PID generation. The kernel checks it again
/// when signalling, including if exec or PID reuse races the final inspection.
private struct RuntimeProcess: Equatable {
    let pid: pid_t
    let parent: pid_t
    let group: pid_t
    private let token: audit_token_t
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.sameProcess(as: rhs) && lhs.parent == rhs.parent && lhs.group == rhs.group
    }
    func sameProcess(as other: Self) -> Bool {
        pid == other.pid && token.val.7 == other.token.val.7
    }
    var isCurrent: Bool { Self(pid) == self }

    init?(_ pid: pid_t) {
        guard pid > 1, pid != getpid() else { return nil }
        var name = mach_port_name_t()
        guard task_name_for_pid(mach_task_self_, pid, &name) == KERN_SUCCESS else { return nil }
        defer { mach_port_deallocate(mach_task_self_, name) }
        var token = audit_token_t()
        var count = mach_msg_type_number_t(MemoryLayout<audit_token_t>.size / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &token) { pointer in
            pointer.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
                task_info(name, task_flavor_t(TASK_AUDIT_TOKEN), $0, &count)
            }
        }
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard result == KERN_SUCCESS, token.val.5 == UInt32(pid), token.val.1 == getuid(),
              proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size,
              info.pbi_uid == getuid(), info.pbi_ruid == getuid() else { return nil }
        self.pid = pid
        parent = pid_t(info.pbi_ppid)
        group = pid_t(info.pbi_pgid)
        self.token = token
    }

    func signal(_ value: Int32) -> Bool {
        var target = token
        return proc_signal_with_audittoken(&target, value) == 0
    }

    func arguments() -> [String]? {
        var mib = [CTL_KERN, KERN_PROCARGS2, pid]
        var size = 0
        guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 4, size <= 4_194_304 else { return nil }
        var bytes = [UInt8](repeating: 0, count: size)
        guard sysctl(&mib, 3, &bytes, &size, nil, 0) == 0, size > 4 else { return nil }
        let count = Int(bytes.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) })
        var rest = bytes[4..<size]
        guard (1...64).contains(count), let end = rest.firstIndex(of: 0),
              let executable = String(bytes: rest[..<end], encoding: .utf8) else { return nil }
        rest = rest[end...].drop(while: { $0 == 0 })
        var args: [String] = []
        for _ in 0..<count {
            guard let end = rest.firstIndex(of: 0), let arg = String(bytes: rest[..<end], encoding: .utf8) else { return nil }
            args.append(arg)
            rest = rest[(end + 1)...]
        }
        return executable == args.first ? args : nil
    }
}
