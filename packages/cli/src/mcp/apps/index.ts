import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE, type McpAppResourceMeta } from './bridge.js';
import { renderStudyDashboardHtml, STUDY_DASHBOARD_URI } from './study-dashboard.js';

export { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE, STUDY_DASHBOARD_URI };
export type { McpAppResourceMeta };

export interface McpAppResourceEntry extends McpAppResourceMeta {
  render: () => string;
  permissions?: { clipboardWrite?: Record<string, never> };
  prefersBorder?: boolean;
}

const APP_RESOURCES: readonly McpAppResourceEntry[] = [
  {
    uri: STUDY_DASHBOARD_URI,
    name: 'MLStack Study Dashboard',
    description:
      'Interactive study status, budget & GPU slot summary, run list, and live metric curves with zero-token refresh.',
    mimeType: MCP_APP_MIME_TYPE,
    render: renderStudyDashboardHtml,
    prefersBorder: true,
  },
];

const RESOURCE_BY_URI = new Map<string, McpAppResourceEntry>(
  APP_RESOURCES.map(entry => [entry.uri, entry]),
);

export function listMcpAppResources(): McpAppResourceMeta[] {
  return APP_RESOURCES.map(({ uri, name, description, mimeType }) => ({
    uri,
    name,
    description,
    mimeType,
  }));
}

export function readMcpAppResource(uri: string): {
  uri: string;
  mimeType: string;
  text: string;
  _meta: {
    ui: {
      csp: Record<string, never>;
      permissions?: { clipboardWrite?: Record<string, never> };
      prefersBorder: boolean;
    };
  };
} | null {
  const entry = RESOURCE_BY_URI.get(uri);
  if (!entry) return null;
  return {
    uri: entry.uri,
    mimeType: entry.mimeType,
    text: entry.render(),
    _meta: {
      ui: {
        csp: {},
        ...(entry.permissions ? { permissions: entry.permissions } : {}),
        prefersBorder: entry.prefersBorder ?? true,
      },
    },
  };
}
