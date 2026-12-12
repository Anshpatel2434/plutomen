/**
 * HTTP router for ingestion + retrieval.
 *
 *   POST /ingest   (auth) -> validate + enqueue a BullMQ ingest job
 *   POST /search   (auth) -> hybrid retrieve (RLS-scoped) -> optional generate
 *                            -> write audit row -> return { answer, results }
 *   GET  /healthz          -> liveness probe (no auth)
 *
 * All request bodies are zod-validated. Tenant identity always comes from the
 * verified JWT (req.auth.tenantId), never from the request body — a client
 * cannot ingest into or search another tenant.
 */
import { cleanTraceId, withTraceId } from "../trace";
import { Router, Request, Response, NextFunction } from "express";
import { z } from "zod";
import jwt from "jsonwebtoken";
import { requireAuth } from "../auth";
import { withTenant } from "../db";
import { config } from "../config";
import { buildSearchKey, cacheGetJSON, cacheSetJSON } from "../cache";
import { rateLimit, recordUsage, getUsage, approxTokens } from "../rateLimit";
import { enqueueIngest } from "../ingestion/queue";
import { RetrievalFilters } from "./hybrid";
import { retrieve } from "./retrieve";
import { generateAnswer, GenerationHooks } from "./generate";
import { draftCleaner } from "./citations";
import { condenseQuery } from "./condense";
import { isSelfContained } from "./followUp";
import { resolveEntities, resolveChatEntities, excludedByContrast, loadCatalog } from "./entities";
import {
  answerWithData,
  computeTables,
  computedBlock,
  hasComputed,
  coverageOf,
  displayRows,
  Computed,
  DataAnswer,
  HistoryTurn as DataHistoryTurn,
} from "../data/dataEngine";
import {
  createConversation,
  conversationExists,
  getRecentMessages,
  appendMessage,
} from "../conversation";

export const router = Router();

// A caller's x-trace-id tags this request's engine log lines (src/trace.ts).
router.use((req: Request, _res: Response, next: NextFunction) => {
  const id = cleanTraceId(req.header("x-trace-id"));
  if (id) withTraceId(id, next);
  else next();
});

/**
 * Try the data engine (counts, lists, comparisons, overviews — src/data/). It
 * answers only when the question needs the records computed; null sends the
 * question to search as before. Never fatal: any failure here also falls back.
 * Skipped when the caller set explicit filters, which only search applies.
 */
async function tryDataEngine(
  tenantId: string,
  question: string,
  history: DataHistoryTurn[],
  generate: boolean,
  filters: unknown
): Promise<DataAnswer | null> {
  if (!config.DATA_ENGINE || config.DATA_MODE !== "answer" || !generate) return null;
  if (filters && Object.values(filters as Record<string, unknown>).some((v) => v)) return null;
  try {
    return await answerWithData(tenantId, question, history);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[data] engine failed, falling back to search:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

/**
 * "augment" mode: only compute the tables. The search path then answers from
 * the tables AND the retrieved passages together. Same fallbacks as above.
 */
async function tryCompute(
  tenantId: string,
  question: string,
  history: DataHistoryTurn[],
  generate: boolean,
  filters: unknown,
  jobIds: string[] = []
): Promise<Computed | null> {
  if (!config.DATA_ENGINE || config.DATA_MODE !== "augment" || !generate) return null;
  if (filters && Object.values(filters as Record<string, unknown>).some((v) => v)) return null;
  try {
    const c = await computeTables(tenantId, question, history, jobIds);
    return hasComputed(c) ? c : null;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[data] compute failed, answering from search only:", err instanceof Error ? err.message : String(err));
    return null;
  }
}

/** Extra response fields when computed tables were used alongside search. */
function computedFields(c: Computed | null): Record<string, unknown> {
  if (!c || c.tables.length === 0) return {};
  return {
    route: "data",
    tables: c.tables.map((t) => ({ title: t.title, columns: t.columns, rows: displayRows(t), sql: t.sql })),
    coverage: coverageOf(c.tables, c.reportsTotal),
  };
}

/** Response fields of a data-engine answer (shared by /search and /chat). */
function dataBody(d: DataAnswer): Record<string, unknown> {
  return {
    answer: d.answer,
    citations: d.citations,
    results: [],
    route: "data",
    // The computed result itself, for the UI to show as tables.
    tables: d.tables.map((t) => ({ title: t.title, columns: t.columns, rows: displayRows(t), sql: t.sql })),
    coverage: d.coverage,
  };
}

/**
 * Express 4 does not catch errors thrown from async handlers: a rejected
 * promise (Ollama returning 500, a DB hiccup) became an unhandled rejection and
 * Node killed the WHOLE API process — every tenant's requests failed until a
 * restart. Forward async errors to Express's error middleware (server.ts) so a
 * failing request fails alone.
 */
function asyncRoute(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

// --- schemas ----------------------------------------------------------------

const IngestBody = z.object({
  mongoId: z.string().min(1),
  action: z.enum(["upsert", "delete"]).default("upsert"),
  fileRef: z.string().min(1).optional(),
  // Inline the workbook as base64 when the adapter does not share a filesystem.
  xlsxBase64: z.string().min(1).optional(),
  // Optional PDF twin of the same report (path or base64). Supplies POID,
  // Job ID and printed pages for citations; rejected if it is a different report.
  pdfRef: z.string().min(1).optional(),
  pdfBase64: z.string().min(1).optional(),
});

const SearchBody = z.object({
  query: z.string().min(1),
  topK: z.number().int().positive().max(50).optional(),
  filters: z
    .object({
      site: z.string().optional(),
      vendor: z.string().optional(),
      verdict: z.string().optional(),
    })
    .optional(),
  /** Set false to get raw retrieval hits without LLM generation. */
  generate: z.boolean().default(true),
});

const ChatBody = z.object({
  /** Continue an existing thread; omit (or pass an unknown id) to start fresh. */
  conversationId: z.string().min(1).optional(),
  message: z.string().min(1),
  topK: z.number().int().positive().max(50).optional(),
  filters: z
    .object({
      site: z.string().optional(),
      vendor: z.string().optional(),
      verdict: z.string().optional(),
    })
    .optional(),
  /** Set false to get retrieval hits (with rewritten query) but no LLM answer. */
  generate: z.boolean().default(true),
});

const DevTokenBody = z.object({
  tenantId: z.string().min(1),
  userId: z.string().min(1).optional(),
  roles: z.array(z.string()).optional(),
  sites: z.array(z.string()).optional(),
  vendors: z.array(z.string()).optional(),
});

// --- routes -----------------------------------------------------------------

router.get("/healthz", (_req: Request, res: Response) => {
  res.json({ status: "ok" });
});

/**
 * POST /dev/token — DEV-ONLY helper that mints an HS256 JWT so a browser dev UI
 * (e.g. the Angular app on http://localhost:4200) can obtain a token WITHOUT
 * ever seeing JWT_SECRET. This exists ONLY for local demos and MUST stay
 * disabled in production: when config.DEV_MODE is not true the route responds
 * 404 (effectively hidden). In the real app the client IdP supplies JWTs.
 *
 * No requireAuth / rateLimit here by design — it is the way to bootstrap a token
 * in dev. CORS preflight (OPTIONS) is handled globally in server.ts.
 */
router.post("/dev/token", (req: Request, res: Response) => {
  if (!config.DEV_MODE) {
    res.status(404).json({ error: "Not found" });
    return;
  }

  const parsed = DevTokenBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid body", details: parsed.error.flatten() });
    return;
  }
  const { tenantId, userId, roles, sites, vendors } = parsed.data;

  const token = jwt.sign(
    {
      sub: userId ?? "dev-user",
      tenant_id: tenantId,
      roles: roles ?? ["viewer"],
      sites: sites ?? [],
      vendors: vendors ?? [],
    },
    config.JWT_SECRET,
    { algorithm: "HS256", expiresIn: "12h" }
  );

  res.json({ token });
});

router.post("/ingest", requireAuth, rateLimit, asyncRoute(async (req: Request, res: Response) => {
  const parsed = IngestBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid body", details: parsed.error.flatten() });
    return;
  }
  const { mongoId, action, fileRef, xlsxBase64, pdfRef, pdfBase64 } = parsed.data;
  const tenantId = req.auth!.tenantId; // from verified JWT

  if (action === "upsert" && !fileRef && !xlsxBase64) {
    res.status(400).json({ error: "upsert requires fileRef or xlsxBase64" });
    return;
  }

  const jobId = await enqueueIngest({
    tenantId,
    mongoId,
    action,
    fileRef,
    pdfRef,
    parsedPayload:
      xlsxBase64 || pdfBase64 ? { xlsxBase64, pdfBase64 } : undefined,
  });

  res.status(202).json({ enqueued: true, jobId });
}));

router.post("/search", requireAuth, rateLimit, asyncRoute(async (req: Request, res: Response) => {
  const parsed = SearchBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid body", details: parsed.error.flatten() });
    return;
  }
  const { query, topK, filters, generate } = parsed.data;
  const { tenantId, userId } = req.auth!;

  // 0) Cache lookup (tenant-scoped). The key is derived from the VERIFIED
  //    tenantId (never the raw JWT) plus the request shape, so a hit for one
  //    tenant can never be served to another. Disabled entirely when
  //    CACHE_ENABLED=false.
  const cacheKey = config.CACHE_ENABLED
    ? buildSearchKey(tenantId, query, filters, topK, generate)
    : null;

  if (cacheKey) {
    const cached = await cacheGetJSON<Record<string, unknown>>(cacheKey);
    if (cached) {
      // A cache hit still counts as a search for metering, but produces no new
      // generated tokens (the answer was generated on the original miss).
      await recordUsage(tenantId, { searches: 1, genTokens: 0 });
      res.json({ ...cached, cached: true });
      return;
    }
  }

  // 0b) Questions that need the records counted, listed, compared or
  //     summarised are answered from the inspection tables (data engine).
  const data = await tryDataEngine(tenantId, query, [], generate, filters);
  if (data) {
    const body = dataBody(data);
    await withTenant(tenantId, async (client) => {
      await client.query(`INSERT INTO audit (tenant_id, user_id, query, retrieved_ids) VALUES ($1, $2, $3, $4)`, [
        tenantId,
        userId,
        query,
        [],
      ]);
    });
    if (cacheKey) await cacheSetJSON(cacheKey, body, config.CACHE_TTL_SECONDS);
    await recordUsage(tenantId, { searches: 1, genTokens: approxTokens(data.answer) });
    res.json(body);
    return;
  }

  // 1) Resolve reports named in the question (job / POID / vendor / report
  //    type) into hard filters, then hybrid retrieval (RLS-scoped to tenant
  //    inside hybridSearch). The resolution is deterministic for a given query
  //    and catalog, and ingest invalidates both, so the cache key stays valid.
  //    Questions asking for a list / count / comparison / the failures / the
  //    lot's decision also get every matching item (eval change 4).
  const resolved = await resolveEntities(tenantId, query);
  // Search and the data engine's queries run side by side.
  const [{ hits, facts }, computed] = await Promise.all([
    retrieve(tenantId, query, {
      topN: topK ?? 10,
      filters: { ...(filters as RetrievalFilters | undefined), ...resolved.filters },
    }),
    tryCompute(tenantId, query, [], generate, filters, resolved.applied.jobIds ?? []),
  ]);

  // 3) Optional grounded generation (answers are checked against their
  //    sources, eval change 9, and against the computed tables).
  const generation = generate
    ? await generateAnswer(query, hits, [], facts, computed ? { block: computedBlock(computed), tables: computed.tables } : null)
    : { answer: null, citations: hits.map((h) => h.citation), verification: undefined };

  // 4) Audit the request (RLS-scoped write). This is a WRITE, so it MUST go to
  //    the PRIMARY via withTenant() — never the read-only replica path (see
  //    src/db.ts withTenantRead). Retrieval above went through the read path
  //    (hybridSearch -> withTenantRead), but the audit INSERT stays on primary.
  //    Audit is written on every request, including cache misses; cache HITS
  //    short-circuit above and are not re-audited (the original request that
  //    populated the cache was audited).
  await withTenant(tenantId, async (client) => {
    // tenant_id here is the TRUSTED tenant from the verified JWT (req.auth),
    // never the request body — matching the app.tenant_id GUC that RLS enforces.
    await client.query(
      `INSERT INTO audit (tenant_id, user_id, query, retrieved_ids)
       VALUES ($1, $2, $3, $4)`,
      [tenantId, userId, query, hits.map((h) => h.id)]
    );
  });

  const responseBody = {
    answer: generation.answer,
    citations: generation.citations,
    results: hits,
    // Which reports the question was narrowed to (empty object = no narrowing).
    appliedFilters: resolved.applied,
    // Complete lists used for this question (eval change 4), and what the
    // answer check found (eval change 9) — for transparency and testing.
    aggregation: facts.map((f) => ({ heading: f.heading, counts: f.counts, listed: f.items.length })),
    verification: generation.verification,
    ...("answerFixes" in generation && generation.answerFixes ? { answerFixes: generation.answerFixes } : {}),
    ...computedFields(computed),
  };

  // 5) Populate the cache on a miss. `cached: true` is added only when SERVING
  //    from cache, so the stored copy never contains that flag.
  if (cacheKey) {
    await cacheSetJSON(cacheKey, responseBody, config.CACHE_TTL_SECONDS);
  }

  // 6) Meter usage on a successful (non-cached) response: one search plus an
  //    approximation of generated tokens from the answer length (0 when
  //    generation was skipped or produced no text).
  await recordUsage(tenantId, {
    searches: 1,
    genTokens: approxTokens(generation.answer),
  });

  res.json(responseBody);
}));

/**
 * POST /chat — multi-turn conversational retrieval with memory.
 *
 * Like /search but conversation-aware. Each turn:
 *   1) resolves (or creates) a tenant-scoped conversation,
 *   2) loads recent history (CHAT_HISTORY_TURNS),
 *   3) rewrites the follow-up into a STANDALONE search query (condenseQuery),
 *   4) runs the SAME hybrid retrieval as /search on that rewritten query,
 *   5) generates a grounded, cited answer (history is passed ONLY for coherence,
 *      never as a source of facts), and
 *   6) persists the user + assistant turns.
 *
 * NOT cached: every turn is conversation-specific, so unlike /search there is no
 * Redis cache path here. The /search cache path is left untouched.
 *
 * Tenant + user identity always come from the verified JWT (req.auth), never the
 * body. A conversationId that does not exist FOR THIS TENANT (RLS returns
 * nothing) is treated as "not found" and a fresh conversation is created — a
 * client can never attach to or read another tenant's conversation.
 */
router.post("/chat", requireAuth, rateLimit, asyncRoute(async (req: Request, res: Response) => {
  const parsed = ChatBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid body", details: parsed.error.flatten() });
    return;
  }
  res.json(await chatTurn(req.auth!, parsed.data));
}));

/**
 * POST /chat/stream — the same turn as POST /chat, sent as server-sent events
 * so a client can show progress instead of waiting for the whole answer:
 *
 *   event: status  data: {"stage":"searching" | "writing" | "checking"}
 *   event: delta   data: {"text":"..."}     pieces of the first draft
 *   event: final   data: { ...the POST /chat response body... }
 *   event: error   data: {"error":"internal_error"}
 *
 * The draft is checked against the records after it is written and may be
 * corrected, so `final.answer` is the answer of record: a client replaces the
 * streamed draft with it.
 */
router.post("/chat/stream", requireAuth, rateLimit, asyncRoute(async (req: Request, res: Response) => {
  const parsed = ChatBody.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid body", details: parsed.error.flatten() });
    return;
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    // nginx (the web container, most reverse proxies): pass events through as they come.
    "X-Accel-Buffering": "no",
  });
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  // A comment line every 15 s keeps idle proxies from closing the connection.
  const beat = setInterval(() => res.write(": keep-alive\n\n"), 15000);
  const cleaner = draftCleaner((text) => send("delta", { text }));
  try {
    const body = await chatTurn(req.auth!, parsed.data, {
      onStage: (stage) => send("status", { stage }),
      onDelta: cleaner.push,
      onChecking: () => {
        cleaner.end();
        send("status", { stage: "checking" });
      },
    });
    send("final", body);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[chat/stream] failed:", err instanceof Error ? err.message : String(err));
    send("error", { error: "internal_error" });
  } finally {
    clearInterval(beat);
    res.end();
  }
}));

interface ChatHooks extends GenerationHooks {
  onStage?: (stage: "searching" | "writing") => void;
}

/** One conversation turn: the work behind POST /chat and POST /chat/stream. */
async function chatTurn(
  auth: { tenantId: string; userId: string },
  body: z.infer<typeof ChatBody>,
  hooks: ChatHooks = {}
): Promise<Record<string, unknown>> {
  const { conversationId: reqConversationId, message, topK, filters, generate } = body;
  const { tenantId, userId } = auth; // trusted identity from the JWT
  hooks.onStage?.("searching");

  // 1) Resolve the conversation. Reuse the supplied id only if it exists for
  //    THIS tenant; otherwise start a fresh thread (never leak across tenants).
  let conversationId: string;
  if (reqConversationId && (await conversationExists(tenantId, reqConversationId))) {
    conversationId = reqConversationId;
  } else {
    const created = await createConversation(tenantId, userId, message.slice(0, 80));
    conversationId = created.id;
  }

  // 2) Load recent history (chronological). Empty for a brand-new conversation.
  const history = await getRecentMessages(
    tenantId,
    conversationId,
    config.CHAT_HISTORY_TURNS
  );

  // 2a) Does this turn lean on the ones before it? A question that stands on
  //     its own ("how many different vendors are covered?") runs as if it were
  //     the first turn: history exists to resolve "it" and "the other one", and
  //     applied to a standalone question it only narrows it to whatever report
  //     came up earlier (see followUp.ts). `own` resolves the entities the user
  //     named in THIS message — the rewrite's, if any, are added at step 4.
  const own = await resolveChatEntities(tenantId, message, message);
  const namesOwnEntity = Object.values(own.applied).some((v) => (v as string[] | undefined)?.length);
  const turnHistory = isSelfContained(message, namesOwnEntity) ? [] : history;

  // 2b) "What about the OTHER VendorB job?": the report already discussed is
  //     the one answer that cannot be right. Worked out here, before anything
  //     answers the turn, because it decides which path is allowed to.
  const excluded = excludedByContrast(message, turnHistory, await loadCatalog(tenantId));
  const excluding = excluded.jobIds.length > 0 || excluded.poids.length > 0;

  // 2c) Questions that need the records counted, listed, compared or
  //     summarised are answered from the inspection tables (data engine) —
  //     but never a contrastive one. The engine answers from model-written SQL
  //     with no way to say "any report except that one", so asked for "the
  //     other VendorA report" it answers about the report just discussed.
  //     Retrieval can exclude it as a filter (step 4b), so that path takes
  //     these turns instead.
  const data = excluding
    ? null
    : await tryDataEngine(tenantId, message, turnHistory, generate, filters);
  if (data) {
    await appendMessage(tenantId, conversationId, "user", message);
    await appendMessage(tenantId, conversationId, "assistant", data.answer, data.citations);
    await withTenant(tenantId, async (client) => {
      await client.query(`INSERT INTO audit (tenant_id, user_id, query, retrieved_ids) VALUES ($1, $2, $3, $4)`, [
        tenantId,
        userId,
        message,
        [],
      ]);
    });
    await recordUsage(tenantId, { searches: 1, genTokens: approxTokens(data.answer) });
    return { conversationId, ...dataBody(data) };
  }

  // 3) History-aware rewrite -> standalone search query. Falls back to `message`
  //    on empty history (so a standalone question is never rewritten) or any
  //    Ollama error (never blocks the chat).
  const searchQuery = await condenseQuery(turnHistory, message);

  // 4) Resolve the report(s) the turn is about — from the user's own message,
  //    plus the rewrite unless the message is contrastive ("the OTHER VendorB
  //    job") — then hybrid retrieval (RLS-scoped) on the rewritten query.
  const resolved =
    searchQuery === message ? own : await resolveChatEntities(tenantId, message, searchQuery);
  // 4b) The rewrite says the contrast in words ("... not PH2099000002"), which
  //     retrieval cannot act on, so the report worked out at step 2b is
  //     excluded as a filter instead.
  const searchFilters: RetrievalFilters = {
    ...(filters as RetrievalFilters | undefined),
    ...resolved.filters,
    ...(excluded.jobIds.length ? { excludeJobIds: excluded.jobIds } : {}),
    ...(excluded.poids.length ? { excludePoids: excluded.poids } : {}),
  };
  // A follow-up ("and for VendorA?") reaches the data engine with what it stands for.
  const engineQuestion = searchQuery !== message ? `${message}\n(In full: ${searchQuery})` : message;
  const [retrieved, computed] = await Promise.all([
    retrieve(tenantId, searchQuery, { topN: topK ?? 8, filters: searchFilters }),
    // Sits out a contrastive turn for the same reason as step 2c: it cannot
    // express "not that report", and the rewrite may even hand it the one
    // being excluded. Dormant unless DATA_MODE=augment, guarded regardless.
    excluding
      ? Promise.resolve(null)
      : tryCompute(tenantId, engineQuestion, turnHistory, generate, filters, resolved.applied.jobIds ?? []),
  ]);
  // There may BE no other report ("the other VendorD lot" when there is only
  // one): answering from the one we have beats answering from nothing. The
  // excluded report is then back in the sources, so the answer step must not
  // be told to keep quiet about it.
  const fellBack = retrieved.hits.length === 0 && excluding;
  const { hits, facts } = fellBack
    ? await retrieve(tenantId, searchQuery, {
        topN: topK ?? 8,
        filters: { ...(filters as RetrievalFilters | undefined), ...resolved.filters },
      })
    : retrieved;
  const keptOut = fellBack ? [] : [...excluded.jobIds, ...excluded.poids];

  // 6) Grounded generation. The ORIGINAL user `message` is the question; history
  //    is passed only for conversational coherence (see generateAnswer's
  //    grounding invariant) — answers stay grounded in the retrieved context.
  if (generate) hooks.onStage?.("writing");
  const generation = generate
    ? await generateAnswer(
        message,
        hits,
        turnHistory,
        facts,
        computed ? { block: computedBlock(computed), tables: computed.tables } : null,
        hooks,
        keptOut
      )
    : { answer: null as string | null, citations: hits.map((h) => h.citation), verification: undefined };

  // 7) Persist both turns (user first, then assistant) so the next turn has
  //    context. Writes go to the primary via appendMessage -> withTenant.
  await appendMessage(tenantId, conversationId, "user", message);
  if (generation.answer !== null) {
    await appendMessage(
      tenantId,
      conversationId,
      "assistant",
      generation.answer,
      generation.citations
    );
  }

  // 8) Audit the request (RLS-scoped WRITE, primary via withTenant) — same
  //    pattern as /search. tenant_id/user_id are the trusted JWT values.
  await withTenant(tenantId, async (client) => {
    await client.query(
      `INSERT INTO audit (tenant_id, user_id, query, retrieved_ids)
       VALUES ($1, $2, $3, $4)`,
      [tenantId, userId, searchQuery, hits.map((h) => h.id)]
    );
  });

  // 9) Meter usage (same as /search): one "search" plus approx generated tokens.
  await recordUsage(tenantId, {
    searches: 1,
    genTokens: approxTokens(generation.answer),
  });

  return {
    conversationId,
    answer: generation.answer,
    citations: generation.citations,
    results: hits,
    rewrittenQuery: searchQuery,
    appliedFilters: resolved.applied,
    aggregation: facts.map((f) => ({ heading: f.heading, counts: f.counts, listed: f.items.length })),
    verification: generation.verification,
    ...("answerFixes" in generation && generation.answerFixes ? { answerFixes: generation.answerFixes } : {}),
    ...computedFields(computed),
  };
}

/**
 * GET /usage — today's per-tenant usage counters (searches + approx genTokens),
 * scoped to the VERIFIED tenant from the JWT. Read-only; no rate limit needed.
 */
router.get("/usage", requireAuth, asyncRoute(async (req: Request, res: Response) => {
  const { tenantId } = req.auth!;
  const usage = await getUsage(tenantId);
  res.json(usage);
}));
