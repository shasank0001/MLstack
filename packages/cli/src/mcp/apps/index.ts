import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE, type McpAppResourceMeta } from './bridge.js';
import { COMPARE_VIEW_URI, renderCompareViewHtml } from './compare-view.js';
import { DECISION_REPORT_URI, renderDecisionReportHtml } from './decision-report.js';
import { LINEAGE_TREE_URI, renderLineageTreeHtml } from './lineage-tree.js';
import { renderRunCardHtml, RUN_CARD_URI } from './run-card.js';
import { renderStudyDashboardHtml, STUDY_DASHBOARD_URI } from './study-dashboard.js';

export {
  COMPARE_VIEW_URI,
  DECISION_REPORT_URI,
  LINEAGE_TREE_URI,
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  RUN_CARD_URI,
  STUDY_DASHBOARD_URI,
};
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
      'Study results, baseline delta, recent runs, and live metric curves with zero-token refresh.',
    mimeType: MCP_APP_MIME_TYPE,
    render: renderStudyDashboardHtml,
    prefersBorder: true,
  },
  {
    uri: LINEAGE_TREE_URI,
    name: 'MLStack Experiment Lineage Tree',
    description:
      'Interactive SVG hypothesis family tree with clickable node inspection, deltas, and diagnostic flags.',
    mimeType: MCP_APP_MIME_TYPE,
    render: renderLineageTreeHtml,
    prefersBorder: true,
  },
  {
    uri: COMPARE_VIEW_URI,
    name: 'MLStack Statistical Comparison',
    description:
      'Matched-seed comparison view with 95% bootstrap CI plot, P(improve), exact permutation p-value, and replicate table.',
    mimeType: MCP_APP_MIME_TYPE,
    render: renderCompareViewHtml,
    prefersBorder: true,
  },
  {
    uri: DECISION_REPORT_URI,
    name: 'MLStack Morning-After Decision Report',
    description:
      'Winner recommendation card, statistical caveats, code diff preview, and copyable human-only branch apply command.',
    mimeType: MCP_APP_MIME_TYPE,
    render: renderDecisionReportHtml,
    permissions: { clipboardWrite: {} },
    prefersBorder: true,
  },
  {
    uri: RUN_CARD_URI,
    name: 'MLStack Run Lifecycle Card',
    description:
      'Live run & proposal card with bound argv, source digest, copy-only human approval gate, challenge countdown, 4-cell outcomes, and live metric curve.',
    mimeType: MCP_APP_MIME_TYPE,
    render: renderRunCardHtml,
    permissions: { clipboardWrite: {} },
    prefersBorder: true,
  },
];

export type McpAppUiMode = 'minimal' | 'full' | 'none';

export const MINIMAL_MCP_APP_URIS: ReadonlySet<string> = new Set([
  STUDY_DASHBOARD_URI,
  RUN_CARD_URI,
]);

export function isMcpAppUriEnabled(uri: string, uiMode: McpAppUiMode = 'full'): boolean {
  if (uiMode === 'none') return false;
  if (uiMode === 'minimal') return MINIMAL_MCP_APP_URIS.has(uri);
  return true;
}

const RESOURCE_BY_URI = new Map<string, McpAppResourceEntry>(
  APP_RESOURCES.map(entry => [entry.uri, entry]),
);

export function listMcpAppResources(uiMode: McpAppUiMode = 'full'): McpAppResourceMeta[] {
  if (uiMode === 'none') return [];
  return APP_RESOURCES.filter(entry => isMcpAppUriEnabled(entry.uri, uiMode)).map(
    ({ uri, name, description, mimeType }) => ({
      uri,
      name,
      description,
      mimeType,
    }),
  );
}

export function readMcpAppResource(
  uri: string,
  uiMode: McpAppUiMode = 'full',
): {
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
  if (!isMcpAppUriEnabled(uri, uiMode)) return null;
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
