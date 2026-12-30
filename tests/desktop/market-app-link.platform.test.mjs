import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

test(
  'macOS forwards only registered market routes and reads registry bytes without credentials or redirects',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'hh-market-link-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = join(dir, 'MarketProbe.swift');
    const executable = join(dir, 'probe');
    const payload = '{"registryId":"sample"}';
    const digest = createHash('sha256').update(payload).digest('hex');
    await writeFile(
      source,
      `
import Foundation
struct BridgeError: Error { let code: String }
@main struct MarketProbe {
    static func main() async throws {
        let link = "hiharness://market/import?kind=theme&id=sky&source=https%3A%2F%2Fmarket.example.org"
        guard MarketAppLink.route(URL(string: link)!, scheme: "hiharness") == link,
              MarketAppLink.route(URL(string: link)!, scheme: "other") == nil,
              MarketAppLink.route(URL(string: "hiharness://market/open?v=1")!, scheme: "hiharness") != nil
        else { fatalError("route") }
        for bad in ["hiharness://market:99/import", "hiharness://user@market/import", "hiharness://pets/import", "hiharness://market/import#run"] {
            guard MarketAppLink.route(URL(string: bad)!, scheme: "hiharness") == nil else { fatalError("invalid route") }
        }
        for bad in ["http://localhost.example.org", "https://user@example.org", "file:///tmp/a", "javascript:alert(0)"] {
            guard MarketAppLink.source(bad) == nil else { fatalError("invalid source") }
        }
        let base = CommandLine.arguments[1]
        let value = try await MarketAppLink.read(["url": base + "/current.json", "sha256":"${digest}"])
        guard let bytes = Data(base64Encoded: value) else { fatalError("response") }
        for input in [["url":base + "/current.json","sha256":"bad"], ["url":base + "/redirect"]] {
            do { _ = try await MarketAppLink.read(input); fatalError("bad response") } catch {}
        }
        FileHandle.standardOutput.write(bytes)
    }
}
`,
    );
    await exec('swiftc', [
      'apps/desktop/native/MarketAppLink.swift',
      'apps/desktop/native/DesktopSync.swift',
      'apps/desktop/native/PetDefinition.swift',
      source,
      '-o',
      executable,
    ]);
    const paths = [];
    const server = createServer((req, res) => {
      paths.push(req.url);
      assert.equal(req.headers.cookie, undefined);
      assert.equal(req.headers.authorization, undefined);
      if (req.url === '/redirect') res.writeHead(302, { location: '/foreign' }).end();
      else res.end(payload);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const { stdout } = await exec(executable, ['http://127.0.0.1:' + server.address().port]);
    assert.equal(stdout, payload);
    assert.deepEqual(paths, ['/current.json', '/current.json', '/redirect']);
  },
);
