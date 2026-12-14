export interface MetricPoint {
  name: string;
  value: number;
  step: number;
  timestamp?: number;
}

export interface MetricsDocument {
  schema_version: 1;
  metrics: MetricPoint[];
}

export interface RunSummaryMetrics {
  primary_final: number | null;
  primary_best: number | null;
  wall_time_sec: number | null;
}

export function validateMetrics(value: unknown): MetricsDocument {
  if (!value || typeof value !== 'object') throw new Error('Metrics must be an object');
  const doc = value as Record<string, unknown>;
  if (Object.keys(doc).some(key => !['schema_version', 'metrics'].includes(key))) {
    throw new Error('Unknown metrics document field');
  }
  if (doc.schema_version !== 1 || !Array.isArray(doc.metrics) || doc.metrics.length === 0) {
    throw new Error('Expected schema_version: 1 and a nonempty metrics array');
  }
  if (doc.metrics.length > 100000) throw new Error('At most 100,000 metric points per document');
  const seen = new Set<string>();
  const metrics = doc.metrics.map((input: unknown) => {
    if (!input || typeof input !== 'object') throw new Error('Metric points must be objects');
    const p = input as Record<string, unknown>;
    if (Object.keys(p).some(key => !['name', 'value', 'step', 'timestamp'].includes(key))) {
      throw new Error('Unknown metric point field');
    }
    if (typeof p.name !== 'string' || !p.name.trim() || p.name.length > 250) {
      throw new Error('Each metric needs a name (1–250 characters)');
    }
    if (typeof p.value !== 'number' || !Number.isFinite(p.value)) {
      throw new Error('Metric value must be finite');
    }
    if (typeof p.step !== 'number' || !Number.isSafeInteger(p.step) || p.step < 0) {
      throw new Error('Metric step must be a nonnegative safe integer');
    }
    if (p.timestamp !== undefined && (typeof p.timestamp !== 'number' || !Number.isSafeInteger(p.timestamp) || p.timestamp < 0)) {
      throw new Error('Metric timestamp must be epoch milliseconds');
    }
    const key = JSON.stringify([p.name, p.step]);
    if (seen.has(key)) throw new Error(`Duplicate metric/step: ${p.name}/${p.step}`);
    seen.add(key);
    return {
      name: p.name,
      value: p.value,
      step: p.step,
      ...(p.timestamp !== undefined ? { timestamp: p.timestamp as number } : {}),
    };
  });
  return { schema_version: 1, metrics };
}

export function parseMetricsJsonl(raw: string, options: { toleratePartialTail?: boolean } = {}): MetricsDocument {
  const lines = raw.split(/\r?\n/);
  const deduped = new Map<string, MetricPoint>();
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      if (options.toleratePartialTail && i === lines.length - 1) break;
      throw new Error(`Invalid JSONL at line ${i + 1}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`JSONL line ${i + 1} must be a JSON object`);
    }
    const obj = parsed as Record<string, unknown>;
    const batch: unknown[] = [];
    if ('metrics' in obj && obj.metrics && typeof obj.metrics === 'object' && !Array.isArray(obj.metrics)) {
      const step = obj.step;
      const ts = obj.timestamp;
      for (const [name, value] of Object.entries(obj.metrics as Record<string, unknown>)) {
        batch.push({ name, value, step, ...(ts !== undefined ? { timestamp: ts } : {}) });
      }
    } else {
      batch.push(obj);
    }
    // Validate every point strictly before deduplicating (last-write-wins per (name, step)).
    const validated = validateMetrics({ schema_version: 1, metrics: batch });
    for (const point of validated.metrics) {
      deduped.set(JSON.stringify([point.name, point.step]), point);
    }
  }
  return validateMetrics({ schema_version: 1, metrics: [...deduped.values()] });
}
