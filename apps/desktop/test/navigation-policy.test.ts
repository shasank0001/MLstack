import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isAllowedFrameNavigation, isAllowedWebRequest } from '../src/navigation-policy.js';

const ORIGIN = 'http://127.0.0.1:4173';

test('isAllowedFrameNavigation confines main frame to daemon origin and confines child iframes strictly to about:srcdoc/blank', () => {
  assert.equal(isAllowedFrameNavigation({ url: `${ORIGIN}/`, isMainFrame: true, allowedOrigin: ORIGIN }), true);
  assert.equal(isAllowedFrameNavigation({ url: 'https://evil.example/', isMainFrame: true, allowedOrigin: ORIGIN }), false);
  assert.equal(isAllowedFrameNavigation({ url: 'http://127.0.0.1:9999/', isMainFrame: true, allowedOrigin: ORIGIN }), false);

  // Child iframes may ONLY load about:srcdoc / about:blank — NEVER even the local daemon origin.
  assert.equal(isAllowedFrameNavigation({ url: 'about:srcdoc', isMainFrame: false, allowedOrigin: ORIGIN }), true);
  assert.equal(isAllowedFrameNavigation({ url: 'about:blank', isMainFrame: false, allowedOrigin: ORIGIN }), true);
  assert.equal(isAllowedFrameNavigation({ url: `${ORIGIN}/api/status`, isMainFrame: false, allowedOrigin: ORIGIN }), false);
  assert.equal(isAllowedFrameNavigation({ url: 'https://evil.example/', isMainFrame: false, allowedOrigin: ORIGIN }), false);
});

test('isAllowedWebRequest blocks external network access and prevents sandboxed child iframes from hitting loopback daemon', () => {
  // Main frame allows loopback daemon + inline/blob/devtools
  assert.equal(
    isAllowedWebRequest({ url: `${ORIGIN}/api/events/stream`, resourceType: 'xhr', isChildFrame: false, allowedOrigin: ORIGIN }),
    true,
  );
  assert.equal(
    isAllowedWebRequest({ url: 'blob:http://127.0.0.1:4173/worker-1', resourceType: 'script', isChildFrame: false, allowedOrigin: ORIGIN }),
    true,
  );
  assert.equal(
    isAllowedWebRequest({ url: 'https://cdn.example.com/chart.js', resourceType: 'script', isChildFrame: false, allowedOrigin: ORIGIN }),
    false,
  );

  // Subframe navigation requests blocked except about:srcdoc / about:blank
  assert.equal(
    isAllowedWebRequest({ url: 'about:srcdoc', resourceType: 'subFrame', isChildFrame: false, allowedOrigin: ORIGIN }),
    true,
  );
  assert.equal(
    isAllowedWebRequest({ url: `${ORIGIN}/`, resourceType: 'subFrame', isChildFrame: false, allowedOrigin: ORIGIN }),
    false,
  );

  // Requests initiated from inside a child iframe cannot hit backend or network, only data:/about:
  assert.equal(
    isAllowedWebRequest({ url: 'data:image/png;base64,AA==', resourceType: 'image', isChildFrame: true, allowedOrigin: ORIGIN }),
    true,
  );
  assert.equal(
    isAllowedWebRequest({ url: `${ORIGIN}/api/status`, resourceType: 'xhr', isChildFrame: true, allowedOrigin: ORIGIN }),
    false,
  );
  assert.equal(
    isAllowedWebRequest({ url: 'https://evil.example/exfil', resourceType: 'image', isChildFrame: true, allowedOrigin: ORIGIN }),
    false,
  );
});
