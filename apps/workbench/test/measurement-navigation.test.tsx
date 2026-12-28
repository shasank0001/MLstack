import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { installDom } from './install-dom.js';

test('navigate recorded samples including duplicate steps, refreshes, tiny values and metric changes', async () => {
  const env = installDom();
  const { createRoot } = await import('react-dom/client');
  const { RunMeasurementsChart } = await import('../src/components/ExperimentInspector.js');
  const root = createRoot(env.host);
  const render = async (values: number[], metricName = 'loss') => act(async () => {
    root.render(<RunMeasurementsChart metricName={metricName} live emaAlpha={0.6}
      points={values.map((value, i) => ({ step: [0, 5, 5, 100, 210][i]!, value, name: metricName }))}/>);
  });
  try {
    await render([0, 3, 2, 1]);
    const chart = env.host.querySelector<SVGSVGElement>('svg')!;
    assert.equal(chart.getAttribute('tabindex'), '0');
    const press = async (key: string) => act(async () => {
      chart.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    });
    const readout = () => env.host.querySelector('.measurement-readout')!.textContent!;
    await press('ArrowLeft');
    assert.match(readout(), /step 5.*loss=2/);
    assert.match(readout(), /EMA/);
    await press('ArrowLeft');
    assert.match(readout(), /step 5.*loss=3/);
    await render([0, 4, 2, 1, 0.9]);
    assert.match(readout(), /step 5.*loss=4/);
    await press('Home');
    assert.match(readout(), /step 0.*loss=0/);
    await press('End');
    assert.match(readout(), /step 210.*loss=0.9/);
    await render([1, 0.000000012], 'lr');
    assert.match(readout(), /lr=1.2e-8/);
    assert.doesNotMatch(readout(), /loss/);
  } finally {
    await act(async () => root.unmount());
    env.restore();
  }
});
