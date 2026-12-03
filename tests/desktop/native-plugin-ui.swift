import AppKit
import WebKit

// Exercise actual WebKit ESM/CSP handling, including a module fetched through hh://.
@MainActor final class PluginCheck: NSObject, WKURLSchemeHandler, WKScriptMessageHandler {
    let root: URL
    let upstream: String
    let token: String
    var web: WKWebView!
    var stopped = Set<ObjectIdentifier>()
    init(root: URL, upstream: String, token: String) {
        self.root = root; self.upstream = upstream; self.token = token
        super.init()
        let config = WKWebViewConfiguration()
        config.setURLSchemeHandler(self, forURLScheme: "hh")
        config.userContentController.add(self, name: "result")
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: 600, height: 400), configuration: config)
        web.load(URLRequest(url: URL(string: "hh://app/index.html")!))
    }
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        Task {
            do {
                let url = task.request.url!
                let response: HTTPURLResponse
                let data: Data
                if url.path.hasPrefix("/hh-plugins/") {
                    let route = try DesktopLocation.pluginAsset(url)
                    precondition(route.identity == "fixture")
                    var request = URLRequest(url: URL(string: upstream + route.path)!)
                    request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
                    let fetched = try await URLSession.shared.data(for: request)
                    let remote = fetched.1 as! HTTPURLResponse
                    precondition(remote.statusCode == 200)
                    data = fetched.0
                    response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": remote.value(forHTTPHeaderField: "Content-Type")!, "Access-Control-Allow-Origin": "*", "Cache-Control": "no-store"])!
                } else {
                    (response, data) = try DesktopLocation(arguments: []).bundledResponse(url, root: root)
                }
                guard !stopped.contains(ObjectIdentifier(task)) else { return }
                task.didReceive(response); task.didReceive(data); task.didFinish()
            } catch { if !stopped.contains(ObjectIdentifier(task)) { task.didFailWithError(error) } }
        }
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) { stopped.insert(ObjectIdentifier(task)) }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.body as? String == "Plugin ready" else { print("WebKit plugin failure: \(message.body)"); exit(1) }
        print("Plugin ready")
        exit(0)
    }
}
@main struct Main {
    @MainActor static func main() {
        let args = CommandLine.arguments
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let check = PluginCheck(root: URL(fileURLWithPath: args[1]), upstream: args[2], token: args[3])
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { print("WebKit plugin test timed out"); exit(1) }
        withExtendedLifetime(check) { app.run() }
    }
}
