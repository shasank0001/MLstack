import type { Store } from '@mlstack/engine';
import type { McpJsonRpcResponse, McpToolDefinition } from './catalog.js';
import type { ResolvedExternalProject } from './project.js';

export interface McpHost {
  readonly transport: 'stdio' | 'http';
  readonly requireProjectRoot: boolean;
  readonly instructions: string;
  readonly mlctlEntrypoint: string;
  readonly extraTools?: readonly McpToolDefinition[];
  /** Optional HTTP-only alias map from legacy tool name -> canonical tool name. */
  readonly toolAliases?: Readonly<Record<string, string>>;
  checkScope(scope: 'read' | 'write'): void;
  resolveProject(
    args: Record<string, unknown>,
    options?: { allowUninitialized?: boolean },
  ): Promise<ResolvedExternalProject>;
  withReadStore<T>(projectRoot: string, fn: (store: Store) => T): T;
  withWriteStore<T>(projectRoot: string, fn: (store: Store) => T): T;
  handleExtraTool?(
    toolName: string,
    args: Record<string, unknown>,
    id: string | number | null,
    okTool: (payload: unknown) => McpJsonRpcResponse,
    errTool: (message: string) => McpJsonRpcResponse,
  ): Promise<McpJsonRpcResponse | null>;
}
