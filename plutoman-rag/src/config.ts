/**
 * Centralized, validated configuration.
 * Loads .env once and validates it with zod so the process fails fast on
 * misconfiguration instead of blowing up deep inside a request.
 */
import * as dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const ConfigSchema = z.object({
  DATABASE_URL: z.string().url({ message: "DATABASE_URL must be a valid URL" }),
  // Owner/superuser connection used ONLY by the migration runner (it creates
  // extensions, roles, tables, policies — things the least-privilege app role
  // deliberately cannot do). Optional: falls back to DATABASE_URL if unset.
  MIGRATION_DATABASE_URL: z.string().url().optional(),
  REDIS_URL: z.string().url(),
  OLLAMA_URL: z.string().url(),

  EMBED_MODEL: z.string().min(1).default("nomic-embed-text"),
  EMBED_DIM: z.coerce.number().int().positive().default(768),
  EMBED_VERSION: z.string().min(1).default("v1"),
  GEN_MODEL: z.string().min(1).default("mistral"),

  JWT_SECRET: z.string().min(1),

  // --- Conversation memory (multi-turn /chat) -----------------------------
  // How many recent conversation turns to load as history for a /chat turn.
  // Used for (a) history-aware query rewriting (condenseQuery) and (b)
  // conversational coherence in generation. History is NEVER a source of facts.
  CHAT_HISTORY_TURNS: z.coerce.number().int().positive().default(6),

  // --- Free-form documents (PDF / TXT / CSV / MD uploads) -----------------
  // Size and overlap of the passages a free-form document is cut into.
  PROSE_CHUNK_CHARS: z.coerce.number().int().positive().default(1200),
  PROSE_CHUNK_OVERLAP: z.coerce.number().int().nonnegative().default(180),

  // --- Document uploads (web UI) -------------------------------------------
  UPLOAD_MAX_MB: z.coerce.number().positive().default(15),
  UPLOAD_MAX_FILES: z.coerce.number().int().positive().default(50),
  // Access codes for a hosted demo, "tenant=code;tenant2=code2". Empty = the
  // /demo/login route is disabled. Codes are secrets: never commit them.
  DEMO_ACCESS_CODES: z.string().default(""),

  // --- Data engine (counts, lists, comparisons, overviews) ---------------
  // Questions that need every matching record are answered by a database
  // query the model writes over the inspection tables (src/data/). "false"
  // sends every question to search, as before.
  DATA_ENGINE: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),
  // "answer": the engine words its own answer from the result tables.
  // "augment": the tables are handed to the search path's answer step, next
  // to the retrieved passages, so one answer can use both.
  // Default "augment": the mode every evaluation runs and docs/INTEGRATION.md ships.
  DATA_MODE: z.enum(["answer", "augment"]).default("augment"),
  // Ready-made reports (src/data/reports.ts): the model first picks one of a
  // fixed set of reports for the question; the model-written query is the
  // fallback when none fits. "false" = always the model-written query.
  // OFF by default: measured 2026-11-12 on Ministral 3 14B it did not beat the
  // model-written query on unseen questions (sealed B 93 vs 97, D 47 vs 48).
  DATA_REPORTS: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // Last-step answer fixes from the rows (src/data/answerFixes.ts): comma list of
  // vendors, fields, unrecorded; "all" (v0.5.2 default); "off" = v0.5.1
  // behaviour; "shadow" = off, but each fixed answer is returned beside it as
  // answerFixes (eval only).
  ANSWER_FIXES: z.string().default("all"),
  // Model that writes the query and words the result. Empty = GEN_MODEL.
  DATA_MODEL: z.string().default(""),

  // --- Model server ---------------------------------------------------------
  // "ollama": Ollama at OLLAMA_URL (default). "openai": any server that speaks
  // the OpenAI chat-completions API at LLM_BASE_URL, e.g. vLLM
  // (http://host:8000/v1). GEN_MODEL is then the model name that server uses.
  // Embeddings stay on Ollama in both cases.
  LLM_PROVIDER: z.enum(["ollama", "openai"]).default("ollama"),
  LLM_BASE_URL: z.string().url().optional(),
  LLM_API_KEY: z.string().optional(),
  // A reasoning model behind LLM_BASE_URL (Mistral's Magistral): "true" sends
  // Mistral's thinking template in front of every system prompt, so the model
  // works the question through before it answers. The thinking is not shown.
  LLM_REASONING: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
  // Tokens allowed for that thinking, on top of each call's own answer budget.
  LLM_REASONING_TOKENS: z.coerce.number().int().min(0).default(4000),
  // Sampling for the "openai" provider. 0 = repeatable. Reasoning models are
  // usually run warmer (Mistral recommends 0.7 with top_p 0.95 for Magistral).
  LLM_TEMPERATURE: z.coerce.number().min(0).max(2).default(0),
  LLM_TOP_P: z.coerce.number().gt(0).max(1).default(1),
  // Deadline for ONE model call (not for a whole question, which makes several:
  // the data engine plans, repairs and re-plans before the answer is written).
  // Without it a wedged or thrashing model leaves the request hanging forever,
  // holding its connection, with nothing for the UI to show. Raise it on slow
  // hardware: a model that does not fit in VRAM runs at a few tokens a second,
  // where one 2500-token call alone can take ten minutes.
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).default(300_000),

  // --- Keyword ranker (eval change 8) ------------------------------------
  // Share (0..1) of a question's rarity-weighted (IDF) words a chunk must
  // contain to count as a keyword match. See src/retrieval/keywords.ts.
  KW_MIN_MATCH_SHARE: z.coerce.number().min(0).max(1).default(0.4),

  // --- Answer check (eval change 9) ----------------------------------------
  // Check each generated answer against its sources and retry once with the
  // problems found (see src/retrieval/verify.ts). "false" turns it off.
  VERIFY_ANSWERS: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),

  // --- Phase-3: JWT hardening ---------------------------------------------
  // Optional issuer/audience validation. When set, jwt.verify enforces the
  // `iss` / `aud` claims; when unset, the check is skipped (HS256 default).
  JWT_ISSUER: z.string().min(1).optional(),
  JWT_AUDIENCE: z.string().min(1).optional(),

  PORT: z.coerce.number().int().positive().default(3000),

  // --- Phase-2: Redis query cache -----------------------------------------
  // TTL (seconds) applied to cached /search responses. Keep short enough that
  // eventual staleness between ingests is acceptable; ingest also proactively
  // invalidates the tenant's cache (see src/cache.ts + ingestWorker.ts).
  CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(300),
  // Master switch. When false, /search bypasses the cache entirely (no reads,
  // no writes). Coerced boolean so "false"/"0" in .env disable it.
  CACHE_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),

  // --- Phase-2 (cont.): per-tenant rate limiting --------------------------
  // Max /search + /ingest requests per tenant per fixed 60s window. Requests
  // beyond this within the same window get a 429 with Retry-After.
  RATE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(120),
  // Master switch. When false, the rateLimit middleware is a no-op. Coerced
  // boolean (same enum/transform style as CACHE_ENABLED) so "false"/"0" disable it.
  RATE_LIMIT_ENABLED: z
    .enum(["true", "false", "1", "0"])
    .default("true")
    .transform((v) => v === "true" || v === "1"),

  // --- Phase-2 (cont.): read/write split ----------------------------------
  // Optional read-replica connection string. Reads (hybrid retrieval) route
  // here; writes (ingest, audit) always go to DATABASE_URL (the primary). When
  // unset, reads fall back to the primary so the app runs with no replica.
  // Like DATABASE_URL, this can point at its own PgBouncer (transaction mode).
  READ_DATABASE_URL: z.string().url().optional(),

  // --- Dev UI support (CORS + dev-only token endpoint) --------------------
  // Comma-separated list of browser origins allowed to call this API (CORS).
  // Kept as a raw string here; parsed into an array where used (see server.ts).
  // Default matches the local Angular dev UI.
  CORS_ORIGINS: z.string().min(1).default("http://localhost:4200"),
  // Master switch for the dev-only POST /dev/token endpoint. When false the
  // endpoint responds 404 (effectively hidden in prod). Coerced boolean (same
  // enum/transform style as CACHE_ENABLED) so "true"/"1" enable it. Default
  // false — enable ONLY for local demos; the real app supplies JWTs.
  DEV_MODE: z
    .enum(["true", "false", "1", "0"])
    .default("false")
    .transform((v) => v === "true" || v === "1"),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

/** Parsed, validated, immutable config for the whole process. */
export const config: AppConfig = ConfigSchema.parse(process.env);
