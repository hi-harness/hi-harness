import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import type { AgentSessionEvent, RpcCommand, RpcResponse } from '@earendil-works/pi-coding-agent';
import type { PiOptions } from '../contract.js';

type Reply<T extends RpcCommand['type']> = Extract<RpcResponse, { command: T; success: true }>;
type Data<T extends RpcCommand['type']> = Reply<T> extends { data: infer D } ? D : undefined;
export type HostCall = (method: string, data: unknown) => Promise<unknown>;

export class PiRpc {
  private readonly pending = new Map<
    string,
    { resolve(value: unknown): void; reject(error: Error): void }
  >();
  onEvent?: (event: AgentSessionEvent) => void;
  onFailure?: (error: Error) => void;
  private failure?: Error;

  private constructor(
    private child: ChildProcessWithoutNullStreams,
    private release: () => Promise<void>,
  ) {
    const fail = (error: Error) => {
      this.failure = error;
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
      this.onFailure?.(error);
    };
    child.once('error', fail);
    child.once('exit', (code) => fail(new Error('Pi exited (' + code + ')')));
    child.stdin.on('error', fail);
    child.stderr.resume();
    createInterface({ input: child.stdout }).on('line', (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.type !== 'response') {
        this.onEvent?.(message);
        return;
      }
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      if (message.success) request.resolve(message.data);
      else request.reject(new Error(message.error || 'Pi RPC failed'));
    });
  }

  static async start(options: PiOptions, cwd: string, args: string[], host: HostCall) {
    const directory = await mkdtemp(join(tmpdir(), 'hh-pi-'));
    const bootstrapToken = randomUUID();
    let activeToken = bootstrapToken;
    let ready = false;
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST' || req.headers.authorization !== 'Bearer ' + activeToken) {
        res.writeHead(403).end();
        return;
      }
      try {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { method, data } = JSON.parse(Buffer.concat(chunks).toString());
        if (
          req.headers.authorization !== 'Bearer ' + activeToken ||
          (method === 'bootstrap') !== (activeToken === bootstrapToken)
        ) {
          res.writeHead(403).end();
          return;
        }
        if (method === 'bootstrap') {
          activeToken = randomUUID();
          res.end(JSON.stringify({ token: activeToken, configuration: await host(method, data) }));
          return;
        }
        const result = await host(method, data);
        if (method === 'ready') ready = true;
        res.end(JSON.stringify(result ?? null));
      } catch (error) {
        res
          .writeHead(400)
          .end(JSON.stringify(error instanceof Error ? error.message : 'Host call failed'));
      }
    });
    const release = async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    };
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Pi extension listener failed');
      const extension =
        typeof __dirname === 'string'
          ? join(__dirname, 'pi-extension.mjs')
          : fileURLToPath(
              new URL('pi-extension.mjs', import.meta.resolve('@hh/harness-adapter/driver')),
            );
      const child = spawn(
        options.command ?? 'pi',
        [
          ...(options.commandArgs ?? []),
          '--mode',
          'rpc',
          '--offline',
          '--no-extensions',
          '--no-mcp',
          '--no-skills',
          '--no-context-files',
          '--no-themes',
          '--no-prompt-templates',
          '-e',
          extension,
          ...args,
        ],
        {
          cwd,
          windowsHide: true,
          stdio: 'pipe',
          env: {
            ...process.env,
            PI_CODING_AGENT_DIR: directory,
            HH_PI_EXTENSION_URL: 'http://127.0.0.1:' + address.port,
            HH_PI_EXTENSION_TOKEN: bootstrapToken,
          },
        },
      );
      const rpc = new PiRpc(child, release);
      try {
        const state = await rpc.request({ type: 'get_state' }, 30000);
        if (!ready) throw new Error('Pi did not load the hi harness extension');
        return { rpc, state };
      } catch (error) {
        await rpc.stop();
        throw error;
      }
    } catch (error) {
      if (server.listening) await release();
      else await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }

  async request<T extends RpcCommand['type']>(
    command: Extract<RpcCommand, { type: T }> & { type: T },
    timeout = 30000,
  ): Promise<Data<T>> {
    if (this.failure) throw this.failure;
    const id = randomUUID();
    return new Promise<Data<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Pi RPC timeout: ' + command.type));
      }, timeout);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as Data<T>);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.child.stdin.write(JSON.stringify({ ...command, id }) + '\n');
    });
  }

  async stop() {
    if (this.child.pid && this.child.exitCode === null && this.child.signalCode === null) {
      const exit = once(this.child, 'exit').catch(() => {});
      this.child.kill();
      const timer = setTimeout(() => this.child.kill('SIGKILL'), 2000);
      try {
        await exit;
      } finally {
        clearTimeout(timer);
      }
    }
    await this.release();
  }
}
