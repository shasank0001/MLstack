/**
 * Pure navigation & network isolation policy predicates for MLStack Desktop.
 *
 * Enforces that:
 * - The main Electron frame may only navigate to `allowedOrigin` (the local loopback `mlstackd`).
 * - Sandboxed child iframes (`IsolatedHtmlFrame`) may ONLY load `about:srcdoc` / `about:blank`
 *   and are strictly forbidden from navigating to or making requests against `allowedOrigin` or external URLs.
 */

export function isAllowedFrameNavigation(input: {
  url: string;
  isMainFrame: boolean;
  allowedOrigin: string;
}): boolean {
  if (!input.isMainFrame) {
    return input.url === 'about:srcdoc' || input.url === 'about:blank';
  }
  try {
    return new URL(input.url).origin === input.allowedOrigin;
  } catch {
    return false;
  }
}

export function isAllowedWebRequest(input: {
  url: string;
  resourceType: string;
  isChildFrame: boolean;
  allowedOrigin: string;
}): boolean {
  const { url, resourceType, isChildFrame, allowedOrigin } = input;

  // Child subframes themselves may only ever load srcdoc/blank documents.
  if (resourceType === 'subFrame') {
    return url === 'about:srcdoc' || url === 'about:blank';
  }

  // Requests initiated from inside a child iframe may only use inline data/about URLs (never backend or network).
  if (isChildFrame) {
    return url.startsWith('data:') || url.startsWith('about:');
  }

  // Main frame requests may use inline/blob/devtools schemes or exact loopback daemon origin.
  if (
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    url.startsWith('about:') ||
    url.startsWith('devtools:')
  ) {
    return true;
  }

  try {
    return new URL(url).origin === allowedOrigin;
  } catch {
    return false;
  }
}
