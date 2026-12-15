import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface AcpStdioClientOptions {
  executable: string;
  args?: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  onNotification?: (method: string, params: unknown) => void;
  onServerRequest?: (method: string, params: unknown, id: number | string) => Promise<unknown>;
  onStderr?: (line: string) => void;
}

/**
 * Minimal newline-delimited JSON-RPC 2.0 over stdio client for the Agent Client Protocol (ACP).
 * Zero external runtime dependencies (Node.js built-ins only).
 */
export class AcpStdioClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly stdoutRl: ReadlineInterface;
  private readonly stderrRl: ReadlineInterface;
  private nextId = 1;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly pending = new Map<
    number | string,
    { resolve: (value: unknown) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }
  >();
  private readonly stderrLines: string[] = [];

  constructor(private readonly options: AcpStdioClientOptions) {
    this.child = spawn(options.executable, options.args ?? [], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Guard against uncaught EPIPE when writing to an exiting subprocess.
    this.child.stdin.on('error', () => {
      /* Handled via child exit / pending request rejection. */
    });

    this.stdoutRl = createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.stderrRl = createInterface({ input: this.child.stderr, crlfDelay: Infinity });

    this.stdoutRl.on('line', line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      this.handleLine(trimmed);
    });

    this.stderrRl.on('line', line => {
      this.stderrLines.push(line);
      if (this.stderrLines.length > 50) this.stderrLines.shift();
      this.options.onStderr?.(line);
    });

    this.child.once('error', err => {
      this.rejectAll(new Error(`ACP process error: ${err.message}`));
    });

    this.child.once('exit', (code, signal) => {
      this.closed = true;
      const tail = this.stderrLines.slice(-5).join(' | ');
      this.rejectAll(
        new Error(
          `ACP subprocess exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail ? `: ${tail}` : ''}`,
        ),
      );
    });
  }

  private rejectAll(error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }

  private writeMessage(msg: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): void {
    if (this.closed || this.child.stdin.destroyed) {
      throw new Error('ACP client transport is closed');
    }
    this.child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  private handleLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const parsed = raw as Record<string, unknown>;

    const hasId = typeof parsed.id === 'number' || typeof parsed.id === 'string';
    const hasMethod = typeof parsed.method === 'string';

    // Response to a client -> agent request
    if (hasId && !hasMethod) {
      const id = parsed.id as number | string;
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as { code?: number; message?: string };
        entry.reject(new Error(`ACP RPC error (${errObj.code ?? -1}): ${errObj.message ?? 'unknown error'}`));
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    // Server -> client request (e.g. session/request_permission)
    if (hasId && hasMethod) {
      const id = parsed.id as number | string;
      const method = parsed.method as string;
      void (async () => {
        try {
          if (!this.options.onServerRequest) {
            this.writeMessage({
              jsonrpc: '2.0',
              id,
              error: { code: -32601, message: `Unsupported client method: ${method}` },
            });
            return;
          }
          const result = await this.options.onServerRequest(method, parsed.params, id);
          if (!this.closed) {
            this.writeMessage({ jsonrpc: '2.0', id, result });
          }
        } catch (error) {
          if (!this.closed) {
            this.writeMessage({
              jsonrpc: '2.0',
              id,
              error: {
                code: -32000,
                message: error instanceof Error ? error.message : String(error),
              },
            });
          }
        }
      })();
      return;
    }

    // Notification (e.g. session/update)
    if (!hasId && hasMethod) {
      this.options.onNotification?.(parsed.method as string, parsed.params);
    }
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 60_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('ACP client is closed'));
    const id = this.nextId++;
    return new Promise<T>((resolvePromise, rejectPromise) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              rejectPromise(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, {
        resolve: value => resolvePromise(value as T),
        reject: rejectPromise,
        timer,
      });
      try {
        this.writeMessage({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    try {
      this.writeMessage({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
    } catch {
      /* Ignore notification failure on closing pipe. */
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.stdoutRl.close();
    this.stderrRl.close();
    try {
      this.child.stdin.end();
    } catch {
      /* Ignore. */
    }
    const signalGroupOrChild = (sig: NodeJS.Signals) => {
      if (this.child.pid) {
        try {
          process.kill(-this.child.pid, sig);
          return;
        } catch {
          /* Fallback to direct child signal. */
        }
      }
      try {
        this.child.kill(sig);
      } catch {
        /* Already exited. */
      }
    };
    this.closePromise = (async () => {
      if (this.child.exitCode === null && this.child.signalCode === null) {
        signalGroupOrChild('SIGTERM');
        await new Promise<void>(resolveDone => {
          const killTimer = setTimeout(() => {
            if (this.child.exitCode === null && this.child.signalCode === null) {
              signalGroupOrChild('SIGKILL');
            }
            resolveDone();
          }, 1200);
          this.child.once('exit', () => {
            clearTimeout(killTimer);
            resolveDone();
          });
        });
      }
    })();
    return this.closePromise;
  }
}
