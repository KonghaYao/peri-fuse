import { relationalFilter } from "@peri-fuse/shared/src/db/relational-filter";
/**
 * GET /api/public/traces and GET /api/public/traces/:traceId
 *
 * Simplified ports of web/src/pages/api/public/traces/index.ts and
 * web/src/pages/api/public/traces/[traceId].ts (GET paths only, legacy
 * traces-table code path — the events-table path is not used in lite mode).
 */

import { filterAndValidateDbLegacyTraceScoreList, LangfuseNotFoundError } from "@peri-fuse/shared";
import { prisma } from "@peri-fuse/shared/src/db";
import { models as modelsTable } from "@peri-fuse/shared/src/db/schema/index.js";
import {
  getObservationsForTrace,
  getScoresForTraces,
  getTraceById,
  logger,
  TRACE_FIELD_GROUPS,
  traceException,
} from "@peri-fuse/shared/src/server";
import { clearTelemetryQueryFailure, getTelemetryDB } from "@peri-fuse/shared/src/server/adapters";
import Decimal from "decimal.js";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { Hono } from "hono";
import { authMiddleware, type LiteServerEnv } from "../auth";
import { responseCache } from "../response-cache";
import { GetTracesV1Query, GetTraceV1Query } from "../schemas/traces";
import { transformDbToApiObservation } from "../shaping/observations";
import { aggregateTraceMetrics, parseJsonValue } from "../shaping/trace-metrics";
import { generateTracesForPublicApi, getTracesCountForPublicApi } from "../shaping/traces";

const app = new Hono<LiteServerEnv>();

app.get("/api/public/traces", authMiddleware, responseCache(2_000), async (c) => {
  const auth = c.get("auth");

  const rawQuery = c.req.query();
  const tags = c.req.queries("tags");
  const parsed = GetTracesV1Query.safeParse({
    ...rawQuery,
    tags: tags && tags.length > 1 ? tags : rawQuery.tags,
  });
  if (!parsed.success) {
    return c.json({ message: "Invalid request data", error: parsed.error.issues }, 400);
  }
  const query = parsed.data;

  const filterProps = {
    projectId: auth.scope.projectId,
    page: query.page ?? undefined,
    limit: query.limit ?? undefined,
    fields: query.fields ?? undefined,
    userId: query.userId ?? undefined,
    name: query.name ?? undefined,
    tags: query.tags ?? undefined,
    environment: query.environment ?? undefined,
    sessionId: query.sessionId ?? undefined,
    version: query.version ?? undefined,
    release: query.release ?? undefined,
    fromTimestamp: query.fromTimestamp ?? undefined,
    toTimestamp: query.toTimestamp ?? undefined,
  };

  const [items, count] = await Promise.all([
    generateTracesForPublicApi({
      props: filterProps,
      advancedFilters: query.filter,
      orderBy: query.orderBy ?? null,
    }),
    getTracesCountForPublicApi({
      props: filterProps,
      advancedFilters: query.filter,
    }),
  ]);

  const finalCount = count || 0;
  return c.json({
    data: items.map((item) => ({
      ...item,
      externalId: null,
    })),
    meta: {
      page: query.page,
      limit: query.limit,
      totalItems: finalCount,
      totalPages: Math.ceil(finalCount / query.limit),
    },
  });
});

// ---------------------------------------------------------------------------
// GET /api/public/traces/metrics?traceIds=a,b,c
//
// Lite-mode-only aggregate endpoint backing the lite-web traces table. For the
// given trace ids it returns per-trace metrics (latency, tokens, cost, level
// counts, observation count). The optional `fields` parameter can request
// `metrics`, full `io`, or bounded `io_preview`; omitting it preserves the
// original full-IO response. Everything is computed directly from SQLite
// (mirrors web's `traces.metrics` tRPC + IO cells).
// Registered before the `:traceId` route so "metrics" is not matched as an id.
// ---------------------------------------------------------------------------

app.get("/api/public/traces/metrics", authMiddleware, responseCache(2_000), async (c) => {
  const auth = c.get("auth");
  const projectId = auth.scope.projectId;

  const traceIds = (c.req.query("traceIds") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (traceIds.length === 0) return c.json([]);

  const fieldsParam = c.req.query("fields");
  const fields = new Set(
    (fieldsParam ?? "")
      .split(",")
      .map((field) => field.trim())
      .filter(Boolean),
  );
  const includeIo = fieldsParam === undefined || fields.has("io");
  const includeIoPreview = !includeIo && fields.has("io_preview");
  const traceProjection = includeIo
    ? "id, project_id, input, input_codec, input_raw_size, output, output_codec, output_raw_size, metadata"
    : includeIoPreview
      ? "id, project_id, input, input_codec, input_raw_size, output, output_codec, output_raw_size, metadata"
      : "id";

  const db = getTelemetryDB();
  try {
    const placeholders = traceIds.map((_, i) => `@id${i}`).join(",");
    const params: Record<string, unknown> = { projectId };
    traceIds.forEach((id, i) => {
      params[`id${i}`] = id;
    });

    // IO 预览/正文可能超过单次查询的 64MB 解码预算（整页 trace 的正文很大）。
    // 超限时重试 metrics-only 投影：指标仍可用，IO 预览留空，而不是让整个
    // traces 表格请求失败。清除失败上下文，避免 responseCache 再次抛出。
    const loadRows = (projection: string) =>
      Promise.all([
        db.query<Record<string, unknown>>({
          query: `
            SELECT ${projection}
            FROM traces
            WHERE project_id = @projectId AND id IN (${placeholders}) AND is_deleted = 0
          `,
          params,
        }),
        db.query<Record<string, unknown>>({
          query: `
            SELECT trace_id, level, start_time, end_time, usage_details,
                   cost_details, total_cost
            FROM observations
            WHERE project_id = @projectId AND trace_id IN (${placeholders}) AND is_deleted = 0
          `,
          params,
        }),
      ]);
    let traceRows: Record<string, unknown>[];
    let obsRows: Record<string, unknown>[];
    try {
      [traceRows, obsRows] = await loadRows(traceProjection);
    } catch (error) {
      if (
        traceProjection !== "id" &&
        (error as { code?: unknown } | null)?.code === "RESULT_LIMIT"
      ) {
        clearTelemetryQueryFailure();
        logger.warn("[lite-server] traces/metrics IO limit exceeded; retrying metrics-only");
        [traceRows, obsRows] = await loadRows("id");
      } else {
        throw error;
      }
    }

    const ioByTrace = new Map<string, { input: unknown; output: unknown; metadata: unknown }>();
    for (const row of traceRows) {
      ioByTrace.set(String(row.id), {
        input: parseJsonValue(
          includeIoPreview && typeof row.input === "string"
            ? Array.from(row.input).slice(0, 500).join("")
            : row.input,
        ),
        output: parseJsonValue(
          includeIoPreview && typeof row.output === "string"
            ? Array.from(row.output).slice(0, 500).join("")
            : row.output,
        ),
        metadata: parseJsonValue(
          includeIoPreview && typeof row.metadata === "string"
            ? Array.from(row.metadata).slice(0, 500).join("")
            : row.metadata,
        ),
      });
    }

    const obsByTrace = new Map<string, Array<Record<string, unknown>>>();
    for (const row of obsRows) {
      const tid = String(row.trace_id);
      const list = obsByTrace.get(tid) ?? [];
      list.push(row);
      obsByTrace.set(tid, list);
    }

    const metrics = traceIds.map((traceId) => {
      const row = aggregateTraceMetrics(
        traceId,
        obsByTrace.get(traceId) ?? [],
        ioByTrace.get(traceId) ?? { input: null, output: null, metadata: null },
      );
      if (includeIo || includeIoPreview) return row;
      const { input: _input, output: _output, metadata: _metadata, ...metricsOnly } = row;
      return metricsOnly;
    });

    return c.json(metrics);
  } catch (error) {
    logger.error("[lite-server] traces/metrics query failed", error);
    throw error;
  }
});

app.get("/api/public/traces/:traceId", authMiddleware, responseCache(2_000), async (c) => {
  const auth = c.get("auth");

  const parsed = GetTraceV1Query.safeParse({
    traceId: c.req.param("traceId"),
    ...c.req.query(),
  });
  if (!parsed.success) {
    return c.json({ message: "Invalid request data", error: parsed.error.issues }, 400);
  }
  const { traceId } = parsed.data;

  const requestedFields = parsed.data.fields ?? TRACE_FIELD_GROUPS;
  const includeIO = requestedFields.includes("io");
  const includeObservations = requestedFields.includes("observations");
  const includeScores = requestedFields.includes("scores");
  const includeMetrics = requestedFields.includes("metrics");

  // eslint-disable-next-line @typescript-eslint/no-deprecated -- Legacy public API endpoint reads from the legacy traces table.
  const trace = await getTraceById({
    traceId,
    projectId: auth.scope.projectId,
    excludeInputOutput: !includeIO,
    excludeMetadata: !includeIO,
  });

  if (!trace) {
    throw new LangfuseNotFoundError(`Trace ${traceId} not found within authorized project`);
  }

  const [observations, scores] = await Promise.all([
    includeObservations || includeMetrics
      ? getObservationsForTrace({
          traceId,
          projectId: auth.scope.projectId,
          timestamp: trace.timestamp,
          includeIO: includeObservations,
        })
      : Promise.resolve([]),
    includeScores
      ? getScoresForTraces({
          projectId: auth.scope.projectId,
          traceIds: [traceId],
          timestamp: trace.timestamp,
        })
      : Promise.resolve([]),
  ]);

  const uniqueModels: string[] = Array.from(
    new Set(observations.map((r) => r.internalModelId).filter((r): r is string => Boolean(r))),
  );

  const models =
    uniqueModels.length > 0
      ? await prisma.query.models.findMany({
          where: relationalFilter(
            and(
              inArray(modelsTable.id, uniqueModels),
              or(eq(modelsTable.projectId, auth.scope.projectId), isNull(modelsTable.projectId)),
            ),
          ),
          with: {
            prices: true,
          },
        })
      : [];

  const observationsView = observations.map((o) => {
    const model = models.find((m) => m.id === o.internalModelId);
    const inputPrice = new Decimal(model?.prices.find((p) => p.usageType === "input")?.price ?? 0);
    const outputPrice = new Decimal(
      model?.prices.find((p) => p.usageType === "output")?.price ?? 0,
    );
    const totalPrice = new Decimal(model?.prices.find((p) => p.usageType === "total")?.price ?? 0);
    return {
      ...o,
      inputPrice,
      outputPrice,
      totalPrice,
    };
  });

  const outObservations = observationsView.map(transformDbToApiObservation);
  // As these are trace scores, we expect all scores to have a traceId set.
  const validatedScores = filterAndValidateDbLegacyTraceScoreList({
    scores,
    onParseError: traceException,
  });

  const obsStartTimes = observations
    .map((o) => o.startTime)
    .sort((a, b) => a.getTime() - b.getTime());
  const obsEndTimes = observations
    .map((o) => o.endTime)
    .filter((t) => t)
    .sort((a, b) => (a as Date).getTime() - (b as Date).getTime());

  const latencyMs =
    obsStartTimes.length > 0
      ? obsEndTimes.length > 0
        ? (obsEndTimes[obsEndTimes.length - 1] as Date).getTime() - obsStartTimes[0]?.getTime()
        : obsStartTimes.length > 1
          ? obsStartTimes[obsStartTimes.length - 1]?.getTime() - obsStartTimes[0]?.getTime()
          : undefined
      : undefined;

  return c.json({
    ...trace,
    input: includeIO ? parseJsonValue(trace.input) : null,
    output: includeIO ? parseJsonValue(trace.output) : null,
    externalId: null,
    metadata: includeIO ? trace.metadata : {},
    scores: includeScores ? validatedScores : [],
    latency: includeMetrics ? (latencyMs !== undefined ? latencyMs / 1000 : 0) : -1,
    observations: includeObservations ? outObservations : [],
    observationCount: includeMetrics ? observations.length : -1,
    htmlPath: `/project/${auth.scope.projectId}/traces/${traceId}`,
    totalCost: includeMetrics
      ? outObservations
          .reduce((acc, obs) => acc.add(obs.calculatedTotalCost ?? new Decimal(0)), new Decimal(0))
          .toNumber()
      : -1,
  });
});

export default app;
