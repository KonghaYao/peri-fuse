import { getTelemetryDB } from "@peri-fuse/shared/src/server/adapters";
import { toMs } from "./trace-metrics";

type MetricRow = {
  trace_id: string;
  total_cost: number | null;
  input_cost: number | null;
  output_cost: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  total_tokens: number | null;
  cached_tokens: number | null;
  gross_input_tokens: number | null;
};

type SpanRow = {
  trace_id: string;
  starts: number;
  first: string | null;
  last: string | null;
  ended: string | null;
};

/**
 * Session trace metrics.
 *
 * `trace_metrics` is the ingestion-maintained aggregate of the same observation
 * expressions used here historically (`SUM(total_cost)`, `json_extract(
 * usage_details ...)`). Reading one row per trace turns a session with tens of
 * thousands of spans from a multi-second JSON scan into a primary-key lookup.
 * Latency still needs the span bounds, so that part reads the observations
 * index only (MIN/MAX/COUNT, no JSON extraction).
 */
export async function getSessionTraceMetrics(projectId: string, traceIds: string[]) {
  const rows: MetricRow[] = [];
  const spans: SpanRow[] = [];
  const db = getTelemetryDB();
  // Default SDK responses can contain more IDs than SQLite's parameter limit.
  for (let offset = 0; offset < traceIds.length; offset += 500) {
    const batch = traceIds.slice(offset, offset + 500);
    const params: Record<string, unknown> = { projectId };
    batch.forEach((id, index) => {
      params[`id${index}`] = id;
    });
    const inClause = batch.map((_, i) => `@id${i}`).join(",");
    const [metricRows, spanRows] = await Promise.all([
      db.query<MetricRow>({
        query: `SELECT trace_id, total_cost, input_cost, output_cost,
          input_tokens, output_tokens, total_tokens, cached_tokens, gross_input_tokens
          FROM trace_metrics
          WHERE project_id = @projectId AND trace_id IN (${inClause})`,
        params,
      }),
      db.query<SpanRow>({
        query: `SELECT trace_id, COUNT(start_time) AS starts,
          MIN(start_time) AS first, MAX(start_time) AS last, MAX(end_time) AS ended
          FROM observations
          WHERE project_id = @projectId AND trace_id IN (${inClause}) AND is_deleted = 0
          GROUP BY trace_id`,
        params,
      }),
    ]);
    rows.push(...metricRows);
    spans.push(...spanRows);
  }
  const spanByTrace = new Map(spans.map((row) => [row.trace_id, row]));
  return new Map(
    rows.map((row) => {
      const span = spanByTrace.get(row.trace_id);
      const first = toMs(span?.first);
      const last = toMs(span?.ended) ?? ((span?.starts ?? 0) > 1 ? toMs(span?.last) : null);
      const cached = row.cached_tokens ?? 0;
      const gross = row.gross_input_tokens ?? 0;
      const totalCost = row.total_cost ?? 0;
      const fallbackCost = (row.input_cost ?? 0) + (row.output_cost ?? 0);
      return [
        row.trace_id,
        {
          latency: first !== null && last !== null ? (last - first) / 1000 : null,
          promptTokens: row.input_tokens ?? 0,
          completionTokens: row.output_tokens ?? 0,
          totalTokens: row.total_tokens ?? 0,
          cachedTokens: cached,
          cacheHitRate: gross > 0 ? cached / gross : 0,
          totalCost: totalCost > 0 ? totalCost : fallbackCost > 0 ? fallbackCost : null,
        },
      ];
    }),
  );
}
