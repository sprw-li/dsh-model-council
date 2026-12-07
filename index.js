/**
 * Host half of dsh-model-council.
 *
 * Serves the configured model catalog and runs one council:
 *   1. answers  - every selected model answers the question in parallel
 *                 (read-only subagent seats when enabled, else raw model calls);
 *   2. reviews  - every model reviews the anonymized answers and ranks them;
 *   3. chairman - one elected model synthesizes consensus, dissent and advice.
 *
 * The Client half polls `GET /council/run/<id>` for a snapshot while the run
 * streams, so no long-lived socket is required.
 *
 * Routes (same origin, cookie auth):
 *   GET  /council/                build marker
 *   GET  /council/models          configured providers and text models
 *   GET  /council/workspace       session workspace resolution (cwd / registry)
 *   GET  /council/runs            recent runs for one session (reattach after reload)
 *   GET  /council/diag            runs and live agents, for diagnosis
 *   POST /council/run             { question, models, ... } -> { runId }
 *   GET  /council/run/<id>        run snapshot
 *   POST /council/run/<id>/resume { mode: 'silent' | 'wake' } deliver the conclusion
 *   POST /council/run/<id>/cancel stop the run and dispose every live seat
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, sep } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const inject = ['webServer', 'llm', 'agents', 'subagents', 'tools']

/** Selected models per run. */
const MAX_MODELS = 6
/** Longest accepted question. */
const MAX_QUESTION = 20000
/** Per-answer characters forwarded to the review and chairman prompts. */
const MAX_ANSWER_CHARS = 6000
const ANSWER_MAX_TOKENS = 16384
const REVIEW_MAX_TOKENS = 16384
const CHAIRMAN_MAX_TOKENS = 16384
/** Retry budget for reasoning-only responses that burned the first one. */
const RETRY_MAX_TOKENS = 32768
/**
 * One model call, not one run.
 *
 * Was 300000 (5 min). Measured on a real run: healthy seats reached
 * time-to-first-token of 54 / 118 / 214 / 218 / 284 s on this link, so a
 * reasoning model that then generates up to ANSWER_MAX_TOKENS routinely
 * exceeded 5 min. The result was not a slow run but a LOST one — every seat
 * timed out and the run ended `所有模型作答失败`.
 *
 * 600000 (10 min) leaves room for the measured ttft plus generation, and is
 * still clamped by `remaining()` so one attempt can never overrun the run
 * deadline (RUN_TIMEOUT_MS).
 */
const CALL_TIMEOUT_MS = 600000
/** A subagent seat must finish startup within this bound. */
const SEAT_START_TIMEOUT_MS = 60000
/** A subagent seat must return a result within this bound after startup. */
const SEAT_RESULT_TIMEOUT_MS = 240000
/** Whole-run watchdog: a stuck stage can never hold the UI forever. */
const RUN_TIMEOUT_MS = 30 * 60 * 1000
/** Concurrent subagent seats; the delegation runtime has a shared capacity pool (default 8). */
const SEAT_CONCURRENCY = 3
/**
 * Global per-provider concurrency, enforced in the Host so tabs/chats cannot
 * multiply it. It is a SETTING (`providerConcurrency`); this constant is its
 * default — 5 since 0.2.36 (was 4, see the CHANGELOG entry).
 *
 * Why 5: a stage runs `ceil(seats/slots)` WAVES per provider and the three stages
 * are SERIAL, so the slot count multiplies wall time whenever a roster is not
 * spread across providers. Measured: the user's 5-seat roster sat entirely on
 * `bohrium`, and with 4 slots that was 2 waves per stage ≈ 5 waves per run
 * (11m45s–27m46s observed). At 5 slots the same roster is 1 wave per stage ≈ 3
 * waves, ~40% less wall time, with NO quality change: a wave is the same set of
 * model calls, only admitted together instead of in two batches. Six seats are
 * still 2 waves — the limit is bounded on purpose, not tuned to one roster.
 * {@link providerWavePlan} reports the resulting waves per run.
 *
 * RISK, stated where the value is defined: raising this raises the INSTANTANEOUS
 * request count on one provider. If a provider starts rate-limiting (429s/timeouts
 * that the retry path cannot absorb), lower `providerConcurrency` in Settings — it
 * is a live setting, so it applies to the next run without restarting the plugin.
 * The per-provider counter stays global, so extra tabs/sessions cannot multiply it.
 */
const PROVIDER_CONCURRENCY = 5
/** Output-budget bounds: a sane floor keeps "empty body / truncated answer" from
 *  being a configurable outcome, the ceiling keeps a provider from being asked
 *  for more than it will emit. Defaults are the historical constants above. */
const OUTPUT_TOKENS_MIN = 4096
const OUTPUT_TOKENS_MAX = 131072
const PROVIDER_CONCURRENCY_MIN = 1
const PROVIDER_CONCURRENCY_MAX = 16
/**
 * The whole-run budget may only be LOWERED, never raised: RUN_TIMEOUT_MS stays
 * both the default and the ceiling, so the tool's external timeout backstop
 * (`RUN_TIMEOUT_MS + 30000`) can never fire before the run's own deadline.
 */
const RUN_BUDGET_MIN_MS = 5 * 60 * 1000
/**
 * Stage shares of the whole-run budget (sub-budgets).
 *
 * The chairman is last, so it used to consume only "whatever the earlier stages
 * left" — measured: one run died in the chairman stage with
 * `整轮预算耗尽：调用超时（89s 内未完成）` after the answer stage ate the budget.
 * Answers and reviews are hard-capped at 45% / 35%, which leaves the chairman at
 * least 20% by construction instead of by luck.
 */
const STAGE_BUDGET_SHARE = Object.freeze({ answers: 0.45, reviews: 0.35, chairman: 0.2 })
/** Below this much remaining budget the chairman call is SKIPPED (recorded, never
 *  silent) rather than attempted with a budget that cannot produce an answer. */
const CHAIRMAN_FLOOR_MS = 2 * 60 * 1000
/** `stopReason` token for the graceful "no chairman" settlement. Frozen: the
 *  browser maps it, so a reworded literal would become an unlabelled state. */
const STOP_REASON_CHAIRMAN_SKIPPED = 'chairman-budget-skipped'
/** Fallback quota per run; strictly below MAX_MODELS so the guard has real
 *  margin (a full 6-seat roster can never consume it all — circuit-breaker
 *  style, not one-per-seat). */
const MAX_FALLBACKS_PER_RUN = 3
/** Transport/provider failures worth one retry with backoff. Anchored to
 *  HTTP/status context so "500 字" / "5000 tokens" / "timeoutMs" never match. */
const TRANSIENT_FAILURE = /(\bHTTP[ _-]?429\b|\bHTTP[ _-]?5\d\d\b|\bstatus[ _:= ]*429\b|\bstatus[ _:= ]*5\d\d\b|\b429 too many\b|\b5\d\d (?:internal |bad |service |gateway |upstream )?[a-z ]*error|\bECONNRESET\b|\bECONNREFUSED\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|\bEPIPE\b|\bsocket hang up\b|\brate[ -]?limit(?:ed)?\b|\boverloaded\b|\btemporarily unavailable\b|\bnetwork error\b|\bfetch failed\b|\bread tcp .*: connection reset\b)/i
const RUN_TTL_MS = 30 * 60 * 1000
/**
 * SSE heartbeat interval. Must stay comfortably below the client's
 * `STREAM_STALL_MS` (8000) so a healthy-but-quiet run is never declared dead;
 * 3000 leaves room for two lost beats before the client gives up.
 */
const STREAM_BEAT_MS = 3000

/**
 * How much of a seat's live reasoning the snapshot carries.
 *
 * The provider streams `reasoning-delta` chunks (chain-of-thought), and the whole
 * trace can be tens of kilobytes. Snapshots are republished on every throttled
 * stream tick and every SSE frame carries the full snapshot, so shipping all of
 * it would multiply wire cost by the reasoning length. A tail window is what an
 * expanded card actually needs: it shows the model thinking *now*.
 */
const REASONING_TAIL = 4000

/** Last REASONING_TAIL chars of a live reasoning trace. */
function reasoningTail(reasoning) {
  if (typeof reasoning !== 'string' || reasoning === '') return ''
  return reasoning.length <= REASONING_TAIL ? reasoning : reasoning.slice(-REASONING_TAIL)
}
const MAX_RUNS = 16
const MODEL_CACHE_MS = 60000
/** Read-only Agent Preset used by subagent-backed seats. */
const READ_ONLY_PRESET = 'council-readonly'

/** Paths in the question whose directory tree / key files ride along. */
const MAX_ATTACH_PATHS = 3
const ATTACH_MAX_CHARS = 20000
const MAX_TREE_ENTRIES = 120
const MAX_FILE_CHARS = 8000
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '__pycache__', '.pytest_cache', '.venv', 'venv',
  '.mypy_cache', '.ruff_cache', 'runs', 'dist', 'build', '.tox',
])
const TEXT_EXTENSIONS = new Set([
  '.md', '.py', '.toml', '.json', '.yml', '.yaml', '.txt', '.cfg', '.ini',
  '.csv', '.jsonl', '.sh', '.ps1', '.html', '.css', '.js', '.ts', '.jsx',
  '.tsx', '.mjs', '.cjs', '.c', '.h', '.cpp', '.rs', '.go', '.java', '.rb',
  '.php', '.cs', '.kt', '.kts', '.swift', '.scala', '.lua', '.sql', '.vue',
  '.svelte', '.proto', '.gradle', '.env.example',
])
/** Extension-less files worth reading as text. */
const TEXT_FILENAMES = /^(Makefile|Dockerfile|LICENSE|NOTICE|Procfile|Gemfile|Rakefile|Justfile)$/
const SECRET_NAME = /(^|[\\/])(\.env[^\\/]*|id_(rsa|ed25519|ecdsa)[^\\/]*|credentials[^\\/]*|\.npmrc|\.pypirc|\.netrc|\.git-credentials|[^\\/]*\.(pem|key|pfx|p12|kdbx)|secrets?[^\\/]*|passwords?[^\\/]*|\.ssh|\.aws|\.kube)$/i
const SECRET_CONTENT = [
  ['openai-key', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ['github-pat', /\bgithub_pat_[A-Za-z0-9_]{20,}/],
  ['aws-key-id', /\bAKIA[0-9A-Z]{16}\b/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{30,}/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  /*
   * A long literal assigned to a secret-named key. The key may carry a prefix or
   * suffix (`DEEPSEEK_API_KEY`, `client_secret`, `SECRET_KEY`), may itself be
   * quoted (JSON `"api_key": "…"`), and the value may be unquoted (YAML / .ini /
   * .env style). The old form required a word boundary before the keyword and
   * no quote after it, so `DEEPSEEK_API_KEY="…"` and JSON `"api_key": "…"` —
   * the two commonest shapes — left the machine verbatim. An unquoted value
   * must contain a digit, so a long identifier on the right of `token = …` in
   * source code is not mistaken for a key. Only the value is masked: the key
   * name stays, so the reviewer still sees which setting exists.
   */
  ['assigned-secret', /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{0,40}?(?:api[_-]?key|secret|passwd|password|access[_-]?token|auth[_-]?token|token)[A-Za-z0-9_-]{0,20}["']?[ \t]*[:=][ \t]*(?:["'](?<qv>[A-Za-z0-9_\-+/.=]{24,})["']|(?=[A-Za-z0-9_\-+/.=]*\d)(?<uv>[A-Za-z0-9_\-+/.=]{24,})(?![A-Za-z0-9_\-+/.=(]))/i],
]

/**
 * Redact content-level secrets before the text leaves for a provider.
 *
 * Redaction rather than refusal: dropping the whole file would break legitimate
 * reviews that merely *document* a key format, while a refused file is also
 * invisible to the reviewer. The caller records which patterns fired so the
 * attachment header can say so out loud.
 */
function redactSecrets(text) {
  if (typeof text !== 'string' || text === '') return { text, hits: [] }
  let out = text
  const hits = []
  for (const [name, pattern] of SECRET_CONTENT) {
    const global = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
    if (!global.test(out)) continue
    hits.push(name)
    out = out.replace(global, (match, ...rest) => {
      const groups = rest[rest.length - 1]
      const value = groups !== null && typeof groups === 'object' ? (groups.qv || groups.uv) : undefined
      return typeof value === 'string' ? match.replace(value, `[已脱敏:${name}]`) : `[已脱敏:${name}]`
    })
  }
  return { text: out, hits }
}
/** A question that means the session workspace even without an explicit path. */
const WORKSPACE_INTENT = /(工作区|项目|仓库|代码库|目录|本仓库|本项目|workspace|repository|repo\b|project|codebase)/i
/** A question that asks for a review, so the source pack is worth attaching. */
const REVIEW_INTENT = /(评审|审查|审计|验收|复审|复核|审核|终审|核验|检查|判定|review|audit|acceptance|全项目|代码质量|安全审查)/i
/**
 * A question that names source code, whatever verb it uses. Intent vocabularies
 * always miss one more synonym ("终审" was not a review word), and a miss
 * silently turns the whole source pack off — which reads to the reviewer as
 * "no code provided". Naming a file, an extension, or asking about 函数/实现 is
 * unambiguous evidence that the code matters.
 */
const CODE_MENTION = /[A-Za-z0-9_\-.]+\.(?:js|mjs|cjs|jsx|ts|tsx|py|pyi|go|rs|java|kt|cs|rb|php|c|h|cpp|hpp|lua|swift|scala|sh|ps1|sql|vue|svelte|json|md)\b|源码|源代码|代码|函数|实现|行号|调用链/

/** True when the question is about source code (review words OR code mentions). */
function wantsSourcePack(question) {
  const text = String(question || '')
  return REVIEW_INTENT.test(text) || CODE_MENTION.test(text)
}

/**
 * Extensions that mean the named artefact is a document, not source.
 *
 * `md` is deliberately here even though `CODE_MENTION` lists it: mentioning a
 * Markdown file is not evidence that source code matters.
 */
const DOC_EXTENSIONS = new Set([
  '.md', '.markdown', '.rst', '.txt', '.adoc', '.tex',
  '.doc', '.docx', '.odt', '.rtf', '.pdf',
  '.ppt', '.pptx', '.key', '.xls', '.xlsx', '.csv', '.ods',
  '.epub', '.mobi',
])

/**
 * Contract/entry docs. Naming one is evidence the project itself is in play, so
 * the source pack survives (e.g. "核验 README.md 与实现是否一致").
 *
 * `KEY_FILE` cannot be reused directly: it anchors on `^` or a path separator
 * because it classifies real walked paths, so a bare `README.md` written inside
 * prose would not match. This variant also accepts a prose boundary (space,
 * quote, backtick, punctuation).
 */
const CONTRACT_DOC_MENTION = /(?:^|[^A-Za-z0-9_\\/-])(?:README[^\\/\s]*\.md|SKILL\.md|CLAUDE\.md|AGENTS\.md|CHECKPOINT\.md|pyproject\.toml|package\.json|setup\.py|requirements\.txt|ARCHITECTURE[^\\/\s]*\.md|STATUS[^\\/\s]*\.md|DEFAULTS[^\\/\s]*\.md|RELEASE_NOTES[^\\/\s]*\.md|DECISIONS[^\\/\s]*\.md)/i

/**
 * Unambiguous "this question is about source" words, used to keep the code pack
 * when a document is named alongside real source vocabulary.
 *
 * Deliberately EXCLUDES `实现`, even though `CODE_MENTION` includes it: in Chinese
 * prose `实现` far more often means "achieve / realise" ("实现研究目标", "落地实现")
 * than "implementation". Treating it as a code signal would re-open the very false
 * positive this veto exists to close — a research-plan review that happens to use
 * the word `实现` would drag the 90k source pack back in. `源码`/`代码`/`函数`/
 * `行号`/`调用链` have no such second reading.
 */
const CODE_WORDS_STRONG = /源码|源代码|代码|函数|行号|调用链/

/**
 * Is this a review whose only named artefacts are documents?
 *
 * `wantsSourcePack` is too blunt on its own: `CODE_MENTION` lists `md` among its
 * extensions, and `REVIEW_INTENT` fires on any review word. So "评审一份 .md 方案
 * 文档" was read as a code review and attached 90k chars of source (24 files) from
 * the fallback directory — a measured 17-minute run whose reviewers spent their
 * budget on mostly irrelevant code.
 *
 * A named SOURCE file keeps the pack (that is the gate's whole purpose). A named
 * document with no source file named anywhere drops it. Naming nothing at all
 * keeps the existing workspace/review behaviour, and the contract docs
 * (README/SKILL/AGENTS/CHECKPOINT…) stay code-adjacent so they keep it too.
 */
export function documentOnlyReview(question) {
  const source = String(question || '')
  if (CONTRACT_DOC_MENTION.test(source)) return false
  if (CODE_WORDS_STRONG.test(source)) return false
  let sawDocument = false
  /* Scan bare extensions rather than path tokens: a filename like
     `04_方案步骤与决策手册.md` has a non-ASCII basename, so a token regex that
     demands `[\w.\-/]+` before the dot never matches it. */
  for (const match of source.matchAll(/\.([A-Za-z0-9]{1,6})\b/g)) {
    const ext = `.${match[1].toLowerCase()}`
    if (CODE_EXTENSIONS.has(ext)) return false
    if (DOC_EXTENSIONS.has(ext)) sawDocument = true
  }
  return sawDocument
}
/** Bounded source pack so llm-mode seats can cite real files instead of guessing. */
const CODE_MAX_CHARS = 120000
const CODE_MAX_FILES = 24
const CODE_FILE_CHARS = 12000
const CODE_WALK_ENTRIES = 2000
const CODE_EXTENSIONS = new Set([
  '.py', '.pyi', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.go', '.rs', '.java', '.kt', '.kts', '.cs', '.rb', '.php', '.c', '.h', '.cpp',
  '.hpp', '.cc', '.lua', '.swift', '.scala', '.sh', '.ps1', '.sql', '.vue', '.svelte',
])
/** `@relative/path` mentions inside the question. */
/*
 * `@mention` path references. The character class must admit non-ASCII: the
 * original `[A-Za-z0-9_.\-]` could not match `@评审/04_方案.md`, so an @mention
 * of a Chinese-named path was silently ignored.
 */
const AT_MENTION = /@([\p{L}\p{N}_.\-]+(?:[\\/][\p{L}\p{N}_.\-]+)*)/gu
const KEY_FILE = /(^|[\\/])(README[^\\/]*\.md|SKILL\.md|CLAUDE\.md|AGENTS\.md|CHECKPOINT\.md|pyproject\.toml|package\.json|setup\.py|requirements\.txt|ARCHITECTURE[^\\/]*\.md|STATUS[^\\/]*\.md|DEFAULTS[^\\/]*\.md|RELEASE_NOTES[^\\/]*\.md|DECISIONS[^\\/]*\.md)$/i

/** Model ids that are not chat completions. */
const EXCLUDED_MODEL = /(embedding|rerank|\btts\b|\basr\b|whisper|audio|speech|image|video|seedream|wan-|ocr|moderation)/i
/** Child-session events surfaced as the live activity of a subagent seat. */
const SEAT_ACTIVITY = {
  'step/start': 'step',
  'tool/call': 'tool',
  'tool/result': 'result',
  'assistant/message': 'reply',
  'turn/start': 'start',
  'turn/end': 'end',
  'llm/retry': 'retry',
}

const ANSWER_SYSTEM = [
  '你是多模型理事会中的一名独立委员。',
  '请直接、完整地回答用户问题；不要复述指令，也不要替其他委员发言。',
  '先给结论，再给关键依据；不确定的地方明确标注。',
  '使用与用户问题相同的语言回答。',
].join('\n')

const REVIEW_SYSTEM = [
  '你是多模型理事会的评审。你看到的是若干模型对同一问题的匿名回答。',
  '你的任务不是重复回答，而是挑错与比较：指出事实错误、逻辑漏洞、关键遗漏，并给出排序。',
  '使用与问题相同的语言，简洁、具体，避免客套。',
].join('\n')

const CHAIRMAN_SYSTEM = [
  '你是多模型理事会的主席。',
  '请综合各模型的回答与互评，给出一个用户可以直接采信的最终结论。',
  '必须区分「共识」「分歧与盲点」「最终建议」，并说明结论依赖的前提。',
  '使用与用户问题相同的语言，结构清晰，不罗列各模型原话。',
].join('\n')

/** Read a request body as UTF-8 text. */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('error', reject)
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

/** Send one JSON response. */
function sendJson(res, code, value) {
  res.statusCode = code
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(value))
}

/**
 * Whole-run budget frozen on a run at creation.
 *
 * Read from the run, not from the module constant, so a Settings-page change
 * applies to the NEXT run while a running one keeps the budget its snapshot
 * advertises. Anything outside [RUN_BUDGET_MIN_MS, RUN_TIMEOUT_MS] (or absent,
 * e.g. a run loaded from disk) falls back to the ceiling.
 */
export function runBudgetOf(run) {
  const budget = run !== null && typeof run === 'object' ? run.budgetMs : undefined
  return Number.isSafeInteger(budget) && budget >= RUN_BUDGET_MIN_MS && budget <= RUN_TIMEOUT_MS
    ? budget
    : RUN_TIMEOUT_MS
}

/** Run deadline as one exported formula, so tests can assert the real path. */
export function runDeadlineOf(run) {
  return run.createdAt + runBudgetOf(run)
}

/** Watchdog text. Composes the historical sentence verbatim for the default
 *  budget, and states the real number once `runBudgetMs` is lowered. */
export function watchdogMessage(run) {
  return `运行超时（${Math.round(runBudgetOf(run) / 60000)} 分钟），已中止`
}

/** Human-readable message of any thrown value. */
function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

/* ------------------------------------------------------------------ *
 * Latency planning: provider waves and stage sub-budgets.             *
 * Pure and exported so the harness locks the arithmetic, not a prose  *
 * restatement of it.                                                  *
 * ------------------------------------------------------------------ */

/** Stage order and the Chinese label every user-visible message uses. */
const STAGE_ORDER = ['answers', 'reviews', 'chairman']
const STAGE_LABEL = { answers: '作答', reviews: '互评', chairman: '主席' }

/**
 * Expected waves per stage, from the per-provider slots.
 *
 * A stage starts every seat at once (`runLimited(..., seats.length)`), but
 * `withProviderSlot` admits at most `slots` per provider, so the wall time of a
 * stage is `ceil(seats/slots)` waves of its busiest provider × one model call.
 * The three stages are serial, which is why a 5-seat single-provider roster with
 * 4 slots is ~5 waves rather than ~3.
 *
 * @param roster - `{ answers: routes, reviews: routes, chairman: routes }`.
 * @param concurrency - per-provider slots for this run.
 * @returns `{ concurrency, maxWaves, stages: {name: {seats, slots, waves,
 *           byProvider}}, advice }`; `advice` is '' unless a stage needs >1 wave.
 */
export function providerWavePlan(roster, concurrency) {
  const requested = Number(concurrency)
  const slots = Number.isFinite(requested) && requested > 0
    ? Math.min(PROVIDER_CONCURRENCY_MAX, Math.max(PROVIDER_CONCURRENCY_MIN, Math.round(requested)))
    : PROVIDER_CONCURRENCY
  const source = roster !== null && typeof roster === 'object' ? roster : {}
  const stages = {}
  const offenders = []
  let maxWaves = 0
  for (const name of STAGE_ORDER) {
    const list = Array.isArray(source[name])
      ? source[name].filter((route) => route !== null && typeof route === 'object'
        && typeof route.provider === 'string' && route.provider !== '')
      : []
    const grouped = new Map()
    for (const route of list) {
      const row = grouped.get(route.provider)
      if (row === undefined) {
        grouped.set(route.provider, {
          provider: route.provider,
          providerName: typeof route.providerName === 'string' && route.providerName !== '' ? route.providerName : route.provider,
          seats: 1,
        })
      } else row.seats += 1
    }
    const byProvider = [...grouped.values()]
      .map((row) => ({ ...row, slots, waves: Math.ceil(row.seats / slots) }))
      .sort((a, b) => b.seats - a.seats || (a.provider < b.provider ? -1 : a.provider > b.provider ? 1 : 0))
    /* Biggest group first, so the first row is also the wave count of the stage. */
    const waves = byProvider.reduce((max, row) => Math.max(max, row.waves), 0)
    stages[name] = { seats: list.length, slots, waves, byProvider }
    maxWaves = Math.max(maxWaves, waves)
    if (waves > 1) {
      offenders.push({ name, provider: byProvider[0].provider, seats: byProvider[0].seats, waves })
    }
  }
  let advice = ''
  if (offenders.length > 0) {
    const worst = offenders[0]
    const stageNames = new Set(offenders.map((row) => row.name))
    const where = stageNames.size > 1 ? '每阶段' : `${STAGE_LABEL[worst.name]}阶段`
    advice = `同 provider "${worst.provider}" ${worst.seats} 席 > 槽位 ${slots}，${where}将跑 ${worst.waves} 波`
      + `（ceil(${worst.seats}/${slots})）；掺入第二 provider 可降为一波。`
  }
  return { concurrency: slots, maxWaves, stages, advice }
}

/**
 * Stage sub-budget skeleton for one run: answers ≤45%, reviews ≤35%,
 * chairman ≥20% (and `floorMs`, the smallest remaining budget worth starting a
 * chairman call with). One mutable tracker per stage; `snapshot()` renders it.
 */
export function stageBudgetPlan(totalMs) {
  const requested = Number(totalMs)
  const total = Number.isFinite(requested) && requested >= RUN_BUDGET_MIN_MS
    ? Math.min(Math.round(requested), RUN_TIMEOUT_MS)
    : RUN_TIMEOUT_MS
  const stages = {}
  for (const name of STAGE_ORDER) {
    const share = STAGE_BUDGET_SHARE[name]
    stages[name] = {
      share,
      budgetMs: Math.round(total * share),
      usedMs: 0,
      startedAt: 0,
      endedAt: 0,
      deadlineAt: 0,
      capped: false,
      cappedReason: '',
    }
  }
  stages.chairman.floorMs = Math.min(CHAIRMAN_FLOOR_MS, Math.round(total * STAGE_BUDGET_SHARE.chairman))
  stages.chairman.skipped = false
  stages.chairman.reason = ''
  return { startedAt: 0, totalMs: total, elapsedMs: 0, remainingMs: total, stages }
}

/** Render one stage's live state (usedMs counts to `now` while it is open). */
function stageView(track, now) {
  const startedAt = Number.isFinite(track.startedAt) ? track.startedAt : 0
  const endedAt = Number.isFinite(track.endedAt) ? track.endedAt : 0
  const view = {
    share: track.share,
    budgetMs: track.budgetMs,
    usedMs: startedAt === 0 ? 0 : Math.max(0, (endedAt === 0 ? now : endedAt) - startedAt),
    startedAt,
    endedAt,
    deadlineAt: Number.isFinite(track.deadlineAt) ? track.deadlineAt : 0,
    capped: track.capped === true,
    cappedReason: typeof track.cappedReason === 'string' ? track.cappedReason : '',
  }
  return view
}

/**
 * Snapshot view of a run's budget plan: per-stage sub-budget, what each stage
 * actually consumed, and how much of the whole-run budget is left. Always
 * returns the full shape (a run with no plan gets the default plan), so a client
 * never has to branch on `undefined`.
 */
export function budgetPlanSnapshot(plan, nowMs) {
  const source = plan !== null && typeof plan === 'object' ? plan : stageBudgetPlan(RUN_TIMEOUT_MS)
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  const totalMs = Number.isFinite(source.totalMs) ? source.totalMs : RUN_TIMEOUT_MS
  const startedAt = Number.isFinite(source.startedAt) ? source.startedAt : 0
  const stages = {}
  for (const name of STAGE_ORDER) {
    const track = source.stages !== null && typeof source.stages === 'object'
      && source.stages[name] !== null && typeof source.stages[name] === 'object'
      ? source.stages[name]
      : stageBudgetPlan(totalMs).stages[name]
    const view = stageView(track, now)
    if (name === 'chairman') {
      view.floorMs = Number.isFinite(track.floorMs) ? track.floorMs : CHAIRMAN_FLOOR_MS
      view.skipped = track.skipped === true
      view.reason = typeof track.reason === 'string' ? track.reason : ''
    }
    stages[name] = view
  }
  return {
    startedAt,
    totalMs,
    elapsedMs: startedAt === 0 ? 0 : Math.max(0, now - startedAt),
    remainingMs: startedAt === 0 ? totalMs : Math.max(0, startedAt + totalMs - now),
    stages,
  }
}

/**
 * Why this stage was stopped by its own SUB-budget, if it was.
 *
 * Pure and exported: "the answer stage used its 45%" and "the whole run ran out"
 * must never look alike, so the distinction is asserted directly instead of being
 * inferred from a duration. Returns '' when the stage finished inside its budget,
 * or when the RUN deadline (not the stage cap) is what bounded it — a chairman
 * runs to the run deadline by design and is therefore never "capped".
 */
export function stageCapReason(name, track, runDeadlineAt, nowMs) {
  const endedAt = Number.isFinite(nowMs) ? nowMs : Date.now()
  const startedAt = Number.isFinite(track.startedAt) ? track.startedAt : 0
  const deadlineAt = Number.isFinite(track.deadlineAt) ? track.deadlineAt : 0
  const runDeadline = Number.isFinite(runDeadlineAt) ? runDeadlineAt : Infinity
  if (startedAt === 0 || deadlineAt === 0) return ''
  if (deadlineAt >= runDeadline) return ''
  if (endedAt < deadlineAt) return ''
  const label = STAGE_LABEL[name] === undefined ? name : STAGE_LABEL[name]
  const share = Number.isFinite(track.share) ? Math.round(track.share * 100) : 0
  return `${label}阶段用满子预算 ${Math.round(track.budgetMs / 1000)}s（整轮预算的 ${share}%），`
    + '阶段内未完成的席位已停止'
}

/**
 * Resolve the opt-member label of a NEW run: write-once by construction.
 *
 * Why this exists at all. The opt stage-7 evidence is assembled downstream from
 * `{runId, opt_member}` records, and its checker validates structure and member
 * coverage but CANNOT tell "8 records from 8 independent runs" from "one run's id
 * reused 8 times under 8 different member labels" — measured: a real runId × 8
 * members passed `council_records.py check` with exit 0. The plugin is the only
 * party that can attach a member label to a run, so it must attach exactly one and
 * never let it be rewritten: the label a caller gets back (snapshot, conclusion)
 * is then the same label any downstream record must carry, and two records sharing
 * a runId can only share one member.
 *
 * The rule is idempotent and never silent:
 * - no request (`''`) keeps whatever the run already has;
 * - the same label repeated is a no-op (a retried call is not a new member);
 * - a DIFFERENT label on a labelled run is a conflict, reported instead of applied.
 *
 * @param existing - the run's current label.
 * @param requested - the label the caller passed this time.
 * @returns `{ value, conflict }`; `value` is what the run must hold, `conflict` is
 *          '' or a human-readable reason the request was refused.
 */
export function optMemberFor(existing, requested) {
  const current = typeof existing === 'string' ? existing.trim() : ''
  const next = typeof requested === 'string' ? requested.trim() : ''
  if (next === '') return { value: current, conflict: '' }
  if (current === '') return { value: next, conflict: '' }
  if (current === next) return { value: current, conflict: '' }
  return {
    value: current,
    conflict: `该运行已标注为 opt 成员 "${current}"，不能改写为 "${next}"`
      + '（一个 run 只属于一次工具调用；允许改写会让同一个 runId 冒充多个 opt 成员）',
  }
}

/**
 * The `/resume` gate for one run.
 *
 * Duplicate delivery used to be defended only by the CLIENT. The host refused a
 * second resume of the same run, but it never looked at `toolRun` — so a stale tab,
 * a revived page, or any other caller could POST `/resume` for a run whose
 * conclusion the `council_review` tool had ALREADY handed back as a `tool/result`.
 * The user then sees the same conclusion twice and cannot tell which copy is real.
 * The host now refuses that by default and offers ONE explicit, recorded escape
 * hatch (`?force=1` / `{force:true}`), so a forced duplicate is auditable instead
 * of silent.
 *
 * Pure (no ctx, no I/O), so the route and the harness assert the same rule.
 * The refusal deliberately precedes the `not-finished` / `already-resumed` checks:
 * a tool-originated run can never be the right target for a resume, so "this is a
 * tool run" is the actionable answer regardless of its state.
 *
 * @param run - the run the caller wants to deliver.
 * @param force - explicit opt-in (`?force=1` or `{ force: true }`).
 * @returns `{ ok, forced, status, code, error }`; when `ok === false` the route
 *          sends `{ error, code }` with that status verbatim.
 */
export function resumeGuard(run, force) {
  const forced = force === true
  const isToolRun = run !== null && typeof run === 'object' && run.toolRun === true
  if (isToolRun && !forced) {
    return {
      ok: false,
      forced: false,
      status: 409,
      code: 'tool-run',
      error: '这是工具发起的运行（council_review），结论已作为工具结果交回调用方，不再重复回投；'
        + '确需强制投递请加 ?force=1（会在运行记录上留下强制痕迹，可审计）',
    }
  }
  return { ok: true, forced, status: 200, code: '', error: '' }
}

/**
 * Decide the chairman stage from the budget that is actually left.
 *
 * Pure on purpose: "remaining 89s < floor 120s" is the exact situation that used
 * to hard-fail a finished council, and it must be assertable without a provider
 * round-trip or a 30-minute wait.
 */
export function chairmanStageDecision(remainingMs, floorMs) {
  const left = Number.isFinite(remainingMs) ? Math.max(0, Math.round(remainingMs)) : 0
  const floor = Number.isFinite(floorMs) && floorMs > 0 ? Math.round(floorMs) : CHAIRMAN_FLOOR_MS
  if (left >= floor) return { action: 'run', reason: '', remainingMs: left, floorMs: floor }
  return {
    action: 'skip',
    reason: `主席阶段预算不足（剩余 ${Math.round(left / 1000)}s，下限 ${Math.round(floor / 1000)}s），已跳过（无主席模式）`,
    remainingMs: left,
    floorMs: floor,
  }
}

/**
 * Entry config for the `council` row (`cordis.patch.yml`). The Settings page
 * writes these fields, so the four entry switches are declared `.volatile()`:
 * cordis commits a volatile-only write into the SAME live source instead of
 * restarting the plugin (`equalExceptVolatile` gate at cordis-plugin-loader
 * lib/index.js:513, `_commitVolatile`/`updateVolatile` at :526-558),
 * and {@link readSetting} observes the new value on the next tool call.
 * Editing a non-volatile key keeps the historical behaviour: the row's ordinary
 * update restarts the plugin so `apply` rebuilds its state.
 *
 * `toolEnabled` and `panelEnabled` are deliberately separate: the built-in
 * `council_review` tool (agent side) and the external `/council` panel (user
 * side) are two entries, so one switch never silently mutes the other.
 */
export const Config = z.object({
  /** Built-in tool entry; false makes `council_review` refuse with a reason. */
  toolEnabled: z.boolean().default(true).volatile().description('启用 council_review 工具'),
  /** External entry; false refuses POST /council/run|resume|cancel with 403. */
  panelEnabled: z.boolean().default(true).volatile().description('启用 /council 面板'),
  /** Default participants as "<provider>/<model>"; empty keeps the auto-pick. */
  defaultModels: z.array(z.string()).default([]).volatile()
    .description('council_review 默认评审模型，每项 "<provider>/<model>"；留空则自动挑选'),
  /** Default chairman as "<provider>/<model>"; empty elects the first participant. */
  defaultChairman: z.string().default('').volatile().description('默认主席 "<provider>/<model>"；留空则自动'),
  contextMaxChars: z.number().default(6000).description('会话上下文预算（字符）'),
  filesMaxChars: z.number().default(ATTACH_MAX_CHARS).description('路径附件预算（字符）'),
  codeMaxChars: z.number().default(CODE_MAX_CHARS).description('源码包预算（字符）'),
  skillDirs: z.array(z.string()).default([]).description('席位额外只读 skill 根目录'),
  attachRoots: z.array(z.string()).default([]).volatile()
    .description('附件允许的根目录；工作区与调用方目录总是允许，其他位置必须列在这里'),
  /**
   * Escape hatch for the pre-0.2.28 behaviour.
   *
   * Until then an empty `attachRoots` meant "any absolute path typed into the
   * question is readable", which shipped files outside the workspace (and, for
   * an agent-authored question, to a provider) with no explicit grant. The
   * default is now the workspace + caller directory; set this true to restore
   * the old unrestricted behaviour when reviewing across directories.
   */
  allowExternalPaths: z.boolean().default(false).volatile()
    .description('允许问题里写出的任意本机路径进入附件（默认 false，仅工作区/调用方目录）'),
  /**
   * Latency and budget surface.
   *
   * Each of these was a hard-coded constant, so the only way to trade answer
   * length / provider parallelism / run budget for wall time was to edit this
   * file. They are `.volatile()` (same live-source path as the entry switches),
   * so a Settings-page write is observed by the NEXT run without restarting the
   * plugin — and freezing the resolved values on the run keeps a running
   * snapshot honest. All five defaults are the previous constants: no upgrade
   * shortens an answer or a run behind the user's back.
   */
  answerMaxTokens: z.number().default(ANSWER_MAX_TOKENS).volatile()
    .description('作答席位输出预算（tokens/席），默认 16384；调低可提速，但过低的预算会让长答案被截断'),
  reviewMaxTokens: z.number().default(REVIEW_MAX_TOKENS).volatile()
    .description('互评席位输出预算（tokens/席），默认 16384；调低可提速，但过低的预算会让长答案被截断'),
  chairmanMaxTokens: z.number().default(CHAIRMAN_MAX_TOKENS).volatile()
    .description('主席汇总输出预算（tokens），默认 16384；调低可提速，但过低的预算会让长答案被截断'),
  providerConcurrency: z.number().default(PROVIDER_CONCURRENCY).volatile()
    .description('每个 provider 的并发槽位，默认 5（5 席名单每阶段一波；多标签/多会话不会放大）；'
      + '同一 provider 的席位数 N > 槽位 M 时每阶段跑 ceil(N/M) 波，'
      + '把这个值调到不低于 N（或掺入第二个 provider）即可降为一波；'
      + '提高并发会提高瞬时请求数，遇 provider 限流请调回 4'),
  runBudgetMs: z.number().default(RUN_TIMEOUT_MS).volatile()
    .description(`整轮预算（毫秒），默认 ${RUN_TIMEOUT_MS}（30 分钟），只可下调（下限 ${RUN_BUDGET_MIN_MS}）；`
      + '作答/互评/主席按 45%/35%/20% 分配子预算，主席剩余不足 120s 时优雅跳过而不是硬失败'),
})

/** Auto-pick heterogeneous routes from a catalog: one provider and one model name each. */
export function defaultRoutesFromCatalog(cat) {
  const routes = []
  for (const provider of cat.providers) {
    if (routes.length >= 3) break
    const model = provider.models.find((candidate) => candidate !== undefined
      && !routes.some((row) => row.provider === provider.id || row.name === candidate.name))
    if (model === undefined) continue
    routes.push({
      key: `${provider.id}|${model.id}`,
      provider: provider.id,
      providerName: provider.name,
      model: model.id,
      name: model.name,
    })
  }
  return routes
}

/**
 * Read one config field. A field declared `.volatile()` reaches the plugin as a
 * `{ get() }` source that the loader rewrites in place, so a plain read would
 * compare a function object; unwrap any nesting and fall back when the field is
 * absent or the source throws.
 */
export function readSetting(field, fallback) {
  let value = field
  for (let depth = 0; depth < 4; depth += 1) {
    if (value === undefined || value === null) return fallback
    if (typeof value === 'object' && typeof value.get === 'function') {
      try {
        value = value.get()
        continue
      } catch {
        return fallback
      }
    }
    break
  }
  return value === undefined || value === null ? fallback : value
}

/** One boolean entry switch: ships true, and only an explicit false turns it off. */
export function settingEnabled(config, field) {
  const raw = config !== null && typeof config === 'object' ? config[field] : undefined
  return readSetting(raw, true) !== false
}

/** Built-in entry (`council_review`, agent side). */
export function toolEnabled(config) {
  return settingEnabled(config, 'toolEnabled')
}

/** External entry (the change-class `/council` routes, user side). */
export function panelEnabled(config) {
  return settingEnabled(config, 'panelEnabled')
}

/** Parse one `"<provider>/<model>"` setting; malformed input yields undefined. */
export function parseRouteSpec(spec) {
  if (typeof spec !== 'string') return undefined
  const text = spec.trim()
  if (text === '') return undefined
  const slash = text.indexOf('/')
  if (slash <= 0 || slash === text.length - 1) return undefined
  const provider = text.slice(0, slash).trim()
  const model = text.slice(slash + 1).trim()
  if (provider === '' || model === '') return undefined
  return { provider, model }
}

/** Resolve one provider/model pair against a catalog. */
export function findCatalogRoute(cat, providerId, modelId) {
  for (const provider of cat.providers) {
    if (provider.id !== providerId) continue
    for (const model of provider.models) {
      if (model.id !== modelId) continue
      return {
        key: `${provider.id}|${model.id}`,
        provider: provider.id,
        providerName: provider.name,
        model: model.id,
        name: model.name,
      }
    }
  }
  return undefined
}

/**
 * Resolve `defaultModels` against the live catalog, so a setting can never point
 * at a model that no longer exists. Entries that do not parse or are absent from
 * the catalog are reported and dropped; the caller decides whether an empty
 * result falls back (setting empty) or refuses (setting present but unusable).
 */
export function resolveConfiguredRoutes(cat, specs) {
  const routes = []
  const problems = []
  const list = Array.isArray(specs) ? specs : []
  for (const spec of list) {
    const parsed = parseRouteSpec(spec)
    if (parsed === undefined) {
      problems.push(`无法解析的默认模型：${JSON.stringify(spec)}（应为 "<provider>/<model>"）`)
      continue
    }
    const route = findCatalogRoute(cat, parsed.provider, parsed.model)
    if (route === undefined) {
      problems.push(`默认模型不在当前模型目录中：${spec}`)
      continue
    }
    if (routes.some((row) => row.key === route.key)) continue
    routes.push(route)
  }
  return { routes, problems }
}

/**
 * Participant selection for `council_review`, in one place: explicit `models`
 * args win, then a non-empty `defaultModels`, then the heterogeneous auto-pick.
 * `source` names the branch that ran, so the tool and its tests agree.
 */
export function selectCouncilRoutes(cat, requested, defaultSpecs) {
  const problems = []
  const routes = []
  if (Array.isArray(requested) && requested.length > 0) {
    for (const item of requested.slice(0, MAX_MODELS)) {
      if (item === null || typeof item !== 'object') continue
      const route = findCatalogRoute(cat, String(item.provider || ''), String(item.model || ''))
      if (route === undefined) {
        problems.push(`unknown model: ${String(item.provider)}/${String(item.model)}`)
        continue
      }
      if (!routes.some((row) => row.key === route.key)) routes.push(route)
    }
    return { routes, source: 'explicit', problems }
  }
  const configured = resolveConfiguredRoutes(cat, defaultSpecs)
  if (configured.routes.length > 0) {
    return { routes: configured.routes.slice(0, MAX_MODELS), source: 'default', problems: configured.problems }
  }
  if (Array.isArray(defaultSpecs) && defaultSpecs.length > 0) {
    /* A configured-but-unusable default fails loudly instead of silently
       auto-picking: "不静默回退" is this plugin's documented stance. */
    return { routes: [], source: 'default', problems: configured.problems }
  }
  return { routes: defaultRoutesFromCatalog(cat), source: 'auto', problems: configured.problems }
}

/**
 * Chairman route plus the reason a configured chairman was dropped.
 * The configured `defaultChairman` is elected only when it resolves against the
 * catalog AND is one of the participants; anything else falls back to the first
 * participant (the historical election) and reports WHY. A run only carries
 * routes for participating seats, so an outside-the-roster chairman cannot be
 * used — but swapping it silently is what hid a misconfigured chairman from its
 * user, so the reason travels with the election.
 * @returns `{ route, problem }`; `problem` is '' when nothing was misconfigured.
 */
export function chairmanSelection(cat, selected, spec) {
  const fallback = Array.isArray(selected) ? selected[0] : undefined
  const raw = typeof spec === 'string' ? spec.trim() : ''
  /* No chairman configured: the first participant IS the documented election,
     not a misconfiguration to report. */
  if (raw === '') return { route: fallback, problem: '' }
  const parsed = parseRouteSpec(raw)
  if (parsed === undefined) {
    return { route: fallback, problem: `主席 "${raw}" 无法解析为 provider/model，已回退到第一个参与者` }
  }
  const route = findCatalogRoute(cat, parsed.provider, parsed.model)
  if (route === undefined) {
    return {
      route: fallback,
      problem: `主席 "${parsed.provider}/${parsed.model}" 不在当前模型目录中，已回退到第一个参与者`,
    }
  }
  const participant = selected.find((row) => row.key === route.key)
  if (participant === undefined) {
    return {
      route: fallback,
      problem: `主席 "${parsed.provider}/${parsed.model}" 不在本次参与者名单里，已回退到第一个参与者`,
    }
  }
  return { route: participant, problem: '' }
}

/**
 * Chairman route: `chairmanSelection().route`, kept byte-for-byte compatible
 * with the historical election. The reason a configured chairman was dropped
 * lives in `chairmanSelection` and lands on the run as `chairmanProblem`.
 */
export function pickChairmanRoute(cat, selected, spec) {
  return chairmanSelection(cat, selected, spec).route
}

/**
 * The ONE chairman decision point shared by the tool path and the HTTP panel.
 *
 * Why it exists: the panel path used to read `body.chairman` only and otherwise
 * take `selected[0]` — it never looked at the `defaultChairman` SETTING. The tool
 * path did. So the same configuration was honoured on one entry and silently
 * ignored on the other, and because the panel only assigned `chairmanProblem`
 * inside its `if (body.chairman …)` branch, the panel also reported "no problem"
 * while delivering a chairman nobody asked for. That is the user's own report
 * ("设置里填的 kimik3 啊？") — and the fix is not two copies of the rule but one.
 *
 * Precedence, in order:
 *   1. an explicit request (the user's pick at run time) — highest;
 *   2. the configured `defaultChairman`;
 *   3. the documented election (first participant) with NO problem, because
 *      "nothing configured" is not a misconfiguration.
 * An empty/absent `defaultChairman` therefore keeps the historical behaviour
 * exactly, and a configured-but-unusable one travels out on `problem` on BOTH
 * entries instead of being swapped in silence.
 *
 * @param cat - live catalog.
 * @param selected - the run's participant routes.
 * @param requestedSpec - `"<provider>/<model>"` from this request, or ''.
 * @param defaultSpec - the `defaultChairman` setting, or ''.
 * @returns `{ route, problem }` (the shape `chairmanSelection` returns).
 */
export function chairmanForRequest(cat, selected, requestedSpec, defaultSpec) {
  const requested = typeof requestedSpec === 'string' ? requestedSpec.trim() : ''
  if (requested !== '') return chairmanSelection(cat, selected, requested)
  const configured = typeof defaultSpec === 'string' ? defaultSpec.trim() : ''
  /* `chairmanSelection('')` is the documented no-pick election (first participant,
     no problem), so an unset setting needs no special case here. */
  return chairmanSelection(cat, selected, configured)
}

/** Clip one answer before it enters another prompt. */
function clip(text) {
  return clipText(text, MAX_ANSWER_CHARS)
}

/** Clip arbitrary text to a character budget. */
function clipText(text, maxChars) {
  const value = String(text || '')
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars)}\n…（已截断）`
}

/** Visible text of one message's content blocks. */
function messageText(content) {
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') parts.push(block.text.trim())
  }
  return parts.join('\n')
}

/** Answer label A, B, C, … */
function letter(index) {
  return String.fromCharCode(65 + index)
}

/** Race a promise against a timeout that rejects with a readable message. */
function withTimeout(promise, ms, message) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** Run async items with a small concurrency window. */
async function runLimited(items, limit, worker) {
  let next = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      await worker(items[index], index)
    }
  })
  await Promise.all(runners)
}

/** True when `child` stays inside `parent` (no traversal out of the workspace). */
function isPathInside(child, parent) {
  const rel = relative(parent, child)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..')
}

/** Local paths mentioned by the question: absolute tokens, `@mentions`, or workspace-relative. */
function candidatePaths(text, workspaceCwd) {
  const candidates = []
  const push = (value) => {
    if (typeof value === 'string' && value !== '' && candidates.indexOf(value) === -1) candidates.push(value)
  }
  const tokens = String(text || '').split(/[\s"'`<>|，。；：、（）()\[\]{}]+/)
  for (const rawToken of tokens) {
    const token = rawToken.replace(/[^\x20-\x7E]+$/g, '').replace(/[.,;:!?]+$/g, '')
    if (token.length < 4) continue
    const variants = [token]
    const drive = /^([A-Za-z])[\\/](.+)$/.exec(token)
    if (drive !== null) variants.push(`${drive[1]}:\\${drive[2]}`)
    /*
     * Absolute variants FIRST, and only then the relative branch. Trying the
     * relative branch inside this loop would win on the first variant of
     * `D/dev/elsewhere` (it has a separator) and break before the drive-letter
     * variant `D:\dev\elsewhere` was pushed — which is the token that makes
     * `namedButRefused` true and suppresses the workspace fallback.
     */
    let pushed = false
    for (const variant of variants) {
      if (!/^([A-Za-z]:[\\/]|\/)/.test(variant)) continue
      push(variant)
      pushed = true
      break
    }
    if (pushed) continue
    /*
     * A RELATIVE path with a directory component names a specific file the
     * reviewer must see. Measured: "评审对象是工作区里的 `评审/04_方案步骤与
     * 决策手册.md`" produced NO candidate at all — `candidatePaths` only accepted
     * absolute paths, and `AT_MENTION`'s character class excluded non-ASCII, so
     * the named document never reached the attachment. (The caller had learned
     * this: their question says "若附件未包含该文件…".)
     *
     * Two guards, both load-bearing:
     *  - strip a leading `@` (that form is the AT_MENTION branch's job, and it
     *    uses the capture group WITHOUT the `@`). Feeding `@../../etc/passwd`
     *    here as a path component made `join` absorb the `..` segments and land
     *    back inside the workspace, so the containment check read a traversal as
     *    safe — measured: candidatePaths returned 1 entry instead of 0.
     *  - refuse any `..` segment outright. Containment alone is not enough when
     *    the separator semantics can move the result back inside.
     *
     * A bare filename is deliberately NOT resolved here: `client.js` is ambiguous
     * and the directory fallback handles it, so the pack behaviour locked by the
     * harness is unchanged. A token that resolves to nothing is harmless — the
     * existence check runs later and the directory fallbacks still fire.
     */
    const relativeToken = token.replace(/^@+/, '')
    if (typeof workspaceCwd === 'string' && workspaceCwd !== ''
      && /[\\/]/.test(relativeToken) && !/^[\\/]/.test(relativeToken)
      && !/(^|[\\/])\.\.([\\/]|$)/.test(relativeToken)) {
      const resolvedRelative = join(workspaceCwd, relativeToken)
      if (isPathInside(resolvedRelative, workspaceCwd)) push(resolvedRelative)
    }
    if (candidates.length >= MAX_ATTACH_PATHS) return candidates
  }
  AT_MENTION.lastIndex = 0
  let mention
  while ((mention = AT_MENTION.exec(String(text || ''))) !== null) {
    if (candidates.length >= MAX_ATTACH_PATHS) break
    const value = mention[1]
    if (isAbsolute(value)) push(value)
    else if (typeof workspaceCwd === 'string' && workspaceCwd !== '') {
      const resolved = join(workspaceCwd, value)
      if (isPathInside(resolved, workspaceCwd)) push(resolved)
    }
  }
  return candidates
}

/** Stat one path, treating missing/invalid paths as absent. */
async function statSafe(path) {
  try {
    return await stat(path)
  } catch {
    return undefined
  }
}

/** Read one text file with the attachment budget; binary/missing/symlinked files are skipped. */
async function readTextFile(path, maxChars) {
  if (SECRET_NAME.test(path)) return ''
  try {
    const link = await lstat(path)
    if (link.isSymbolicLink()) return ''
    const info = await stat(path)
    if (!info.isFile() || info.size > 1024 * 1024) return ''
    const base = path.split(/[\\/]/).pop() || ''
    if (!TEXT_EXTENSIONS.has(extname(path).toLowerCase()) && !TEXT_FILENAMES.test(base)) return ''
    const content = await readFile(path, 'utf8')
    if (content.indexOf('\u0000') !== -1) return ''
    return content.length > maxChars ? `${content.slice(0, maxChars)}\n…（已截断）` : content
  } catch {
    return ''
  }
}

/**
 * Head + tail sample of a text file. Key documentation puts behavioural
 * contracts in later sections, so showing only the head hid exactly what a
 * review needed (the README pagehide/reattach contract sat past the cut).
 */
async function readTextFileHeadTail(path, maxChars) {
  try {
    const content = await readFile(path, 'utf8')
    if (content.indexOf('\u0000') !== -1) return ''
    if (content.length <= maxChars) return content
    const head = Math.floor(maxChars * 0.55)
    const tail = Math.max(200, maxChars - head)
    return `${content.slice(0, head)}\n…（中间省略 ${content.length - head - tail} 字）…\n${content.slice(content.length - tail)}`
  } catch {
    return ''
  }
}

/** Depth-limited directory tree, one entry per line. */
async function listTree(root, maxEntries) {
  const lines = []
  async function walk(dir, prefix, depth) {
    if (lines.length >= maxEntries || depth > 2) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (lines.length >= maxEntries) return
      if (entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.') && entry.name !== '.gitignore') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        lines.push(`${prefix}${entry.name}/`)
        await walk(full, `${prefix}  `, depth + 1)
      } else if (entry.isFile()) {
        let size = 0
        try {
          size = (await stat(full)).size
        } catch {
          size = 0
        }
        lines.push(`${prefix}${entry.name} [${size}]`)
      }
    }
  }
  await walk(root, '', 1)
  return lines
}

/** Documentation/manifest files worth reading for a code review. */
async function keyFiles(root) {
  const found = []
  async function walk(dir, depth) {
    if (depth > 2 || found.length >= 6) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (found.length >= 6) return
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && KEY_FILE.test(entry.name) && !SECRET_NAME.test(full)) {
        found.push(full)
      }
    }
  }
  await walk(root, 1)
  return found
}

/** Lowercase ASCII tokens of a question, used to match project directories and rank files. */
function questionHints(text) {
  const stop = new Set(['the', 'and', 'for', 'with', 'this', 'that', 'from', 'code', 'review', 'project', 'please', 'audit', 'into', 'your', 'docs', 'test', 'file', 'files'])
  const hints = []
  for (const token of String(text || '').split(/[^A-Za-z0-9_.\-]+/)) {
    const value = token.toLowerCase()
    if (value.length < 3 || stop.has(value)) continue
    if (hints.indexOf(value) === -1) hints.push(value)
  }
  /* SCREAMING_SNAKE identifiers in the question are strong anchors: they name
   * exact constants (SEAT_RESULT_TIMEOUT_MS) and must survive lowercasing. */
  for (const match of String(text || '').matchAll(/\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g)) {
    const value = match[0].toLowerCase()
    if (value.length >= 6 && hints.indexOf(value) === -1) hints.push(value)
  }
  return hints
}

/** Source files under a directory: question-relevant paths first, then shallow/large. */
async function collectSourceFiles(root, hints = []) {
  const found = []
  let visited = 0
  /*
   * Refuse a link as the root. The recursion already skips links it meets, but
   * the caller-supplied root was followed — measured: passing a junction that
   * pointed outside the workspace walked straight into the outside directory,
   * because `readdir` on the resolved target shows ordinary files.
   */
  const rootLink = await lstatSafe(root)
  if (rootLink === undefined || rootLink.isSymbolicLink()) return found
  async function walk(dir, depth) {
    if (depth > 4 || visited >= CODE_WALK_ENTRIES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    /* Names matching the question come first: an alphabetical walk burned the
       entry budget on unrelated sibling projects before reaching the one the
       question asked about (a review of dsh-council received ai-agent-book). */
    const nameScore = (entry) => {
      const lower = entry.name.toLowerCase()
      let score = 0
      for (const hint of hints) if (lower.includes(hint)) score += 1
      return score
    }
    entries.sort((a, b) => {
      const byHint = nameScore(b) - nameScore(a)
      if (byHint !== 0) return byHint
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    for (const entry of entries) {
      if (visited >= CODE_WALK_ENTRIES) return
      visited += 1
      if (entry.isSymbolicLink()) continue
      if (entry.name.startsWith('.') && entry.name !== '.gitignore') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        await walk(full, depth + 1)
      } else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name).toLowerCase())
        && !SECRET_NAME.test(full)) {
        let size = 0
        try {
          size = (await stat(full)).size
        } catch {
          size = 0
        }
        if (size === 0 || size > 300 * 1024) continue
        found.push({ path: full, size, depth })
      }
    }
  }
  await walk(root, 1)
  /*
   * Rank candidate files by how many of the question's hints their CONTENT
   * matches, then by depth, then by size.
   *
   * This used to score `file.path` only. A path almost never contains the
   * question's identifiers (`callModel`, `deadlineWall`), so every file scored 0
   * and the tie-break (`b.size - a.size`) handed the primary slot — and with it
   * 80% of the character budget — to the LARGEST file in the tree. Measured: for
   * an acceptance question naming four `index.js` symbols, `client.js` (3 hint
   * hits) took the primary budget while `index.js` (8 hits) was cut to
   * CODE_FILE_CHARS, which pushed the `deadlineWall` handler out of the pack.
   * The comment further down already claimed "the file with the most hint hits is
   * the review's subject"; now it is true.
   *
   * Content scoring is bounded: only the first SCORE_SCAN_FILES candidates are
   * read, so a large tree cannot turn this into a full-tree read.
   */
  const SCORE_SCAN_FILES = 40
  const pathScore = (file) => {
    const lower = file.path.toLowerCase()
    let hits = 0
    for (const hint of hints) if (lower.includes(hint)) hits += 1
    return hits
  }
  const contentHits = new Map()
  const scanned = [...found]
    .sort((a, b) => pathScore(b) - pathScore(a) || a.depth - b.depth || b.size - a.size)
    .slice(0, SCORE_SCAN_FILES)
  if (hints.length > 0) {
    await runLimited(scanned, 8, async (file) => {
      let hits = 0
      try {
        const text = await readTextFile(file.path, 200 * 1024)
        if (text !== '') {
          const lower = text.toLowerCase()
          for (const hint of hints) if (lower.includes(hint)) hits += 1
        }
      } catch {
        /* unreadable/binary: fall back to the path score */
      }
      contentHits.set(file.path, hits)
    })
  }
  const score = (file) => (contentHits.get(file.path) ?? 0) + pathScore(file)
  found.sort((a, b) => score(b) - score(a) || a.depth - b.depth || b.size - a.size)
  return found
}

/** Escape a string for literal matching inside a RegExp. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Read one file for the code pack with hint-ANCHORED sampling: find lines
 * matching the question's key terms and take windows around the densest
 * cluster, plus the head. Head+middle+tail slicing could not cover a
 * 2000-line file in 4k chars — the implementation region never showed, so
 * acceptance reviews kept failing on "constants only". Anchoring puts the
 * code the question asks about into the budget.
 */
async function readCodeSegments(path, budget, hints = []) {
  let whole
  try {
    whole = await readFile(path, 'utf8')
  } catch {
    return ''
  }
  if (whole === '') return ''
  const lines = whole.split('\n')
  if (whole.length <= budget) {
    return { text: whole, truncated: false, totalLines: lines.length }
  }
  /* Locate hint hits; cluster them and sample the densest clusters. One
     window could not cover an implementation spread across several functions
     (deadline plumbing spans 5 clusters in this very file). */
  const lowerHints = hints.filter((hint) => typeof hint === 'string' && hint.length >= 4)
  const hits = []
  if (lowerHints.length > 0) {
    for (let index = 0; index < lines.length; index += 1) {
      const lower = lines[index].toLowerCase()
      if (lowerHints.some((hint) => lower.includes(hint))) hits.push(index)
    }
  }
  const totalLines = lines.length
  let regions = []
  if (hits.length > 0) {
    /* Group hits into clusters with a 40-line gap tolerance. */
    const clusters = []
    let run = [hits[0]]
    for (let index = 1; index < hits.length; index += 1) {
      /* Cap the span too: a 40-line gap tolerance over a dense file chained
         hundreds of hits into one giant region that then got truncated. */
      if (hits[index] - hits[index - 1] <= 40 && hits[index] - run[0] <= 80) run.push(hits[index])
      else {
        clusters.push(run)
        run = [hits[index]]
      }
    }
    clusters.push(run)
    clusters.sort((a, b) => b.length - a.length)
    /* Anchor share (75%) across up to 5 clusters, weighted SQUARELY by hit
     * count: the top cluster gets the bulk (a whole function beats five
     * mid-cut fragments — equal shares truncated every region last round). */
    const anchorBudget = Math.floor(budget * 0.75)
    let chosen = clusters.slice(0, 9)
    const weights = chosen.map((cluster) => cluster.length * cluster.length)
    const weightSum = weights.reduce((sum, value) => sum + value, 0)
    for (let index = 0; index < chosen.length; index += 1) {
      const cluster = chosen[index]
      const share = index === 0
        ? Math.floor(anchorBudget * 0.4)
        : Math.max(700, Math.floor((anchorBudget * 0.6 * weights[index]) / Math.max(1, weightSum - weights[0])))
      let from = Math.max(0, cluster[0] - 5)
      for (let line = cluster[0]; line >= Math.max(0, from - 200); line -= 1) {
        const text = lines[line] || ''
        if (/^\s*(export\s+)?(async\s+)?function\b|^\s*const\s+\w+\s*=\s*(async\s*)?\(/.test(text)) {
          from = line
          break
        }
      }
      let to = Math.min(totalLines, cluster[cluster.length - 1] + 6)
      for (let line = cluster[cluster.length - 1]; line < Math.min(totalLines, to + 200); line += 1) {
        if ((lines[line] || '').startsWith('}') || (lines[line] || '').startsWith('  }, ')) {
          to = line + 1
          break
        }
      }
      /* Never emit more lines than the share can actually carry: a 500-line
         region truncated to its first ~60 lines wasted the rest and could cut
         the very code the question named (the leader lease was lost this way).
         Keep the densest slice around the hits instead. */
      const maxLines = Math.max(12, Math.floor(share / 55))
      if (to - from > maxLines) {
        const center = Math.floor((cluster[0] + cluster[cluster.length - 1]) / 2)
        from = Math.max(0, center - Math.floor(maxLines / 2))
        to = Math.min(totalLines, from + maxLines)
      }
      regions.push({ from, to, share })
    }
    /* Function names named by the question MUST have their FULL definitions in
     * the pack even when their keyword density is low (callSeatSubagent scored
     * n=3 and missed the cut — its clamps are exactly what reviewers need).
     * Definition windows are not share-truncated: a cut function body was the
     * exact failure mode of the last two acceptance rounds. Nested functions
     * close at the SAME indent as their `function` line — match that brace.
     * `function name(` declarations win over `const name =` variable forms. */
    const defLines = []
    /* Only REAL function forms count as definitions. A bare `const runId = ...`
       or `const React = require('react')` used to match, and the def window
       then replaced a 340-line keyword cluster — deleting exactly the code the
       question asked about (SSE watchRun / leader election in client.js). */
    const isFunctionDecl = (line) => /(const|let|var)\s+\w+\s*=\s*(async\s+)?(function\b|\()/.test(line)
    for (const hint of lowerHints) {
      let found = -1
      for (let index = 0; index < totalLines; index += 1) {
        if (new RegExp(`function\\s+${escapeRegExp(hint)}\\s*\\(`, 'i').test(lines[index] || '')) {
          found = index
          break
        }
      }
      if (found === -1) {
        for (let index = 0; index < totalLines; index += 1) {
          const text = lines[index] || ''
          /* Function expression or arrow assigned to the name — not any
             assignment (a plain value is not a definition). */
          const pattern = new RegExp(`(const|let|var)\\s+${escapeRegExp(hint)}\\s*=\\s*(async\\s+)?(function\\b|\\()`, 'i')
          if (pattern.test(text) && isFunctionDecl(text)) {
            found = index
            break
          }
        }
      }
      /* SCREAMING_SNAKE constants named by the question (STREAM_STALL_MS,
         SEAT_START_TIMEOUT_MS) are not function definitions, so only a small
         window around them — but they must be present. */
      if (/^[a-z0-9]+(_[a-z0-9]+)+$/.test(hint)) {
        for (let index = 0; index < totalLines; index += 1) {
          if ((lines[index] || '').toLowerCase().includes(hint)) {
            const from = Math.max(0, index - 3)
            const to = Math.min(totalLines, index + 12)
            if (!regions.some((region) => from >= region.from && to <= region.to)) {
              regions.push({ from, to, share: 1600, named: true, hint, windowIndex: 0 })
            }
            break
          }
        }
      }
      /* Any identifier the question names gets a small window around its first
         occurrences, so a review can verify the exact line it asks about even
         when the symbol sits outside every keyword cluster (draftBridge.draft,
         stopEventStream, …). */
      if (/^[A-Za-z][A-Za-z0-9_.]*$/.test(hint) && hint.length >= 5) {
        /* Longer identifier hints shadow shorter ones (schedulePollRetry
           contains schedulePoll): a line that matches a LONGER hint is that
           other symbol's occurrence and must not consume this one's windows. */
        const shadowed = lowerHints.filter((other) => other !== hint && other.length > hint.length && other.includes(hint))
        let windows = 0
        for (let index = 0; index < totalLines && windows < 3; index += 1) {
          const line = (lines[index] || '').toLowerCase()
          if (!line.includes(hint)) continue
          if (shadowed.some((other) => line.includes(other))) continue
          /*
           * A COMMENT that merely names the symbol is not where the symbol is
           * implemented. Measured: a doc comment mentioning `deadlineWall` won
           * this hint's first window, so the window opened on the comment and the
           * real `const deadlineWall = new Promise(...)` never entered the pack —
           * the acceptance gate then reported the wall as missing while the code
           * was right there. Prefer lines that look like code.
           */
          const trimmed = (lines[index] || '').trimStart()
          if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('--')) continue
          const from = Math.max(0, index - 3)
          const to = Math.min(totalLines, index + 8)
          if (regions.some((region) => from >= region.from && to <= region.to)) continue
          regions.push({ from, to, share: 1200, named: true, hint, windowIndex: windows })
          windows += 1
        }
      }
      /* Skip a variable-form hit that a function-definition line already
         covers — BUT only when that def line is genuinely the same function:
         a 400-line proximity window once swallowed callSeatSubagent's def
         (303 lines after callModel's) and left it cluster-truncated. */
      if (found !== -1 && !defLines.some((line) => Math.abs(found - line) < 40)) defLines.push(found)
    }
    for (const index of defLines) {
      const text = lines[index] || ''
      const indent = text.length - text.trimStart().length
      const pad = ' '.repeat(indent)
      let to = Math.min(totalLines, index + 400)
      for (let line = index + 1; line < Math.min(totalLines, index + 400); line += 1) {
        const candidate = lines[line] || ''
        if (candidate === `${pad}}` || candidate === `${pad}}, ` || (indent === 0 && candidate.startsWith('}'))) {
          to = line + 1
          break
        }
      }
      /* Keep the whole-function window as its OWN labeled region and leave the
         keyword cluster untouched. Merging them (union) or replacing them both
         lost coverage: replacing deleted every other hit in the cluster, and
         unioning made one huge region that pushed other clusters out of
         budget. Overlap duplicates a few hundred chars — cheap and safe. */
      const duplicate = regions.some((region) => region.from === index && region.to === to)
      if (!duplicate) regions.push({ from: index, to, share: Number.MAX_SAFE_INTEGER })
    }
  } else {
    const mid = Math.floor(totalLines / 2)
    const clusterLines = Math.max(20, Math.floor((budget * 0.7) / 60))
    regions = [{ from: Math.max(0, mid - Math.floor(clusterLines / 2)), to: Math.min(totalLines, mid + Math.ceil(clusterLines / 2)), share: Math.floor(budget * 0.7) }]
  }
  const headLines = Math.max(5, Math.floor((budget * 0.1) / 80))
  const head = lines.slice(0, headLines).join('\n')
  /* Whole-function regions FIRST, then the windows around symbols the question
     names, then broad keyword clusters: the final clamp cuts the tail, and a
     precise line the reviewer was asked about must never be the casualty. */
  const regionRank = (region) => {
    if (region.share === Number.MAX_SAFE_INTEGER) return 0
    if (region.named === true) return 1
    return 2
  }
  /*
   * Within the named windows, spend the FIRST window of every hint before any
   * hint's second window.
   *
   * The clamp at the end of the pack cuts the tail, and named windows used to be
   * ordered purely by the order hints appeared in the question. So the LAST hint
   * was the first casualty once a file grew: measured, a question naming
   * `deadlineWall` last lost that window entirely after index.js grew by ~60
   * lines, and the acceptance gate reported the wall as missing while the code
   * was right there. A hint the reviewer explicitly named must never lose to a
   * second window of another hint.
   */
  const hintOrder = new Map()
  for (const region of regions) {
    if (typeof region.hint === 'string' && !hintOrder.has(region.hint)) hintOrder.set(region.hint, hintOrder.size)
  }
  const ordered = [...regions].sort((a, b) => {
    const rank = regionRank(a) - regionRank(b)
    if (rank !== 0) return rank
    /* Only named windows reach here with hint metadata; keep insertion order
       otherwise so behaviour is unchanged for the broad clusters. */
    if (a.named === true && b.named === true) {
      const windowDelta = (a.windowIndex ?? 0) - (b.windowIndex ?? 0)
      if (windowDelta !== 0) return windowDelta
      const hintDelta = (hintOrder.get(a.hint) ?? 0) - (hintOrder.get(b.hint) ?? 0)
      if (hintDelta !== 0) return hintDelta
    }
    return 0
  })
  /*
   * Fair budget for the windows the question explicitly named.
   *
   * The final clamp is a plain character slice, so whatever sits past `budget`
   * simply vanishes. With ~20 named windows at 1200 chars the file budget could
   * not hold them all, and the LAST hint in the question lost its window
   * entirely — measured: `deadlineWall` (named last) disappeared from the pack,
   * so the acceptance gate reported the wall as missing while it was right
   * there. Presence beats depth for a named identifier: shrink every hint's
   * first window until all of them fit, then let the extras be clamped.
   */
  {
    const defChars = [...regions]
      .filter((region) => region.share === Number.MAX_SAFE_INTEGER)
      .reduce((sum, region) => sum + lines.slice(region.from, region.to).join('\n').length + 80, 0)
    const windowBudget = Math.max(1500, budget - head.length - defChars)
    const firstWindows = ordered.filter((region) => region.named === true && (region.windowIndex ?? 0) === 0)
    if (firstWindows.length > 0) {
      const fairShare = Math.max(400, Math.floor((windowBudget * 0.85) / firstWindows.length))
      for (const region of firstWindows) region.share = Math.min(region.share, fairShare)
    }
  }
  const regionTexts = []
  for (const region of ordered) {
    const text = lines.slice(region.from, region.to).join('\n')
    regionTexts.push(`--- 关键区（第 ${region.from + 1}–${region.to} 行${region.share === Number.MAX_SAFE_INTEGER ? '，完整函数体' : ''}） ---\n${text.length > region.share ? text.slice(0, region.share) + '\n…（区内截断，本区共 ' + (region.to - region.from) + ' 行）' : text}`)
  }
  /* Function-definition regions are exempt from every clamp: they were
     hand-picked by the question and a cut body was the recurring failure. */
  const defRegions = regions.filter((region) => region.share === Number.MAX_SAFE_INTEGER)
  const defAllowance = defRegions.reduce((sum, region) => {
    const body = lines.slice(region.from, region.to).join('\n')
    return sum + body.length + 80
  }, 0)
  const text = [
    `（文件共 ${totalLines} 行 / ${whole.length} 字，采样：头部 ${headLines} 行 + ${regions.length} 个关键区（其中 ${defRegions.length} 个为问题点名函数的完整函数体），其余省略）`,
    '--- 头部 ---',
    head,
    ...regionTexts,
  ].join('\n')
  return { text: text.length > budget + defAllowance ? text.slice(0, budget + defAllowance) : text, truncated: true, totalLines }
}

/** Bounded source-code pack for review questions: real files the models can cite. */
async function collectCodeContext(roots, maxChars, hints = []) {
  const files = []
  let discovered = 0
  for (const root of roots) {
    const found = await collectSourceFiles(root, hints)
    discovered += found.length
    if (files.length >= CODE_MAX_FILES) continue
    for (const file of found) {
      if (files.length >= CODE_MAX_FILES) break
      files.push(file)
    }
  }
  const parts = [
    `【工作区源码附件】发现 ${discovered} 个源码文件，选取 ${files.length} 个（单文件 ≤${CODE_FILE_CHARS} 字，总预算 ${maxChars} 字；大文件按问题关键词锚定采样，头部+关键区）。`,
    `覆盖率声明：以下为抽样初审而非全项目审查；未附文件约 ${Math.max(0, discovered - files.length)} 个，结论未覆盖处须标【推断】。`,
  ]
  let used = 0
  let included = 0
  let truncated = 0
  const redactions = []
  /* Every selected file gets a reserved slice, so an early big file cannot
     starve the rest into empty "--- path ---" stubs. The file with the most
     hint hits is the review's subject: it gets the lion's share, because its
     function definitions must fit whole. */
  const reserve = Math.max(600, Math.floor(maxChars / Math.max(1, files.length)))
  for (const file of files) {
    const primary = file === files[0]
    const baseBudget = primary ? Math.floor(maxChars * 0.8) : CODE_FILE_CHARS
    const budget = Math.min(Math.max(baseBudget, reserve), Math.max(0, maxChars - used))
    if (budget < 200) break
    const segmented = await readCodeSegments(file.path, budget, hints)
    if (segmented === '' || segmented === undefined) continue
    if (segmented.truncated === true) truncated += 1
    const guarded = redactSecrets(segmented.text)
    if (guarded.hits.length > 0) redactions.push({ path: file.path, patterns: guarded.hits })
    parts.push(`--- ${file.path} ---`, guarded.text)
    used += guarded.text.length
    included += 1
  }
  return {
    text: included === 0 ? '' : parts.join('\n'),
    chars: used,
    files: included,
    discovered,
    truncated,
    redactions,
    state: included === 0 ? 'none' : 'ok',
  }
}

/**
 * Does a path-like token read as a deliberate request rather than prose noise?
 *
 * `candidatePaths` scans free text, so `无 /cancel` and version strings become
 * candidates. Suppressing the workspace fallback for those produced zero
 * attachments (the v0.2.19 defect). A real request carries a drive letter, a
 * separator beyond the leading slash, or a file extension; a bare `/word` does
 * not.
 */
function looksLikeDeliberatePath(token) {
  if (typeof token !== 'string' || token === '') return false
  if (/^[A-Za-z]:[\\/]/.test(token)) return true          // C:\dir or C:/dir
  if (/^\\\\|^\/\//.test(token)) return true              // UNC or protocol-relative
  const rest = token.startsWith('/') || token.startsWith('\\') ? token.slice(1) : token
  if (rest.includes('/') || rest.includes('\\')) return true
  return /\.[A-Za-z0-9]{1,8}$/.test(rest)                 // has an extension
}

/**
 * Real path, or undefined when it cannot be resolved (missing, permission).
 *
 * Needed because a symlink or Windows junction *inside* an allowed root resolves
 * somewhere else entirely; comparing the written path is not enough.
 */
async function realPathOf(target) {
  try {
    return await realpath(target)
  } catch {
    return undefined
  }
}

async function lstatSafe(target) {
  try {
    return await lstat(target)
  } catch {
    return undefined
  }
}

/** Directory tree plus key-file text for every path the question mentions, or the session workspace. */
async function collectPathContext(question, maxChars, workspaceCwd, codeMaxChars, allowCode = true, attachRoots = [], callerCwd, allowExternalPaths = false) {
  const hints = questionHints(question)
  const allowedRoots = [workspaceCwd, callerCwd, ...attachRoots].filter((root) => typeof root === 'string' && root !== '')
  /*
   * Fail closed. This used to read `attachRoots.length === 0 || ...`, so with no
   * configured allowlist ANY absolute path typed into the question was read and
   * shipped to the provider — measured: a canary file outside the workspace came
   * back in the attachment. The workspace root and the caller's own directory
   * are the default grant; anywhere else must be named in `attachRoots`, unless
   * the operator opts back in with `allowExternalPaths`.
   */
  const permitted = (candidate) => allowExternalPaths === true
    || allowedRoots.some((root) => candidate === root || isPathInside(candidate, root))
  const candidates = candidatePaths(question, workspaceCwd).filter(permitted)
  /*
   * Did the question name somewhere else that the allowlist refused? Then it must
   * NOT silently attach the workspace instead — the caller asked for a specific
   * place.
   *
   * Only *deliberately shaped* paths count. Prose is full of path-like tokens
   * that are not requests: `无 /cancel` and `v0.2.18` produce candidates such as
   * `/cancel` → `C:\cancel`. Treating those as "refused, so suppress the
   * fallback" reintroduced the v0.2.19 defect through the new fail-closed door —
   * a review of `client.js` that mentioned `/cancel` received zero source.
   *
   * Shape separates the two: `D:\dev/elsewhere` (drive letter, or a separator
   * beyond the leading one, or an extension) is a request; a bare `/token` is
   * prose noise. Measured on both real questions that hit this.
   */
  let namedButRefused = false
  for (const candidate of candidatePaths(question, workspaceCwd)) {
    if (permitted(candidate)) continue
    if (looksLikeDeliberatePath(candidate)) {
      namedButRefused = true
      break
    }
  }
  /*
   * Second gate, in resolved space.
   *
   * `permitted` compares the *written* path, but a junction or symlink placed
   * inside an allowed root resolves outside it. Measured: naming `ws/link-out`
   * (a junction to an outside directory) leaked that directory's files — the
   * walkers only rejected links they met *within* a tree, never one used as the
   * tree's own root, and `statSafe` follows links while `readdir` then shows
   * ordinary files.
   */
  const realAllowedRoots = (await Promise.all([workspaceCwd, callerCwd, ...attachRoots]
    .filter((dir) => typeof dir === 'string' && dir !== '')
    .map(async (dir) => (await realPathOf(dir)) || dir)))
  async function permittedResolved(candidate) {
    if (allowExternalPaths === true) return true
    const link = await lstatSafe(candidate)
    if (link === undefined) return false
    /* Refuse a link as the root outright: the walkers already refuse links they
       meet inside a tree, and following one here is the escape this closes. */
    if (link.isSymbolicLink()) return false
    const real = await realPathOf(candidate)
    if (real === undefined) return false
    return realAllowedRoots.some((root) => real === root || isPathInside(real, root))
  }
  /* A NAMED project directory beats the caller's own directory: when the caller
     sits at the workspace root and the question says "dsh-council", attaching
     the root buried the plugin under unrelated sibling projects. */
  if (candidates.length === 0 && !namedButRefused && typeof workspaceCwd === 'string' && workspaceCwd !== '') {
    let matched
    try {
      const entries = await readdir(workspaceCwd, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue
        if (hints.indexOf(entry.name.toLowerCase()) !== -1) {
          matched = join(workspaceCwd, entry.name)
          break
        }
      }
    } catch {
      matched = undefined
    }
    if (matched !== undefined && permitted(matched)) candidates.push(matched)
  }
  /* Otherwise the caller's own directory is the primary anchor: a subagent
     spawned in the plugin directory reviews THAT directory, not the root. */
  if (candidates.length === 0 && !namedButRefused && typeof callerCwd === 'string' && callerCwd !== ''
    && (WORKSPACE_INTENT.test(String(question || '')) || wantsSourcePack(question))) {
    candidates.push(callerCwd)
  }
  if (candidates.length === 0 && !namedButRefused && typeof workspaceCwd === 'string' && workspaceCwd !== ''
    && (WORKSPACE_INTENT.test(String(question || '')) || wantsSourcePack(question))
    && permitted(workspaceCwd)) {
    candidates.push(workspaceCwd)
  }
  const sections = []
  const valid = []
  const dirs = []
  const redactions = []
  let used = 0
  /* Raw path-like tokens that do not exist (a version string such as
     `v0.2.18` looks like one) used to suppress both fallbacks above, leaving
     zero attachments even though the question clearly named code. Validate
     first, then fall back on the workspace when nothing resolved. */
  const candidatePathsResolved = []
  for (const candidate of candidates) {
    const info = await statSafe(candidate)
    if (info !== undefined) candidatePathsResolved.push(candidate)
  }
  if (candidatePathsResolved.length === 0 && candidates.length > 0 && !namedButRefused) {
    for (const fallback of [callerCwd, workspaceCwd]) {
      if (typeof fallback !== 'string' || fallback === '') continue
      if (!permitted(fallback)) continue
      if (!(WORKSPACE_INTENT.test(String(question || '')) || wantsSourcePack(question))) continue
      const info = await statSafe(fallback)
      if (info === undefined) continue
      candidates.length = 0
      candidates.push(fallback)
      break
    }
  }
  for (const candidate of candidates) {
    const info = await statSafe(candidate)
    if (info === undefined) continue
    /* Resolve before accepting: a link as the root escapes the allowlist even
       though its written path sits inside one. */
    if (!await permittedResolved(candidate)) continue
    valid.push(candidate)
    if (info.isDirectory()) {
      dirs.push(candidate)
      const tree = await listTree(candidate, MAX_TREE_ENTRIES)
      const files = await keyFiles(candidate)
      const parts = [`【工作区附件：${candidate}】`, `目录树（最多 ${MAX_TREE_ENTRIES} 项）：`, tree.join('\n')]
      for (const file of files) {
        const budget = Math.min(MAX_FILE_CHARS, maxChars - used)
        if (budget <= 0) break
        /* Key docs carry their contracts in later sections (a README's
           reliability rules sit past the head), so a head-only read hides
           exactly what a review asks about. Sample head + tail. */
        let content = await readTextFile(file, budget)
        if (content === '') continue
        if (content.includes('…（已截断）')) {
          content = await readTextFileHeadTail(file, budget)
        }
        const guarded = redactSecrets(content)
        if (guarded.hits.length > 0) redactions.push({ path: file, patterns: guarded.hits })
        parts.push(`--- ${file} ---`, guarded.text)
        used += guarded.text.length
      }
      sections.push(parts.join('\n'))
    } else if (info.isFile()) {
      const budget = Math.min(MAX_FILE_CHARS, maxChars - used)
      const content = await readTextFile(candidate, budget)
      if (content === '') continue
      const guarded = redactSecrets(content)
      if (guarded.hits.length > 0) redactions.push({ path: candidate, patterns: guarded.hits })
      sections.push(`【工作区附件：${candidate}】\n${guarded.text}`)
      used += guarded.text.length
    }
    if (used >= maxChars) break
  }
  let codeState = 'off'
  let codeChars = 0
  let codeFiles = 0
  let codeDiscovered = 0
  let codeTruncated = 0
  /*
   * Veto the CODE pack when the question only names documents. The document
   * attachment and the workspace fallback above are unaffected — a review of a
   * `.md` plan still receives the plan, just not 90k of unrelated source.
   */
  const wantsCode = allowCode && typeof codeMaxChars === 'number' && codeMaxChars > 0
    && wantsSourcePack(question) && dirs.length > 0 && !documentOnlyReview(question)
  if (wantsCode) {
    const code = await collectCodeContext(dirs, codeMaxChars, hints)
    codeState = code.state
    codeChars = code.chars
    codeFiles = code.files
    codeDiscovered = code.discovered === undefined ? 0 : code.discovered
    codeTruncated = code.truncated === undefined ? 0 : code.truncated
    if (Array.isArray(code.redactions)) redactions.push(...code.redactions)
    if (code.text !== '') sections.push(code.text)
  }
  const text = sections.join('\n\n')
  /* Say out loud what was masked: a silent redaction would let a reviewer read a
     truncated contract as complete, and the operator would never learn that a
     key was about to leave the machine. */
  const redactionNote = redactions.length === 0 ? '' : `\n\n（出站前已脱敏 ${redactions.length} 个文件中的疑似密钥：${
    redactions.map((entry) => `${entry.path}[${entry.patterns.join(',')}]`).join('; ')
  }。这些位置对本次评审不可见，请勿据此判断文件完整性。）`
  return {
    text: text === '' ? '' : `${text}${redactionNote}\n\n（以上为本地文件内容，供评审参考；不要声称可以访问文件系统。评审类结论必须引用具体文件路径，附件未覆盖的内容须标注【推断】。）`,
    state: valid.length === 0 ? 'none' : 'ok',
    paths: valid,
    chars: text.length,
    codeState,
    codeChars,
    codeFiles,
    codeDiscovered,
    codeTruncated,
    redactions,
  }
}

export function apply(ctx, config) {
  /** Character budget for the attached conversation context (profile config). */
  const contextMaxChars = config !== null && typeof config === 'object'
    && Number.isSafeInteger(config.contextMaxChars) && config.contextMaxChars >= 500
    ? Math.min(config.contextMaxChars, 50000)
    : 6000
  /** Character budget for path attachments extracted from the question. */
  const filesMaxChars = config !== null && typeof config === 'object'
    && Number.isSafeInteger(config.filesMaxChars) && config.filesMaxChars >= 2000
    ? Math.min(config.filesMaxChars, 80000)
    : ATTACH_MAX_CHARS
  /** Character budget for the source-code pack attached to review questions. */
  const codeMaxChars = config !== null && typeof config === 'object'
    && Number.isSafeInteger(config.codeMaxChars) && config.codeMaxChars >= 2000
    ? Math.min(config.codeMaxChars, 120000)
    : CODE_MAX_CHARS
  /**
   * Extra read-only skill roots for subagent seats. Configured `skillDirs` wins;
   * otherwise auto-detect the shared agent-library store (~/.dsh/skills already
   * covers the installed subset, this adds the full catalog).
   */
  const configuredSkillDirs = config !== null && typeof config === 'object' && Array.isArray(config.skillDirs)
    ? config.skillDirs.filter((dir) => typeof dir === 'string' && dir !== '')
    : []
  /**
   * Optional extra roots for path attachments. The session workspace and the
   * caller's own directory are always allowed; this list adds more. Anything
   * else is refused unless `allowExternalPaths` restores the old behaviour.
   *
   * Read through `readSetting`: the field is `.volatile()`, so `config.attachRoots`
   * is a live `{ get() }` source, not the array itself.
   */
  const rawAttachRoots = readSetting(config !== null && typeof config === 'object' ? config.attachRoots : undefined, [])
  const attachRoots = Array.isArray(rawAttachRoots)
    ? rawAttachRoots.filter((dir) => typeof dir === 'string' && dir !== '')
    : []
  /**
   * The live entry config. `toolEnabled`/`panelEnabled`/`defaultModels`/
   * `defaultChairman` are declared `.volatile()`, so their values are read per
   * tool call or HTTP request through {@link readSetting}: a Settings-page write
   * rewrites the same source and is visible immediately, without re-running
   * `apply`.
   */
  const liveConfig = config !== null && typeof config === 'object' ? config : {}
  /**
   * One bounded numeric setting, read LIVE.
   *
   * `.volatile()` fields arrive as a `{ get() }` source written in place by the
   * Settings page, so `readSetting` unwraps the current value; a value outside
   * the declared range is clamped rather than honoured, so a typo can neither
   * produce an empty answer budget nor a zero-slot provider.
   */
  function numericSetting(field, fallback, min, max) {
    const raw = Number(readSetting(liveConfig[field], fallback))
    if (!Number.isFinite(raw) || raw <= 0) return fallback
    return Math.min(max, Math.max(min, Math.round(raw)))
  }
  /** Per-seat output budgets for the NEXT run (frozen onto it at creation). */
  function outputBudget(field, fallback) {
    return numericSetting(field, fallback, OUTPUT_TOKENS_MIN, OUTPUT_TOKENS_MAX)
  }
  /** Escape hatch: read `attachRoots` as the only grant and restore pre-0.2.28 behaviour. */
  const externalPathsAllowed = () => readSetting(liveConfig.allowExternalPaths, false) === true
  const defaultAgentsHome = process.env.DSH_AGENTS_HOME || join(process.env.USERPROFILE || '', '.agents')
  const defaultSkillStore = process.env.AGLIB_STORE || 'D:\\agent-library'
  const autoSkillDirs = [join(defaultSkillStore, 'catalog')].filter((dir) => existsSync(dir))
  const skillDirs = configuredSkillDirs.length > 0 ? configuredSkillDirs : autoSkillDirs
  /** Live runs by id. */
  const runs = new Map()
  /** Child session id -> seat object, for the per-seat activity label. */
  const liveSeatByChild = new Map()
  ctx.effect(() => ctx.on('session/event', (session, event) => {
    if (session === null || typeof session !== 'object') return
    const seat = liveSeatByChild.get(session.id)
    if (seat === undefined || seat === null) return
    const activity = event !== null && typeof event === 'object' ? SEAT_ACTIVITY[event.type] : undefined
    if (activity === undefined) return
    seat.activity = activity
    seat.activityAt = Date.now()
  }), 'council: seat activity')

  /** Run registry file: survives a Host restart, bounded and best effort. */
  const persistFile = join(process.env.DSH_HOME || join(process.env.USERPROFILE || '', '.dsh'), 'council-runs.json')
  let persistTimer
  function persistRuns() {
    if (persistTimer !== undefined) return
    persistTimer = setTimeout(() => {
      persistTimer = undefined
      const rows = []
      for (const run of runs.values()) {
        rows.push({
          id: run.id,
          sessionId: typeof run.sessionId === 'string' ? run.sessionId : '',
          status: run.status,
          stage: run.stage,
          question: String(run.question || '').slice(0, 120),
          createdAt: run.createdAt,
          seatMode: run.seatMode,
          error: run.error,
        })
      }
      try {
        writeFileSync(persistFile, JSON.stringify({ version: 1, runs: rows.slice(-20) }), 'utf8')
      } catch {
        /* persistence is best effort */
      }
    }, 500)
    if (typeof persistTimer.unref === 'function') persistTimer.unref()
  }

  /** SSE subscribers by run id; each receives snapshots after every revision. */
  const streamSubscribers = new Map()

  /** Bump a run's revision and push one snapshot to every SSE subscriber. */
  function publishRun(run) {
    run.seq = (typeof run.seq === 'number' ? run.seq : 0) + 1
    const listeners = streamSubscribers.get(run.id)
    if (listeners === undefined) return
    const payload = `data: ${JSON.stringify(snapshot(run))}\n\n`
    for (const [write] of [...listeners]) {
      try {
        write(payload)
      } catch {
        listeners.delete(write)
      }
    }
  }

  /** Emit a throttled stream tick while a run streams (seat text grows). */
  let streamTickTimer
  function scheduleRunStreamTick(run) {
    if (streamTickTimer !== undefined) return
    streamTickTimer = setTimeout(() => {
      streamTickTimer = undefined
      publishRun(run)
    }, 250)
    if (typeof streamTickTimer.unref === 'function') streamTickTimer.unref()
  }

  function loadPersistedRuns() {
    let data
    try {
      data = JSON.parse(readFileSync(persistFile, 'utf8'))
    } catch {
      return
    }
    for (const row of Array.isArray(data === null ? undefined : data.runs) ? data.runs : []) {
      if (row === null || typeof row !== 'object' || typeof row.id !== 'string') continue
      if (Date.now() - Number(row.createdAt) > RUN_TTL_MS) continue
      runs.set(row.id, {
        id: row.id,
        sessionId: typeof row.sessionId === 'string' ? row.sessionId : '',
        status: row.status === 'running' ? 'error' : String(row.status || 'error'),
        stage: String(row.stage || 'done'),
        question: String(row.question || ''),
        createdAt: Number(row.createdAt) || Date.now(),
        seatMode: row.seatMode === 'subagent' ? 'subagent' : 'llm',
        error: row.status === 'running' ? 'Host 重启，运行中断' : String(row.error || ''),
        historic: true,
        contextBlock: '',
        contextState: 'off',
        filesState: 'off',
        filesPaths: [],
        filesChars: 0,
        useChairman: true,
        answers: [],
        reviews: [],
        chairman: { key: '', provider: '', model: '', name: '', text: '', done: false, error: '' },
        structure: { roles: {}, stages: [] },
      })
    }
  }
  loadPersistedRuns()

  /**
   * Write-once terminal state: late stage/seat results must not overwrite a stop.
   *
   * The guard is kept on its own line, and the reason is the field right below it:
   * the browser now branches on `stopReason` ('completed' | 'watchdog' |
   * 'cancelled' | 'stage-error' | 'chairman-budget-skipped'), so "a second call
   * cannot rewrite what the user is looking at" has to be checkable by reading this
   * function — including for `POST /run/<id>/cancel` on a run that already settled.
   */
  function finishRun(run, status, error, stopReason) {
    if (run.finished === true) return false
    run.finished = true
    run.status = status
    run.error = typeof error === 'string' ? error : ''
    /* 'completed' | 'watchdog' | 'cancelled' | 'stage-error' |
       'chairman-budget-skipped': why a run settled. */
    run.stopReason = typeof stopReason === 'string' && stopReason !== '' ? stopReason
      : status === 'done' ? 'completed' : 'stage-error'
    /* Close any stage left open, so its `usedMs` stops at the settlement instead of
       growing with the wall clock every time the snapshot is re-rendered. */
    const plan = run.budgetPlan !== null && typeof run.budgetPlan === 'object' ? run.budgetPlan : undefined
    if (plan !== undefined) {
      for (const name of STAGE_ORDER) {
        const track = plan.stages !== null && typeof plan.stages === 'object' ? plan.stages[name] : undefined
        if (track === undefined || track === null) continue
        if (Number.isFinite(track.startedAt) && track.startedAt > 0
          && !(Number.isFinite(track.endedAt) && track.endedAt > 0)) {
          track.endedAt = Date.now()
        }
      }
    }
    if (run.watchdog !== undefined) {
      clearTimeout(run.watchdog)
      run.watchdog = undefined
    }
    persistRuns()
    publishRun(run)
    /* Terminal snapshot delivered; no further events for this run. */
    const listeners = streamSubscribers.get(run.id)
    if (listeners !== undefined) {
      streamSubscribers.delete(run.id)
      for (const [write, close] of [...listeners]) {
        try {
          write(`event: end\ndata: ${JSON.stringify({ id: run.id, status: run.status, seq: run.seq })}\n\n`)
          close()
        } catch {
          /* best effort */
        }
      }
    }
    return true
  }

  /**
   * Terminal settlement for an out-of-band stop (watchdog or tool deadline):
   * writes the terminal state AND releases resources. Both paths must use
   * this — the deadline wall used to only call finishRun and then clear the
   * watchdog in `finally`, so in-flight provider calls and live subagent
   * seats were never aborted (the wall resolves a few ms before the
   * watchdog, which made the leak the normal outcome, not an edge case).
   */
  function terminateRun(run, message) {
    finishRun(run, 'error', message, 'watchdog')
    try {
      run.controller.abort()
    } catch {
      /* best effort */
    }
    for (const activation of run.liveSeats) {
      void activation.dispose().catch(() => {})
    }
  }
  /** Cached catalog; agent/account changes refresh it after MODEL_CACHE_MS. */
  let catalogCache = { at: 0, value: undefined }

  /**
   * The caller agent's EFFECTIVE working directory: the live working-directory
   * projection first (a subagent that cd'd into the plugin directory), then the
   * session header cwd, then the registry, then the Host process. Attachment
   * selection is anchored here, so a subagent reviewing its own plugin gets
   * that directory — not the conversation workspace root.
   */
  function resolveCallerCwd(agent) {
    if (agent !== undefined && agent !== null && agent.session !== undefined) {
      let workingDirectory
      try {
        workingDirectory = ctx.get('workingDirectory')
      } catch {
        workingDirectory = undefined
      }
      if (workingDirectory !== undefined && workingDirectory !== null && typeof workingDirectory.get === 'function') {
        try {
          const current = workingDirectory.get(agent.session)
          if (typeof current === 'string' && current !== '') return { cwd: current, source: 'working-directory' }
        } catch {
          /* fall through to the header */
        }
      }
    }
    return undefined
  }

  /**
   * Identify the session's workspace the same way the rest of the harness does:
   * the session header's canonical cwd first, then the workspace registry entity.
   */
  function resolveWorkspace(sessionId) {
    const info = { cwd: '', source: 'none', workspaceId: '', name: '' }
    let agent
    if (typeof sessionId === 'string' && sessionId !== '') {
      try {
        agent = ctx.agents.get(sessionId)
      } catch {
        agent = undefined
      }
    }
    const caller = resolveCallerCwd(agent)
    if (caller !== undefined) {
      info.cwd = caller.cwd
      info.source = caller.source
    }
    if (agent !== undefined && agent !== null) {
      try {
        const cwd = agent.session.header.cwd
        if (typeof cwd === 'string' && cwd !== '' && info.cwd === '') {
          info.cwd = cwd
          info.source = 'session-header'
        }
      } catch {
        /* header unavailable */
      }
    }
    let registry
    try {
      registry = ctx.get('workspaceRegistry')
    } catch {
      registry = undefined
    }
    if (registry !== undefined && registry !== null && typeof registry.list === 'function') {
      let list = []
      try {
        list = registry.list()
      } catch {
        list = []
      }
      for (const workspace of list) {
        if (workspace === null || typeof workspace !== 'object') continue
        const ids = Array.isArray(workspace.sessionIds) ? workspace.sessionIds : []
        const matched = typeof sessionId === 'string' && sessionId !== '' && ids.indexOf(sessionId) !== -1
        const samePath = info.cwd !== '' && workspace.path === info.cwd
        if (!matched && !samePath) continue
        info.workspaceId = typeof workspace.id === 'string' ? workspace.id : ''
        info.name = typeof workspace.name === 'string' && workspace.name !== ''
          ? workspace.name
          : String(workspace.path || '')
        if (info.cwd === '') {
          info.cwd = typeof workspace.path === 'string' ? workspace.path : ''
          info.source = 'workspace-registry'
        }
        break
      }
    }
    if (info.cwd === '') {
      info.cwd = process.cwd()
      info.source = 'process'
    }
    return info
  }

  /** Readiness of the read-only Agent Preset used by subagent-backed seats. */
  let readOnlyPresetReady = Promise.resolve(false)
  ctx.effect(() => {
    let disposed = false
    let unregister
    let presets
    try {
      presets = ctx.get('agentPresets')
    } catch {
      presets = undefined
    }
    if (presets === undefined || presets === null || typeof presets.register !== 'function') {
      readOnlyPresetReady = Promise.resolve(false)
      return
    }
    const definition = {
      id: READ_ONLY_PRESET,
      name: 'Council read-only member',
      description: 'Read-only council seat: file reads, searches and skills, with no mutation tools.',
      order: 90,
      plugins: [
        {
          id: 'persona',
          name: '@deepseek-ai/dsh-persona',
          config: {
            prefix: 'You are a read-only member of a model council. Inspect the workspace with read-only tools; never modify files, never run mutating commands, and answer the question directly.',
          },
        },
        { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { read: true, readImage: false, write: false, edit: false } },
        { id: 'tool-fs-search', name: '@deepseek-ai/dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
        {
          id: 'skill-filesystem',
          name: '@deepseek-ai/dsh-skill-filesystem',
          config: skillDirs.length > 0 ? { customSkillDirs: skillDirs } : {},
        },
        { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
        { id: 'time-context', name: '@deepseek-ai/dsh-time-context' },
      ],
    }
    readOnlyPresetReady = presets.register(definition)
      .then((disposePreset) => {
        if (disposed) {
          try {
            void disposePreset().catch(() => {})
          } catch {
            /* best effort */
          }
          return false
        }
        unregister = disposePreset
        return true
      })
      .catch((error) => {
        console.warn('[council] read-only agent preset unavailable:', error instanceof Error ? error.message : String(error))
        return false
      })
    return () => {
      disposed = true
      try {
        if (typeof unregister === 'function') void unregister().catch(() => {})
      } catch {
        /* best effort */
      }
    }
  }, 'council: read-only preset')

  /**
   * Enumerate every configured provider and its text models.
   *
   * `force` bypasses MODEL_CACHE_MS. The catalog is live data (ctx.llm — the same
   * registry the composer's own model picker enumerates), but a 60s cache with no
   * invalidation left the panel showing a stale list and offered no way to refresh
   * after a model was added or retired. The tool path and the ordinary panel load
   * keep the cache; only an explicit refresh opts out.
   */
  async function catalog(force) {
    const fresh = force === true
    if (!fresh && catalogCache.value !== undefined && Date.now() - catalogCache.at < MODEL_CACHE_MS) return catalogCache.value
    let providers = []
    try {
      providers = ctx.llm.listProviders()
    } catch {
      providers = []
    }
    const result = []
    for (const provider of providers) {
      let models = []
      try {
        models = await ctx.llm.listModels(provider.id)
      } catch {
        models = []
      }
      const rows = []
      for (const model of models) {
        if (model === null || typeof model !== 'object') continue
        if (typeof model.id !== 'string' || model.id === '') continue
        if (EXCLUDED_MODEL.test(model.id)) continue
        const modalities = model.inputModalities
        if (Array.isArray(modalities) && modalities.length > 0 && modalities.indexOf('text') === -1) continue
        rows.push({
          id: model.id,
          name: typeof model.name === 'string' && model.name !== '' ? model.name : model.id,
          contextWindow: typeof model.contextWindow === 'number' ? model.contextWindow : undefined,
          maxTokens: typeof model.maxTokens === 'number' ? model.maxTokens : undefined,
        })
      }
      if (rows.length > 0) {
        result.push({
          id: provider.id,
          name: typeof provider.name === 'string' && provider.name !== '' ? provider.name : provider.id,
          models: rows,
        })
      }
    }
    catalogCache = { at: Date.now(), value: { providers: result } }
    return catalogCache.value
  }

  /** Resolve one requested route against the catalog. */
  const findRoute = findCatalogRoute

  /**
   * Global per-provider slot so tabs/chats cannot multiply provider concurrency.
   *
   * The slot COUNT is per run (`run.providerConcurrency`, frozen at creation from
   * the `providerConcurrency` setting) because it is exactly what decides how many
   * waves a stage needs; the ACTIVE counters stay global so two chats cannot
   * multiply it.
   */
  const providerActive = new Map()
  async function withProviderSlot(provider, signal, run) {    const slots = run !== null && typeof run === 'object'
      && Number.isSafeInteger(run.providerConcurrency) && run.providerConcurrency >= PROVIDER_CONCURRENCY_MIN
      ? Math.min(run.providerConcurrency, PROVIDER_CONCURRENCY_MAX)
      : PROVIDER_CONCURRENCY
    while ((providerActive.get(provider) || 0) >= slots) {
      if (signal !== undefined && signal.aborted) throw new Error('已取消')
      await new Promise((resolve) => setTimeout(resolve, 40))
    }
    providerActive.set(provider, (providerActive.get(provider) || 0) + 1)
    try {
      return await run()
    } finally {
      providerActive.set(provider, Math.max(0, (providerActive.get(provider) || 1) - 1))
    }
  }

  /**
   * Freeze this run's latency plan: output budgets, provider slots, the whole-run
   * budget, the stage sub-budgets and the expected waves.
   *
   * Frozen per run on purpose. Reading the settings live per call would let a
   * mid-run Settings write make the snapshot describe numbers the run is not
   * actually using — the silent mismatch this plugin keeps having to fix.
   */
  function planRun(roster) {
    const providerConcurrency = numericSetting(
      'providerConcurrency', PROVIDER_CONCURRENCY, PROVIDER_CONCURRENCY_MIN, PROVIDER_CONCURRENCY_MAX,
    )
    const budgetMs = numericSetting('runBudgetMs', RUN_TIMEOUT_MS, RUN_BUDGET_MIN_MS, RUN_TIMEOUT_MS)
    return {
      answerMaxTokens: outputBudget('answerMaxTokens', ANSWER_MAX_TOKENS),
      reviewMaxTokens: outputBudget('reviewMaxTokens', REVIEW_MAX_TOKENS),
      chairmanMaxTokens: outputBudget('chairmanMaxTokens', CHAIRMAN_MAX_TOKENS),
      providerConcurrency,
      budgetMs,
      providerWaves: providerWavePlan(roster, providerConcurrency),
      budgetPlan: stageBudgetPlan(budgetMs),
    }
  }

  /** The plan tracker of one stage of one run (never undefined). */
  function stageTrack(run, name) {
    const plan = run.budgetPlan !== null && typeof run.budgetPlan === 'object'
      ? run.budgetPlan
      : (run.budgetPlan = stageBudgetPlan(runBudgetOf(run)))
    const track = plan.stages !== null && typeof plan.stages === 'object'
      && plan.stages[name] !== null && typeof plan.stages[name] === 'object'
      ? plan.stages[name]
      : (plan.stages[name] = stageBudgetPlan(runBudgetOf(run)).stages[name])
    return track
  }

  /**
   * Open one stage: record its start and the budget deadline it may use.
   *
   * `capStage` is false for the chairman on purpose. Its 20% is a FLOOR guaranteed
   * by the two caps above it, never a ceiling: with a fast answer+review (measured
   * runs finish both well inside their shares) the chairman must still get the whole
   * remainder of the run, exactly as before this change. Capping it at 20% would
   * convert "the chairman is protected" into "the chairman is rushed" — a new
   * timeout in place of the old starvation.
   */
  function beginStage(run, name, runDeadlineAt, capStage = true) {
    const track = stageTrack(run, name)
    track.startedAt = Date.now()
    track.deadlineAt = capStage === false
      ? runDeadlineAt
      : Math.min(runDeadlineAt, track.startedAt + track.budgetMs)
    return track
  }

  /**
   * Close one stage and record whether its SUB-budget (not the run budget) is what
   * stopped it. That distinction is the visible half of the fix: "the answer stage
   * consumed its 45%" must never look like "the whole run ran out".
   */
  function endStage(run, name) {
    const track = stageTrack(run, name)
    track.endedAt = Date.now()
    const reason = stageCapReason(name, track, runDeadlineOf(run), track.endedAt)
    if (reason !== '') {
      track.capped = true
      track.cappedReason = reason
    }
    return track
  }

  /**
   * Stream one model call; retries transient provider failures with backoff.
   * `deadlineAt` is the run's absolute budget end: every attempt's timeout is
   * clamped to the remaining time, and a retry that cannot fit is refused, so
   * retries can never eat the whole run behind the watchdog's back.
   */
  /**
   * Stream one model call; retries transient provider failures with backoff.
   * `deadlineAt` is the budget end this call may use — the RUN deadline, or a
   * STAGE sub-budget deadline when the caller passes one — every attempt's
   * timeout is clamped to the remaining time, and a retry that cannot fit is
   * refused, so retries can never eat a budget behind the watchdog's back.
   *
   * `budgetLabel` names WHICH budget ran out ('整轮' by default, else e.g.
   * '作答阶段'). Measured failure being fixed: every message said
   * `整轮预算耗尽：调用超时（89s 内未完成）` even when the run still had minutes
   * left, because a stage cap was indistinguishable from the run deadline.
   */
  async function callModel(route, system, userText, maxTokens, signal, onDelta, seat, deadlineAt, onReasoning, budgetLabel) {
    const label = typeof budgetLabel === 'string' && budgetLabel !== '' ? budgetLabel : '整轮'
    if (seat !== undefined && seat !== null && typeof seat.startedAt !== 'number') {
      seat.startedAt = Date.now()
      seat.phase = 'running'
    }
    const report = (text) => {
      if (seat !== undefined && seat !== null && typeof seat.ttftAt !== 'number') seat.ttftAt = Date.now()
      if (typeof onDelta === 'function') onDelta(text)
    }
    /* Chain-of-thought is a separate chunk stream; it arrives BEFORE any
       `text-delta`, so without this the card sits on a status dot through the
       entire thinking phase — which on this link can be 200+ seconds. */
    const reportReasoning = (reasoning) => {
      if (seat !== undefined && seat !== null && typeof seat.ttftAt !== 'number') seat.ttftAt = Date.now()
      if (typeof onReasoning === 'function') onReasoning(reasoning)
    }
    /** Remaining ms until the run deadline, or Infinity without one. */
    const remaining = () => (typeof deadlineAt === 'number' ? Math.max(0, deadlineAt - Date.now()) : Infinity)
    let budget = maxTokens
    let lastError
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (signal.aborted) throw new Error('已取消')
      const left = remaining()
      if (left <= 0) throw new Error(lastError instanceof Error ? `${label}预算耗尽：${lastError.message}` : `${label}预算耗尽`)
      const attemptTimeout = Math.min(CALL_TIMEOUT_MS, left)
      const timeout = AbortSignal.timeout(attemptTimeout)
      const combined = typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
      let text = ''
          let reasoning = ''
          let finish
          let thrown
          try {
            await withProviderSlot(route.provider, signal, async () => {
              const stream = ctx.llm.stream({
                provider: route.provider,
                model: route.model,
                system,
                messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
                maxTokens: budget,
                signal: combined,
              })
              for await (const chunk of stream) {
                if (chunk === null || typeof chunk !== 'object') continue
                if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
                  text += chunk.text
                  report(text)
                } else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
                  reasoning += chunk.text
                  reportReasoning(reasoning)
                } else if (chunk.type === 'block-end' && text === '' && chunk.block !== null && typeof chunk.block === 'object') {
              if (chunk.block.type === 'text' && typeof chunk.block.text === 'string') {
                text = chunk.block.text
                report(text)
              }
            } else if (chunk.type === 'finish') {
              finish = chunk.reason
            }
          }
        })
      } catch (error) {
        thrown = error
      }
      if (thrown !== undefined) {
        lastError = thrown instanceof Error ? thrown : new Error(String(thrown))
        if (signal.aborted) throw new Error('已取消')
        if (attempt < 2 && TRANSIENT_FAILURE.test(lastError.message)) {
          const backoff = Math.min(800 * (attempt + 1), remaining())
          if (backoff <= 0) throw new Error(`${label}预算耗尽：${lastError.message}`)
          await new Promise((resolve) => setTimeout(resolve, backoff))
          continue
        }
        throw lastError
      }
      /* Adapter and transport failures settle as a terminal finish chunk rather
         than a throw; surfacing them keeps one failed seat from looking empty. */
      if (finish !== null && typeof finish === 'object') {
        if (finish.kind === 'aborted') {
          /*
           * Two different aborts share this chunk, and treating them alike cost
           * a whole run: measured, all five seats came back "调用被中止或超时"
           * with ttft=0 and the run ended `error: 所有模型作答失败`. Our own
           * CALL_TIMEOUT_MS expiry landed here, and the `throw` below made it
           * TERMINAL — one slow provider per seat was enough to lose the run,
           * even though `TRANSIENT_FAILURE` retries everything else.
           *
           * `signal.aborted` distinguishes the two: the run's own cancel signal
           * aborts only on an explicit cancel (or the run deadline), so a plain
           * timeout must stay retryable.
           */
          if (signal.aborted) throw new Error('已取消')
          lastError = new Error(`调用超时（${Math.round(attemptTimeout / 1000)}s 内未完成）`)
          if (attempt < 2) {
            const backoff = Math.min(800 * (attempt + 1), remaining())
            if (backoff <= 0) throw new Error(`${label}预算耗尽：${lastError.message}`)
            await new Promise((resolve) => setTimeout(resolve, backoff))
            continue
          }
          throw lastError
        }
        if (finish.kind === 'error') {
          const failure = finish.failure
          const detail = failure !== null && typeof failure === 'object'
            ? `${String(failure.message)} (${String(failure.code)})`
            : '未知错误'
          lastError = new Error(detail)
          if (attempt < 2 && TRANSIENT_FAILURE.test(detail)) {
            const backoff = Math.min(800 * (attempt + 1), remaining())
            if (backoff <= 0) throw new Error(`${label}预算耗尽：${detail}`)
            await new Promise((resolve) => setTimeout(resolve, backoff))
            continue
          }
          throw lastError
        }
      }
      const trimmed = text.trim()
      if (trimmed !== '') return trimmed
      /* Reasoning-only completion burned the whole budget: retry once larger. */
      if (finish !== null && typeof finish === 'object' && finish.kind === 'max-tokens' && attempt === 0) {
        budget = Math.min(Math.max(budget * 2, RETRY_MAX_TOKENS), RETRY_MAX_TOKENS)
        continue
      }
      lastError = new Error(finish !== null && typeof finish === 'object' && finish.kind === 'max-tokens'
        ? '输出预算耗尽且无正文（max-tokens，已重试）'
        : '模型返回了空内容')
      break
    }
    throw lastError ?? new Error('模型调用失败')
  }

  /** Compact per-seat diagnostics for the browser. */
  function summarizeSeat(seat) {
    if (seat === undefined || seat === null) {
      return { phase: 'idle', childId: '', elapsedMs: 0, fallback: false, fallbackFrom: '', activity: '', activityMs: 0, ttftMs: 0 }
    }
    const startedAt = typeof seat.startedAt === 'number' ? seat.startedAt : 0
    const finishedAt = typeof seat.finishedAt === 'number' ? seat.finishedAt : Date.now()
    return {
      phase: typeof seat.phase === 'string' ? seat.phase : 'idle',
      childId: typeof seat.childId === 'string' ? seat.childId : '',
      elapsedMs: startedAt === 0 ? 0 : Math.max(0, finishedAt - startedAt),
      fallback: seat.fallback === true,
      fallbackFrom: typeof seat.fallbackFrom === 'string' ? seat.fallbackFrom : '',
      activity: typeof seat.activity === 'string' ? seat.activity : '',
      activityMs: typeof seat.activityAt === 'number' ? Math.max(0, Date.now() - seat.activityAt) : 0,
      /* Time to first token: the metric that explains a slow seat. */
      ttftMs: typeof seat.ttftAt === 'number' && startedAt !== 0 ? Math.max(0, seat.ttftAt - startedAt) : 0,
    }
  }

  /** Run snapshot returned to the browser. */
  function snapshot(run) {
    return {
      id: run.id,
      sessionId: typeof run.sessionId === 'string' ? run.sessionId : '',
      /* Monotonic per-run revision: lets an SSE stream resume exactly where it left off. */
      seq: typeof run.seq === 'number' ? run.seq : 0,
      status: run.status,
      stage: run.stage,
      question: run.question,
      error: run.error,
      createdAt: run.createdAt,
      contextChars: run.contextBlock === '' ? 0 : run.contextBlock.length,
      contextState: run.contextState === undefined ? 'off' : run.contextState,
      filesState: run.filesState === undefined ? 'off' : run.filesState,
      filesPaths: run.filesPaths === undefined ? [] : run.filesPaths,
      filesChars: run.filesChars === undefined ? 0 : run.filesChars,
      /* Outbound redaction record: which files had suspected secrets masked. */
      filesRedactions: run.filesRedactions === undefined ? [] : run.filesRedactions,
      /* Did a human confirm the outbound file list before it was sent? */
      manifestConfirmed: run.manifestConfirmed === true,
      codeState: run.codeState === undefined ? 'off' : run.codeState,
      codeFiles: run.codeFiles === undefined ? 0 : run.codeFiles,
      codeChars: run.codeChars === undefined ? 0 : run.codeChars,
      /* Coverage: what the source pack did and did not reach. */
      codeDiscovered: run.codeDiscovered === undefined ? 0 : run.codeDiscovered,
      codeTruncated: run.codeTruncated === undefined ? 0 : run.codeTruncated,
      workspace: run.workspace === undefined ? { cwd: '', source: 'none', workspaceId: '', name: '' } : run.workspace,
      structure: run.structure === undefined ? { roles: {}, stages: [] } : run.structure,
      seatMode: run.seatMode === undefined ? 'llm' : run.seatMode,
      stopReason: run.stopReason === undefined ? '' : run.stopReason,
      /* Deadline audit: when the run budget ends and how much is left. */
      deadlineAt: runDeadlineOf(run),
      remainingMs: Math.max(0, runDeadlineOf(run) - Date.now()),
      subagentSeats: run.subagentSeats === undefined ? 0 : run.subagentSeats,
      fallbacks: run.fallbacks === undefined ? 0 : run.fallbacks,
      fallbackLimit: MAX_FALLBACKS_PER_RUN,
      resumed: run.resumed === undefined ? '' : run.resumed,
      useChairman: run.useChairman !== false,
      /* Was this run started by the `council_review` tool (vs the /council panel)?
         And how did the roster and the chairman resolve? The client needs these
         to tell a tool-originated run from a human one and to surface a silent
         roster/chairman fallback instead of re-delivering a finished conclusion. */
      toolRun: run.toolRun === true,
      modelSource: typeof run.modelSource === 'string' ? run.modelSource : '',
      defaultModelProblems: Array.isArray(run.defaultModelProblems) ? run.defaultModelProblems : [],
      chairmanProblem: typeof run.chairmanProblem === 'string' ? run.chairmanProblem : '',
      /* opt stage-7 member label (write-once, see optMemberFor). Always a string so
         the caller can match it against what it passed in: a silent swap here would
         be exactly the integrity hole this field exists to close. */
      optMember: typeof run.optMember === 'string' ? run.optMember : '',
      /* Why this run took as long as it did, and where its time went.
         `providerWaves` says how many model-call waves each stage needs (a stage
         is ceil(seats/slots) waves PER PROVIDER, and the stages are serial);
         `budgetPlan` says what each stage was allowed and what it consumed.
         Both are always present: a run with no frozen plan (loaded from disk, or
         created before these fields existed) is described by the default plan for
         its own roster instead of shipping `undefined` to the panel. */
      providerWaves: (run.providerWaves !== null && typeof run.providerWaves === 'object'
        ? run.providerWaves
        : providerWavePlan({
          answers: run.answers,
          reviews: run.reviews,
          chairman: typeof run.chairman.key === 'string' && run.chairman.key !== '' ? [run.chairman] : [],
        }, PROVIDER_CONCURRENCY)),
      budgetPlan: budgetPlanSnapshot(
        run.budgetPlan !== null && typeof run.budgetPlan === 'object'
          ? run.budgetPlan
          : { ...stageBudgetPlan(runBudgetOf(run)), startedAt: run.createdAt },
        Date.now(),
      ),
      answers: run.answers.map((answer) => ({
        key: answer.key,
        provider: answer.provider,
        model: answer.model,
        name: answer.name,
        text: answer.text,
        /* Live reasoning tail, so an expanded card can show the model thinking
           instead of only a status dot. Bounded on purpose: see REASONING_TAIL. */
        reasoning: reasoningTail(answer.reasoning),
        reasoningChars: typeof answer.reasoningChars === 'number' ? answer.reasoningChars : 0,
        done: answer.done,
        error: answer.error,
        seat: summarizeSeat(answer.seat),
      })),
      reviews: run.reviews.map((review) => ({
        key: review.key,
        reviewer: review.reviewer,
        text: review.text,
        reasoning: reasoningTail(review.reasoning),
        reasoningChars: typeof review.reasoningChars === 'number' ? review.reasoningChars : 0,
        done: review.done,
        error: review.error,
        seat: summarizeSeat(review.seat),
      })),
      chairman: {
        key: run.chairman.key,
        provider: run.chairman.provider,
        model: run.chairman.model,
        name: run.chairman.name,
        text: run.chairman.text,
        reasoning: reasoningTail(run.chairman.reasoning),
        reasoningChars: typeof run.chairman.reasoningChars === 'number' ? run.chairman.reasoningChars : 0,
        done: run.chairman.done,
        error: run.chairman.error,
        seat: summarizeSeat(run.chairman.seat),
      },
    }
  }

  /** Drop expired runs and keep the map bounded. */
  function prune() {
    const now = Date.now()
    for (const [id, run] of runs) {
      if (now - run.createdAt <= RUN_TTL_MS) continue
      try {
        run.controller.abort()
      } catch {
        /* best effort */
      }
      if (run.watchdog !== undefined) clearTimeout(run.watchdog)
      runs.delete(id)
    }
    while (runs.size > MAX_RUNS) {
      const oldest = runs.keys().next().value
      const run = runs.get(oldest)
      if (run !== undefined) {
        try {
          run.controller.abort()
        } catch {
          /* best effort */
        }
        if (run.watchdog !== undefined) clearTimeout(run.watchdog)
      }
      runs.delete(oldest)
    }
  }

  /**
   * Recent conversation context of one Session, newest messages last.
   * `snapshotEvents()` is a DSH internal surface, so every failure degrades to
   * the question-only prompt and reports that state to the browser.
   * @returns the formatted block and a state of 'ok' | 'empty' | 'unavailable'.
   */
  function conversationContext(sessionId, maxChars) {
    if (typeof sessionId !== 'string' || sessionId === '') return { text: '', state: 'unavailable' }
    let agent
    try {
      agent = ctx.agents.get(sessionId)
    } catch {
      agent = undefined
    }
    if (agent === undefined || agent === null) return { text: '', state: 'unavailable' }
    let events = []
    try {
      events = agent.session.snapshotEvents()
    } catch {
      return { text: '', state: 'unavailable' }
    }
    if (!Array.isArray(events)) return { text: '', state: 'unavailable' }
    const lines = []
    for (const event of events) {
      if (event === null || typeof event !== 'object') continue
      let message
      if (event.type === 'user/message') message = event.data
      else if (event.type === 'assistant/message') {
        message = event.data !== null && typeof event.data === 'object' ? event.data.message : undefined
      } else continue
      if (message === null || typeof message !== 'object') continue
      const role = message.role === 'user' ? 'User' : message.role === 'assistant' ? 'Assistant' : undefined
      if (role === undefined) continue
      const text = messageText(message.content)
      if (text === '') continue
      lines.push(`${role}: ${text}`)
    }
    if (lines.length === 0) return { text: '', state: 'empty' }
    const kept = []
    let used = 0
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const line = lines[index]
      if (used + line.length > maxChars && kept.length > 0) break
      kept.push(line)
      used += line.length + 1
    }
    kept.reverse()
    return {
      text: `【当前对话上下文（节选，最近 ${kept.length} 条消息）】\n${kept.join('\n\n')}`,
      state: 'ok',
    }
  }

  /** One chat message carrying the council's conclusion back to the main Agent. */
  function feedbackText(run) {
    const parts = ['【多模型理事会结论】', `问题：${run.question}`, '']
    if (run.chairman.text !== '') {
      parts.push(run.chairman.text)
    } else {
      parts.push('（无主模式：以下为各模型答案与匿名互评，未做主席汇总）', '')
      for (const answer of run.answers) parts.push(`### ${answer.name}`, answer.text !== '' ? answer.text : answer.error, '')
      for (const review of run.reviews) {
        if (review.text !== '') parts.push(`### 评审 · ${review.reviewer}`, review.text, '')
      }
    }
    parts.push(`（参与模型：${run.answers.map((answer) => answer.name).join('、')}；完整过程在右侧栏「理事会」）`)
    return parts.join('\n')
  }

  /**
   * Deliver one finished run back to its session.
   * Both modes land in the agent's inbox, on different slots (`InboxTarget =
   * 'next-turn' | 'next-step'`):
   * `silent` uses `agent.inject()` → the `next-step` slot: claimed at the next
   * pre-step, no wake, and nothing counted in the UI's queued badge.
   * `wake` is a subagent-style parent delivery (`followup`) → the `next-turn`
   * slot: queued and it wakes the agent.
   * @param run - completed run owning the target session.
   * @param mode - 'silent' or 'wake'.
   * @param forced - the caller went through the explicit `?force=1` escape hatch.
   *   Recorded on the run as `"<mode>(forced)"` so the snapshot distinguishes a
   *   sanctioned duplicate from a normal delivery instead of hiding it.
   */
  function resumeRun(run, mode, forced) {
    if (typeof run.sessionId !== 'string' || run.sessionId === '') throw new Error('该运行没有关联会话，无法回投')
    const agent = ctx.agents.get(run.sessionId)
    if (agent === undefined || agent === null) throw new Error('主会话当前没有活跃 Agent')
    const message = {
      id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      role: 'user',
      content: [{ type: 'text', text: feedbackText(run) }],
      source: { kind: 'council' },
    }
    if (mode === 'wake') agent.followup(message)
    else agent.inject(message)
    run.resumed = forced === true ? `${mode}(forced)` : mode
  }

  /** One read-only subagent seat, built on the same delegation runtime as the subagent tool. */
  async function callSeatSubagent(parent, route, system, userText, maxTokens, signal, cwd, seat, liveSeats, deadlineAt, budgetLabel) {
    const label = typeof budgetLabel === 'string' && budgetLabel !== '' ? budgetLabel : '整轮'
    /** Seat budgets clamp to the run/stage deadline so a seat cannot outlive it. */
    const remaining = () => (typeof deadlineAt === 'number' ? Math.max(0, deadlineAt - Date.now()) : Infinity)
    if (remaining() <= 0) throw new Error(`${label}预算耗尽，不再启动席位`)
    /* All three seat windows call remaining() at the point of use, so no
       window can be based on a stale snapshot (the first one used to reuse
       a `left` value captured before the guard). */
    const timeout = AbortSignal.timeout(Math.min(CALL_TIMEOUT_MS, remaining()))
    const combined = typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout
    if (seat !== undefined && seat !== null) {
      seat.phase = 'starting'
      seat.startedAt = Date.now()
      seat.activity = 'start'
      seat.activityAt = Date.now()
    }
    let activation
    try {
      activation = await withTimeout(ctx.subagents.startActivation({
        provider: 'spawn',
        label: `council-${route.name}`.slice(0, 60),
        delivery: 'caller',
        signal: combined,
        request: {
          parent,
          prompt: [{ type: 'text', text: `${system}\n\n---\n\n${userText}` }],
          agentOptions: { provider: route.provider, model: route.model, maxTokens },
          agentPreset: READ_ONLY_PRESET,
          ...(typeof cwd === 'string' && cwd !== '' ? { cwd } : {}),
        },
      }), Math.min(SEAT_START_TIMEOUT_MS, remaining()), '子代理启动超时（等待 delegation 容量或会话创建）')
      if (seat !== undefined && seat !== null) {
        seat.phase = 'running'
        seat.childId = typeof activation.childId === 'string' ? activation.childId : ''
        if (seat.childId !== '') liveSeatByChild.set(seat.childId, seat)
      }
      if (liveSeats !== undefined && liveSeats !== null) liveSeats.add(activation)
      /* The race below may abandon this promise; keep a late settlement handled. */
      void activation.result.catch(() => {})
      const result = await withTimeout(
        activation.result,
        Math.min(SEAT_RESULT_TIMEOUT_MS, remaining()),
        '子代理执行超时（未在预算内 settle）',
      )
      const blocks = result !== null && typeof result === 'object' && Array.isArray(result.output) ? result.output : []
      const parts = []
      for (const block of blocks) {
        if (block !== null && typeof block === 'object'
          && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
          parts.push(block.text.trim())
        }
      }
      const text = parts.join('\n\n')
      if (text === '') throw new Error('子代理返回了空内容')
      if (seat !== undefined && seat !== null) {
        seat.phase = 'done'
        seat.finishedAt = Date.now()
        if (typeof seat.ttftAt !== 'number' && typeof seat.activityAt === 'number') seat.ttftAt = seat.activityAt
      }
      return text
    } finally {
      if (seat !== undefined && seat !== null && seat.phase !== 'done') seat.phase = 'closed'
      if (seat !== undefined && seat !== null && seat.childId !== '') liveSeatByChild.delete(seat.childId)
      if (activation !== undefined) {
        if (liveSeats !== undefined && liveSeats !== null) liveSeats.delete(activation)
        try {
          await activation.dispose()
        } catch {
          /* best effort */
        }
      }
    }
  }

  /** Execute the three stages for one run. */
  async function execute(run, routes) {
    const signal = run.controller.signal
    /* Absolute budget: every attempt and backoff is clamped to this instant,
       so retries settle before (not after) the run-level watchdog. */
    const deadlineAt = runDeadlineOf(run)
    /* Output budgets and slots were frozen onto the run at creation (planRun),
       so a Settings write mid-run cannot desync the plan from the behaviour. */
    const answerMaxTokens = Number.isSafeInteger(run.answerMaxTokens) ? run.answerMaxTokens : ANSWER_MAX_TOKENS
    const reviewMaxTokens = Number.isSafeInteger(run.reviewMaxTokens) ? run.reviewMaxTokens : REVIEW_MAX_TOKENS
    const chairmanMaxTokens = Number.isSafeInteger(run.chairmanMaxTokens) ? run.chairmanMaxTokens : CHAIRMAN_MAX_TOKENS
    const baseQuestion = run.contextBlock === '' ? run.question : `${run.contextBlock}\n\n---\n\n问题：${run.question}`
    const workspaceLine = run.workspace !== undefined && typeof run.workspace.cwd === 'string' && run.workspace.cwd !== ''
      ? run.workspace.cwd
      : ''
    const attachmentNote = run.seatMode === 'subagent' && run.subagentSeats > 0 && workspaceLine !== ''
      ? `【工作区】你有只读工具（read/glob/grep/skill）。工作区根目录：${workspaceLine}。请自己检索并打开相关文件后再下结论，不要依据附件摘要猜测；结论必须引用具体文件路径，没查到的内容标注【未核实】。`
      : run.codeState === 'ok'
        ? '【附件说明】附件包含工作区实际文件与源码片段（路径已标注）。评审结论必须引用具体文件路径；附件未覆盖的内容必须标注【推断】，不得编造文件内容。'
        : run.filesState === 'ok'
          ? '【附件说明】附件包含工作区目录树与关键文档（路径已标注）。引用具体文件路径；未覆盖内容标注【推断】。'
          : ''
    const questionBlock = attachmentNote === '' ? baseQuestion : `${baseQuestion}\n\n${attachmentNote}`
    /* Reviews and the chairman get the question plus answers; re-sending the full
       source pack would triple latency and token cost without adding evidence. */
    const reviewQuestionBlock = attachmentNote === '' ? run.question : `${run.question}\n\n${attachmentNote}`
    const useSubagentSeats = run.seatMode === 'subagent' && run.parent !== undefined && run.parent !== null
    /* Hybrid roster: only the first `subagentSeats` answerers are subagents;
       the rest take the fast streaming path so a large panel stays responsive. */
    const subagentSeatLimit = Number.isSafeInteger(run.subagentSeats) && run.subagentSeats >= 0
      ? Math.min(run.subagentSeats, run.answers.length)
      : (useSubagentSeats ? run.answers.length : 0)
    let subagentSeatCount = 0
    /**
     * Stage-1 seat: read-only subagent when enabled, fallinging back to a raw model
     * call when the seat times out or fails. Reviews and the chairman always use
     * the fast raw path so a six-model run cannot spend a whole subagent turn
     * per reviewer.
     */
    const invokeAnswer = async (route, system, prompt, maxTokens, onDelta, seat, onReasoning, stageDeadline, label) => {
      if (!useSubagentSeats || subagentSeatCount >= subagentSeatLimit) {
        if (useSubagentSeats && subagentSeatCount >= subagentSeatLimit && seat !== undefined && seat !== null) {
          seat.phase = 'fast'
        }
        return callModel(route, system, prompt, maxTokens, signal, onDelta, seat, stageDeadline, onReasoning, label)
      }
      subagentSeatCount += 1
      try {
        return await callSeatSubagent(run.parent, route, system, prompt, maxTokens, signal, run.cwd, seat, run.liveSeats, stageDeadline, label)
      } catch (error) {
        if (signal.aborted) throw new Error('已取消')
        if (run.fallbacks >= MAX_FALLBACKS_PER_RUN) {
          throw new Error(`${errorText(error)}（降级熔断：本 run 已降级 ${run.fallbacks} 席，上限 ${MAX_FALLBACKS_PER_RUN}——疑似 provider 故障而非单席偶发）`)
        }
        run.fallbacks += 1
        if (seat !== undefined && seat !== null) {
          seat.phase = 'fallback'
          seat.fallback = true
          seat.fallbackFrom = 'subagent'
        }
        return callModel(route, system, prompt, maxTokens, signal, onDelta, seat, stageDeadline, onReasoning, label)
      }
    }
    const concurrency = useSubagentSeats ? SEAT_CONCURRENCY : run.answers.length
    try {
      /* Stage 1: independent answers, hard-capped at the answers sub-budget so the
         chairman stage cannot be starved by a slow roster (see STAGE_BUDGET_SHARE). */
      run.stage = 'answers'
      const answersTrack = beginStage(run, 'answers', deadlineAt)
      publishRun(run)
      await runLimited(run.answers, concurrency, async (answer) => {
        try {
          answer.text = await invokeAnswer(
            routes[answer.key], ANSWER_SYSTEM, questionBlock, answerMaxTokens, (text) => {
              answer.text = text
              scheduleRunStreamTick(run)
            }, answer.seat, (reasoning) => {
              answer.reasoning = reasoning
              answer.reasoningChars = reasoning.length
              scheduleRunStreamTick(run)
            }, answersTrack.deadlineAt, `${STAGE_LABEL.answers}阶段`,
          )
        } catch (error) {
          answer.error = errorText(error)
        }
        answer.done = true
        publishRun(run)
      })
      endStage(run, 'answers')
      if (signal.aborted) throw new Error('已取消')
      const usable = run.answers.filter((answer) => answer.error === '' && answer.text !== '')
      if (usable.length === 0) {
        finishRun(run, 'error', '所有模型作答失败')
        return
      }

      /* Stage 2: anonymous peer review and ranking, capped at the reviews
         sub-budget. A capped review stage is advisory loss, not a lost run: the
         seats that failed are recorded per seat and the run continues. */
      run.stage = 'reviews'
      const reviewsTrack = beginStage(run, 'reviews', deadlineAt)
      publishRun(run)
      const labeled = run.answers
        .map((answer, index) => {
          if (answer.error !== '' || answer.text === '') return `【回答 ${letter(index)}】\n（该模型作答失败）`
          return `【回答 ${letter(index)}】\n${clip(answer.text)}`
        })
        .join('\n\n')
      const reviewPrompt = [
        reviewQuestionBlock,
        `各模型对同一问题的匿名回答：\n\n${labeled}`,
        [
          '请完成：',
          '1. 逐个指出回答中的事实错误、遗漏与含糊之处；',
          '2. 按准确性与洞察力对回答排序（写字母）；',
          '3. 给出你认为最好的最终答案。',
          '保持简洁。',
        ].join('\n'),
      ].join('\n\n')
      await runLimited(run.reviews, run.reviews.length, async (review) => {
        try {
          review.text = await callModel(
            routes[review.key], REVIEW_SYSTEM, reviewPrompt, reviewMaxTokens, signal, (text) => {
              review.text = text
              scheduleRunStreamTick(run)
            }, review.seat, reviewsTrack.deadlineAt, (reasoning) => {
              review.reasoning = reasoning
              review.reasoningChars = reasoning.length
              scheduleRunStreamTick(run)
            }, `${STAGE_LABEL.reviews}阶段`,
          )
        } catch (error) {
          review.error = errorText(error)
        }
        review.done = true
        publishRun(run)
      })
      endStage(run, 'reviews')

      if (signal.aborted) throw new Error('已取消')
      if (run.useChairman === false) {
        run.stage = 'done'
        finishRun(run, 'done', '')
        return
      }

      /* Stage 3: chairman synthesis.
       *
       * The chairman is the stage that used to die: it runs LAST, so it only ever
       * saw whatever the earlier stages left of the 30-minute run budget. Measured
       * failure: `整轮预算耗尽：调用超时（89s 内未完成）` — the run had produced
       * answers and reviews and then lost the synthesis. The sub-budget caps above
       * leave it ≥20% by construction; if less than `floorMs` is left anyway (a
       * configured small budget, or a run cut short elsewhere), it is SKIPPED and
       * recorded — a no-chairman conclusion is a result, a hard failure is not.
       */
      run.stage = 'chairman'
      const chairmanTrack = beginStage(run, 'chairman', deadlineAt, false)
      publishRun(run)
      const chairmanDecision = chairmanStageDecision(deadlineAt - Date.now(), chairmanTrack.floorMs)
      if (chairmanDecision.action === 'skip') {
        chairmanTrack.skipped = true
        chairmanTrack.reason = chairmanDecision.reason
        endStage(run, 'chairman')
        run.stage = 'done'
        finishRun(run, 'done', '', STOP_REASON_CHAIRMAN_SKIPPED)
        return
      }
      const answersBlock = run.answers
        .map((answer, index) => {
          if (answer.error !== '' || answer.text === '') return `【回答 ${letter(index)}｜${answer.name}】\n（失败）`
          return `【回答 ${letter(index)}｜${answer.name}】\n${clip(answer.text)}`
        })
        .join('\n\n')
      const reviewsBlock = run.reviews
        .map((review, index) => {
          if (review.error !== '' || review.text === '') return `【评审 ${letter(index)}】\n（失败）`
          return `【评审 ${letter(index)}】\n${clip(review.text)}`
        })
        .join('\n\n')
      const chairmanPrompt = [
        reviewQuestionBlock,
        `各模型的回答：\n\n${answersBlock}`,
        `各模型的匿名互评：\n\n${reviewsBlock}`,
        '你是理事会主席。请综合以上材料输出最终结论：共识、分歧与盲点、最终建议，以及结论依赖的前提。',
      ].join('\n\n')
      run.chairman.text = await callModel(
        routes[run.chairman.key],
        CHAIRMAN_SYSTEM,
        chairmanPrompt,
        chairmanMaxTokens,
        signal,
        (text) => {
          run.chairman.text = text
          scheduleRunStreamTick(run)
        },
        run.chairman.seat,
        deadlineAt,
        (reasoning) => {
          run.chairman.reasoning = reasoning
          run.chairman.reasoningChars = reasoning.length
          scheduleRunStreamTick(run)
        },
        `${STAGE_LABEL.chairman}阶段`,
      )
      endStage(run, 'chairman')
      run.chairman.done = true
      run.stage = 'done'
      finishRun(run, 'done', '')
    } catch (error) {
      finishRun(run, 'error', signal.aborted ? '已取消' : errorText(error))
    }
  }

  /* ------------------------------------------------------------------ *
   * council_review: a global tool so any agent — the Lead, a subagent   *
   * spawned mid-iteration, or a workflow step — can run a council       *
   * review programmatically and read back the synthesized conclusion.   *
   * ------------------------------------------------------------------ */

  /** Conclusion text returned to the calling agent. */
  function toolConclusion(run) {
    const usable = run.answers.filter((answer) => answer.text !== '')
    /* A chairman that could not be honoured is reported in the conclusion itself
       (not in `defaultModelProblems`, which is about the participant roster), so
       the calling agent and the user both see it instead of a silent swap. */
    const chairmanNote = typeof run.chairmanProblem === 'string' && run.chairmanProblem !== ''
      ? `（注意：${run.chairmanProblem}）` : ''
    /* The opt-member label rides in the SAME meta line as the runId, because those
       two are the pair a downstream record must carry: putting them together means a
       saved conclusion can be cross-checked against its record without trusting the
       caller to remember which member it asked for. */
    const optMemberNote = typeof run.optMember === 'string' && run.optMember !== ''
      ? `；optMember: ${run.optMember}` : ''
    const modelsLine = `（参与模型：${run.answers.map((answer) => answer.name).join('、')}；runId: ${run.id}${optMemberNote}）${chairmanNote}`
    /* Every degradation this run took is spelled out one line at a time, in the
       text the CALLER reads. The user's complaint was "council 不好用" with no way
       to see why: a 5-seat roster on one provider pays ceil(5/slots) waves per
       stage, and a chairman skipped for lack of budget is a decision, not a fault.
       Silent degradation is the defect mode this plugin keeps re-introducing. */
    const notices = []
    const chairmanSkip = run.budgetPlan !== null && typeof run.budgetPlan === 'object'
      && run.budgetPlan.stages !== null && typeof run.budgetPlan.stages === 'object'
      && run.budgetPlan.stages.chairman !== null && typeof run.budgetPlan.stages.chairman === 'object'
      ? run.budgetPlan.stages.chairman
      : undefined
    if (chairmanSkip !== undefined && chairmanSkip.skipped === true
      && typeof chairmanSkip.reason === 'string' && chairmanSkip.reason !== '') {
      notices.push(chairmanSkip.reason)
    }
    for (const name of STAGE_ORDER) {
      const track = run.budgetPlan !== null && typeof run.budgetPlan === 'object'
        && run.budgetPlan.stages !== null && typeof run.budgetPlan.stages === 'object'
        ? run.budgetPlan.stages[name] : undefined
      if (track !== undefined && track !== null && track.capped === true
        && typeof track.cappedReason === 'string' && track.cappedReason !== '') {
        notices.push(track.cappedReason)
      }
    }
    const waves = run.providerWaves !== null && typeof run.providerWaves === 'object' ? run.providerWaves : undefined
    if (waves !== undefined && typeof waves.advice === 'string' && waves.advice !== '') notices.push(waves.advice)
    const noticeBlock = notices.length === 0 ? '' : `\n\n${notices.map((line) => `注意：${line}`).join('\n')}`
    if (run.status === 'error') {
      const kept = usable.map((answer) => `### ${answer.name}\n${answer.text}`).join('\n\n')
      const reason = run.stopReason === 'watchdog' ? '（原因：整轮超时）'
        : run.stopReason === 'cancelled' ? '（原因：调用方取消）'
        : run.stopReason === 'stage-error' ? `（原因：${kept === '' ? '阶段失败' : '部分席位失败后中止'}）` : ''
      return `理事会运行失败：${run.error}${reason}${kept === '' ? '' : `\n\n已完成的答案：\n${kept}`}\n\n${modelsLine}${noticeBlock}`
    }
    if (run.chairman.text !== '') return `${run.chairman.text}\n\n${modelsLine}${noticeBlock}`
    const parts = ['（无主席汇总：各模型答案如下）', '']
    for (const answer of run.answers) {
      parts.push(`### ${answer.name}`, answer.text !== '' ? answer.text : `（失败：${answer.error}）`, '')
    }
    parts.push(modelsLine)
    return parts.join('\n') + noticeBlock
  }

  ctx.effect(() => ctx.tools.register({
    name: 'council_review',
    description:
      'Run a multi-model council review: several models answer the question in parallel, '
      + 'review each other anonymously, and a chairman model synthesizes the final conclusion. '
      + 'Use it for cross-checking claims, second opinions, or reviewing code and documents '
      + 'from multiple perspectives. The calling workspace is attached automatically '
      + '(directory tree, key files, and a bounded source pack for review questions). '
      + 'Returns the synthesized conclusion text. Slow by design: expect minutes, not seconds; '
      + 'prefer it for review-grade questions rather than quick lookups.',
    parameters: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: 'The question or review task, self-contained. Mention paths or "the workspace" to have files attached.',
        },
        models: {
          type: 'array',
          description: 'Explicit participants as {provider, model}. Omit to use the configured default models, '
            + 'or the auto-picked cross-provider defaults when none are configured.',
          items: {
            type: 'object',
            properties: {
              provider: { type: 'string', description: 'Provider id from the catalog' },
              model: { type: 'string', description: 'Model id from the catalog' },
            },
            required: ['provider', 'model'],
            additionalProperties: false,
          },
        },
        chairman: {
          type: 'boolean',
          description: 'Whether a chairman model synthesizes the conclusion (default true).',
        },
        attachFiles: {
          type: 'boolean',
          description: 'Attach the calling workspace (tree, key files, source pack). Default true.',
        },
        optMember: {
          type: 'string',
          description: 'opt 阶段 7 逐成员评审时，标记本次运行服务于哪个 opt 成员；留空表示非 opt 流程',
        },
      },
      required: ['question'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          conclusion: { type: 'string', description: 'Synthesized conclusion (or assembled answers when chairman is off), ending with the participant list and runId.' },
          runId: { type: 'string', description: 'Council run id for diagnostics.' },
          models: { type: 'array', items: { type: 'string' }, description: 'Participating routes as provider/model.' },
        },
        required: ['conclusion', 'runId', 'models'],
      },
      render: (args, value) => [{
        type: 'text',
        text: value !== null && typeof value === 'object' && typeof value.conclusion === 'string'
          ? value.conclusion
          : String(value),
      }],
      presentationMeta: (args, value) => (value !== null && typeof value === 'object'
        ? {
          runId: typeof value.runId === 'string' ? value.runId : '',
          models: Array.isArray(value.models) ? value.models : [],
        }
        : {}),
    },
    /* Buffer past the run deadline: the run's own watchdog settles first with
       its precise stopReason; the tool timeout is only a backstop. */
    timeoutMs: RUN_TIMEOUT_MS + 30000,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      /* The Settings page owns this switch, so it is read live — a disabled tool
         must answer with a reason instead of vanishing from the surface. This is
         the TOOL switch only; `panelEnabled` governs the /council HTTP panel. */
      if (!toolEnabled(liveConfig)) {
        throw new Error('council_review 已在设置中关闭（设置 → 理事会 → “启用 council_review 工具” = false）')
      }
      const input = args === null || typeof args !== 'object' ? {} : args
      const question = typeof input.question === 'string' ? input.question.trim() : ''
      if (question === '') throw new Error('question is required')
      if (question.length > MAX_QUESTION) throw new Error('question is too long')
      const cat = await catalog()
      const selection = selectCouncilRoutes(cat, input.models, readSetting(liveConfig.defaultModels, []))
      if (selection.source === 'explicit' && selection.problems.length > 0) throw new Error(selection.problems[0])
      if (selection.source === 'default' && selection.routes.length === 0 && selection.problems.length > 0) {
        throw new Error(`defaultModels 中没有可用模型：${selection.problems.join('；')}`)
      }
      const selected = selection.routes
      if (selected.length === 0) throw new Error('no models available for the council')
      const useChairman = input.chairman !== false
      /* Same decision point as the panel (see {@link chairmanForRequest}); this path
         has no per-call pick, so the configured default is its only input. */
      const chairmanChoice = chairmanForRequest(cat, selected, '', readSetting(liveConfig.defaultChairman, ''))
      const chairman = chairmanChoice.route
      /* The calling agent owns the workspace and the cancellation signal. */
      const caller = exec !== null && typeof exec === 'object' ? exec.agent : undefined
      const callerId = caller !== undefined && caller !== null && typeof caller.id === 'string' ? caller.id : ''
      const workspace = resolveWorkspace(callerId)
      const contextParts = []
      let filesState = 'off'
      let filesPaths = []
      let filesChars = 0
      let codeState = 'off'
      let codeFiles = 0
      let codeChars = 0
      let codeDiscovered = 0
      let codeTruncated = 0
      let filesRedactions = []
      if (input.attachFiles !== false) {
        const files = await collectPathContext(
          question, filesMaxChars, workspace.cwd, codeMaxChars, true, attachRoots, workspace.cwd,
          externalPathsAllowed(),
        )
        filesState = files.state
        filesPaths = files.paths
        filesChars = files.chars
        codeState = files.codeState
        codeFiles = files.codeFiles
        codeChars = files.codeChars
        codeDiscovered = files.codeDiscovered === undefined ? 0 : files.codeDiscovered
        codeTruncated = files.codeTruncated === undefined ? 0 : files.codeTruncated
        filesRedactions = Array.isArray(files.redactions) ? files.redactions : []
        if (files.text !== '') contextParts.push(files.text)
      }
      const routes = {}
      for (const route of selected) routes[route.key] = route
      /* Freeze the latency plan for THIS run: output budgets, provider slots and
         the whole-run budget, plus the derived wave count and stage sub-budgets
         that the snapshot and the tool conclusion report. */
      const plan = planRun({
        answers: selected,
        reviews: selected,
        chairman: useChairman ? [chairman] : [],
      })
      const run = {
        id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
        createdAt: Date.now(),
        sessionId: callerId,
        useChairman,
        /* Budget/latency plan, frozen (see planRun). */
        budgetMs: plan.budgetMs,
        answerMaxTokens: plan.answerMaxTokens,
        reviewMaxTokens: plan.reviewMaxTokens,
        chairmanMaxTokens: plan.chairmanMaxTokens,
        providerConcurrency: plan.providerConcurrency,
        providerWaves: plan.providerWaves,
        budgetPlan: plan.budgetPlan,
        /* Which branch picked the roster, and what it had to drop. */
        modelSource: selection.source,
        defaultModelProblems: selection.problems,
        /* Why the configured chairman was not elected, when it was not. */
        chairmanProblem: chairmanChoice.problem,
        /* opt stage-7 member label; set write-once just below (see optMemberFor). */
        optMember: '',
        seatMode: 'llm',
        subagentSeats: 0,
        cwd: workspace.cwd,
        contextState: 'off',
        filesState,
        filesPaths,
        filesChars,
        filesRedactions,
        codeState,
        codeFiles,
        codeChars,
        codeDiscovered,
        codeTruncated,
        workspace,
        structure: {
          roles: {
            answerers: selected.map((route) => route.key),
            reviewers: selected.map((route) => route.key),
            arbiter: useChairman ? chairman.key : '',
          },
          stages: useChairman ? ['answers', 'reviews', 'synthesize'] : ['answers', 'reviews'],
          workspace,
          seatMode: 'llm',
        },
        contextBlock: contextParts.join('\n\n'),
        status: 'running',
        stage: 'answers',
        question,
        error: '',
        controller: new AbortController(),
        answers: selected.map((route) => ({
          key: route.key, provider: route.provider, model: route.model, name: route.name,
          text: '', done: false, error: '', seat: { phase: 'idle' },
        })),
        reviews: selected.map((route) => ({
          key: route.key, reviewer: route.name, text: '', done: false, error: '', seat: { phase: 'idle' },
        })),
        chairman: {
          key: chairman.key, provider: chairman.provider, model: chairman.model, name: chairman.name,
          text: '', done: false, error: '', seat: { phase: 'idle' },
        },
        liveSeats: new Set(),
        fallbacks: 0,
        toolRun: true,
      }
      /* The opt member label is WRITE-ONCE and refuses to be rewritten: a run that
         could be relabelled would let one runId stand in for several members in the
         downstream records (the exact integrity hole this field closes). See
         {@link optMemberFor}. Thrown BEFORE the run is registered, so a refused
         label leaves no half-created run behind. */
      const optLabel = optMemberFor(run.optMember, input.optMember)
      if (optLabel.conflict !== '') throw new Error(optLabel.conflict)
      run.optMember = optLabel.value
      /* The plan starts when the run does: elapsedMs/remainingMs are measured from
         this instant, not from whenever a stage happens to open. */
      run.budgetPlan.startedAt = run.createdAt
      run.watchdog = setTimeout(() => {
        if (run.status !== 'running') return
        terminateRun(run, watchdogMessage(run))
      }, runBudgetOf(run))
      if (typeof run.watchdog.unref === 'function') run.watchdog.unref()
      const signal = exec !== null && typeof exec === 'object' ? exec.signal : undefined
      if (signal !== undefined) {
        if (signal.aborted) throw new Error('已取消')
        signal.addEventListener('abort', () => {
          try {
            run.controller.abort()
          } catch {
            /* best effort */
          }
        }, { once: true })
      }
      runs.set(run.id, run)
      persistRuns()
      /*
       * Hard wall for the tool's external wait: the run deadline itself, not
       * deadline+30s. The +30s in `timeoutMs` is only the executor's
       * cleanup grace; this race guarantees the tool settles by `deadlineAt`
       * so the visible wait never exceeds remainingMs.
       */
      const deadlineWall = new Promise((resolve) => {
        const left = runDeadlineOf(run) - Date.now()
        run.deadlineTimer = setTimeout(() => resolve(undefined), Math.max(0, left))
        if (typeof run.deadlineTimer.unref === 'function') run.deadlineTimer.unref()
      })
      try {
        await Promise.race([execute(run, routes), deadlineWall])
        /* Wall won (or execute settled without a terminal state): settle AND
           release — aborting in-flight calls and disposing seats is mandatory,
           because `finally` below clears the watchdog that would have done it. */
        if (run.status === 'running') terminateRun(run, '整轮预算耗尽')
      } finally {
        if (run.watchdog !== undefined) clearTimeout(run.watchdog)
        if (run.deadlineTimer !== undefined) clearTimeout(run.deadlineTimer)
      }
      return {
        conclusion: toolConclusion(run),
        runId: run.id,
        models: selected.map((route) => `${route.provider}/${route.model}`),
      }
    },
  }), 'council: review tool')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/council',
    handler: async (req, res) => {
      try {
        const url = new URL(typeof req.url === 'string' ? req.url : '/council', 'http://127.0.0.1')
        const path = url.pathname.replace(/^\/council/, '') || '/'

        /* The panel switch gates starting/intervening in a run, never observing
           one: POST /run, /run/<id>/resume, /run/<id>/cancel. Read-only GETs
           (/models, /runs, /run/<id>, /stream) stay available so the client and
           the status overlay can still describe runs that already exist. */
        const panelWrite = req.method === 'POST' && (
          path === '/run'
          || /^\/run\/[A-Za-z0-9]+\/resume$/.test(path)
          || /^\/run\/[A-Za-z0-9]+\/cancel$/.test(path)
        )
        if (panelWrite && !panelEnabled(liveConfig)) {
          sendJson(res, 403, {
            error: 'council 面板已在设置中关闭（设置 → 理事会 → “启用 /council 面板” = false）',
            code: 'panel-disabled',
          })
          return
        }

        if (req.method === 'GET' && path === '/models') {
          /* `?refresh=1` (or `=true`) re-enumerates the live catalog instead of
             serving the 60s cache. Without it, a model added or retired after the
             panel mounted stayed invisible until the TTL expired, and the panel
             had no way to ask. The response keeps every existing field, so an old
             client is unaffected. */
          const refreshParam = url.searchParams.get('refresh')
          const cat = await catalog(refreshParam === '1' || refreshParam === 'true')
          /* `defaultModels` / `defaultChairman` are a READ-ONLY echo of the settings,
             added so the panel can pre-fill its pickers instead of guessing. Before
             this, the panel had no way to know that a default chairman was
             configured — which is how a configured chairman kept being replaced by
             the first participant without anything on screen saying so. The existing
             fields keep their meaning; these are additive. */
          const modelsSetting = readSetting(liveConfig.defaultModels, [])
          const chairmanSetting = readSetting(liveConfig.defaultChairman, '')
          const defaultSpecs = Array.isArray(modelsSetting)
            ? modelsSetting.filter((spec) => typeof spec === 'string' && spec !== '')
            : []
          /* A pinned model that no longer exists used to be dropped silently: the
             roster just came back shorter and nothing said which entry died. Report
             it so the panel can name the dead entry instead of guessing, and say
             whether ANY pinned model is still usable. */
          const configured = resolveConfiguredRoutes(cat, defaultSpecs)
          sendJson(res, 200, {
            providers: cat.providers,
            contextMaxChars,
            filesMaxChars,
            defaultModels: defaultSpecs,
            defaultChairman: typeof chairmanSetting === 'string' ? chairmanSetting : '',
            catalogAt: catalogCache.at,
            catalogAgeMs: Math.max(0, Date.now() - catalogCache.at),
            defaultModelProblems: configured.problems,
            defaultModelsUsable: defaultSpecs.length === 0 || configured.routes.length > 0,
          })
          return
        }
        if (req.method === 'GET' && path === '/runs') {
          const sessionId = url.searchParams.get('sessionId') || ''
          const list = []
          for (const run of runs.values()) {
            if (sessionId !== '' && run.sessionId !== sessionId) continue
            list.push(snapshot(run))
          }
          list.sort((a, b) => b.createdAt - a.createdAt)
          sendJson(res, 200, { runs: list.slice(0, 5) })
          return
        }
        if (req.method === 'GET' && path === '/diag') {
          const runsOut = []
          for (const run of runs.values()) runsOut.push(snapshot(run))
          const agentsOut = []
          try {
            const list = typeof ctx.agents.list === 'function' ? ctx.agents.list() : []
            for (const agent of list) {
              if (agent === null || typeof agent !== 'object') continue
              agentsOut.push({ id: agent.id, status: agent.status })
            }
          } catch {
            /* diagnostics must never throw */
          }
          sendJson(res, 200, { build: 'v72', runs: runsOut.slice(-10), agents: agentsOut.slice(-30) })
          return
        }
        if (req.method === 'GET' && path === '/workspace') {
          const sessionId = url.searchParams.get('sessionId') || ''
          sendJson(res, 200, resolveWorkspace(sessionId))
          return
        }
        if (req.method === 'GET' && path === '/') {
          /* Health probe: never gated, and it reports both entry switches so a
             human or the client can see which side is off. */
          let runningCount = 0
          for (const run of runs.values()) if (run.status === 'running') runningCount += 1
          sendJson(res, 200, {
            ok: true,
            build: 'v72',
            toolEnabled: toolEnabled(liveConfig),
            panelEnabled: panelEnabled(liveConfig),
            /*
             * In-flight runs. A plugin disable→enable cycle destroys this plugin
             * instance together with every run in `runs`, and each of them lands
             * in the persisted file as "Host 重启，运行中断". Measured: two
             * reloads during a live council killed three runs, and the agent
             * that had called `council_review` was left holding a tool that no
             * longer resolves. Exposing the count makes "is it safe to reload?"
             * answerable BEFORE the fact instead of only diagnosable after it.
             *
             * `build` is bumped by hand on every behaviour change so that a
             * reload is verifiable: if it still reads the previous marker, the
             * host is running the old code and the new snapshot fields are not
             * there — which is exactly the silent failure this file keeps trying
             * to make visible.
             */
            runningRuns: runningCount,
          })
          return
        }
        /*
         * Outbound manifest preview: what WOULD be attached, without starting a
         * run. Read-only, so it stays available while `panelEnabled` is off.
         *
         * Why it exists: the attachment goes to a third-party provider, and the
         * pack is assembled from free-text paths in the question. A person should
         * be able to see the file list before it leaves. The client shows this and
         * requires a confirmation; the run records whether one happened.
         */
        if (req.method === 'POST' && path === '/preview') {
          let body
          try {
            body = JSON.parse((await readBody(req)) || '{}')
          } catch {
            sendJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          const input = body !== null && typeof body === 'object' ? body : {}
          const question = typeof input.question === 'string' ? input.question.trim() : ''
          if (question === '') {
            sendJson(res, 400, { error: '问题不能为空' })
            return
          }
          if (question.length > MAX_QUESTION) {
            sendJson(res, 400, { error: '问题过长' })
            return
          }
          const callerId = typeof input.sessionId === 'string' ? input.sessionId : ''
          const workspace = resolveWorkspace(callerId)
          const attachFiles = input.attachFiles !== false
          let filesState = 'off'
          let filesPaths = []
          let filesChars = 0
          let codeState = 'off'
          let codeFiles = 0
          let codeChars = 0
          let codeDiscovered = 0
          let codeTruncated = 0
          let redactions = []
          if (attachFiles) {
            const files = await collectPathContext(
              question, filesMaxChars, workspace.cwd, codeMaxChars, true, attachRoots, workspace.cwd,
              externalPathsAllowed(),
            )
            filesState = files.state
            filesPaths = files.paths
            filesChars = files.chars
            codeState = files.codeState
            codeFiles = files.codeFiles
            codeChars = files.codeChars
            codeDiscovered = files.codeDiscovered === undefined ? 0 : files.codeDiscovered
            codeTruncated = files.codeTruncated === undefined ? 0 : files.codeTruncated
            redactions = Array.isArray(files.redactions) ? files.redactions : []
          }
          sendJson(res, 200, {
            question,
            attachFiles,
            workspace,
            filesState,
            filesPaths,
            filesChars,
            codeState,
            codeFiles,
            codeChars,
            codeDiscovered,
            codeTruncated,
            /* Same name the run snapshot uses, so a client reads one field for
               the outbound-redaction record in both places. */
            filesRedactions: redactions,
            totalChars: filesChars,
            /* What the reviewer will be told about coverage; the same figures the
               run snapshot carries, so the preview cannot overstate the pack. */
            note: '抽样初审，不是全项目审查',
          })
          return
        }
        if (req.method === 'POST' && path === '/run') {
          let body
          try {
            body = JSON.parse((await readBody(req)) || '{}')
          } catch {
            sendJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          const question = typeof body.question === 'string' ? body.question.trim() : ''
          if (question === '') {
            sendJson(res, 400, { error: '问题不能为空' })
            return
          }
          if (question.length > MAX_QUESTION) {
            sendJson(res, 400, { error: '问题过长' })
            return
          }
          const cat = await catalog()
          const requested = Array.isArray(body.models) ? body.models : []
          const seen = new Set()
          const selected = []
          for (const item of requested.slice(0, MAX_MODELS)) {
            if (item === null || typeof item !== 'object') continue
            const route = findRoute(cat, String(item.provider || ''), String(item.model || ''))
            if (route === undefined || seen.has(route.key)) continue
            seen.add(route.key)
            selected.push(route)
          }
          if (selected.length < 2) {
            sendJson(res, 400, { error: '至少选择两个模型' })
            return
          }
          prune()
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
          if (sessionId !== '') {
            for (const existing of runs.values()) {
              if (existing.historic !== true && existing.sessionId === sessionId && existing.status === 'running') {
                sendJson(res, 409, { error: '该会话已有运行中的评审', code: 'session-busy', runId: existing.id })
                return
              }
            }
          }
          const useChairman = body.useChairman !== false
          const workspace = resolveWorkspace(sessionId)
          let seatMode = 'llm'
          let seatParent
          /* Hybrid roster size: how many answerers run as read-only subagents. */
          const requestedSeats = Number.isSafeInteger(body.subagentSeats) && body.subagentSeats >= 0
            ? body.subagentSeats
            : undefined
          if (body.seatMode === 'subagent') {
            /* A hybrid roster with zero subagent seats is just the fast path. */
            const wantsAnySeat = typeof requestedSeats !== 'number' || requestedSeats > 0
            let presetReady = false
            if (wantsAnySeat) {
              try {
                presetReady = await Promise.race([
                  readOnlyPresetReady,
                  new Promise((resolve) => setTimeout(() => resolve(false), 3000)),
                ])
              } catch {
                presetReady = false
              }
            }
            if (presetReady) {
              try {
                seatParent = ctx.agents.get(sessionId)
              } catch {
                seatParent = undefined
              }
              if (seatParent !== undefined && seatParent !== null) seatMode = 'subagent'
            }
          }
          /* Chairman for a panel-started run, through the SAME decision point as the
             tool path (see {@link chairmanForRequest}): an explicit pick in the body
             wins, otherwise the `defaultChairman` SETTING is honoured — it used to be
             ignored here, which is exactly how a configured chairman got silently
             replaced by the first participant. A configured pick that cannot serve is
             reported on `chairmanProblem` instead of disappearing. */
          const chairmanPick = body.chairman !== null && typeof body.chairman === 'object' ? body.chairman : undefined
          const pickProvider = chairmanPick === undefined ? '' : String(chairmanPick.provider || '').trim()
          const pickModel = chairmanPick === undefined ? '' : String(chairmanPick.model || '').trim()
          /* A half-empty pick (`{}`, or only a provider) counts as "no explicit
             request", not as the literal spec "/" — otherwise the user would get an
             unparsable-chairman warning for sending an empty picker. */
          const requestedChairman = pickProvider !== '' && pickModel !== '' ? `${pickProvider}/${pickModel}` : ''
          const chairmanChoice = chairmanForRequest(
            cat, selected, requestedChairman, readSetting(liveConfig.defaultChairman, ''),
          )
          const chairman = chairmanChoice.route
          const chairmanProblem = chairmanChoice.problem
          /* Optional reviewer group, defaulting to every answerer (subagent/group style roster). */
          const reviewerRoutes = []
          const requestedReviewers = Array.isArray(body.reviewers) ? body.reviewers : []
          for (const item of requestedReviewers.slice(0, MAX_MODELS)) {
            if (item === null || typeof item !== 'object') continue
            const route = findRoute(cat, String(item.provider || ''), String(item.model || ''))
            if (route === undefined) continue
            if (!selected.some((candidate) => candidate.key === route.key)) continue
            if (reviewerRoutes.some((candidate) => candidate.key === route.key)) continue
            reviewerRoutes.push(route)
          }
          const reviewers = reviewerRoutes.length > 0 ? reviewerRoutes : selected
          const contextParts = []
          let contextState = 'off'
          if (body.context === true) {
            const context = conversationContext(sessionId, contextMaxChars)
            contextState = context.state
            if (context.text !== '') contextParts.push(context.text)
          }
          let filesState = 'off'
          let filesPaths = []
          let filesChars = 0
          let codeState = 'off'
          let codeFiles = 0
          let codeChars = 0
          /* Hybrid roster: the fast seats have no tools, so any non-subagent
             seat keeps the bounded source pack attached. */
          const allowCode = seatMode !== 'subagent'
            || (typeof requestedSeats === 'number' && requestedSeats < selected.length)
          let codeDiscovered = 0
          let codeTruncated = 0
          let filesRedactions = []
          if (body.attachFiles !== false) {
            const files = await collectPathContext(
              question, filesMaxChars, workspace.cwd, codeMaxChars, allowCode, attachRoots, workspace.cwd,
              externalPathsAllowed(),
            )
            filesState = files.state
            filesPaths = files.paths
            filesChars = files.chars
            codeState = files.codeState
            codeFiles = files.codeFiles
            codeChars = files.codeChars
            codeDiscovered = files.codeDiscovered === undefined ? 0 : files.codeDiscovered
            codeTruncated = files.codeTruncated === undefined ? 0 : files.codeTruncated
            filesRedactions = Array.isArray(files.redactions) ? files.redactions : []
            if (files.text !== '') contextParts.push(files.text)
          }
          const structure = {
            roles: {
              answerers: selected.map((route) => route.key),
              reviewers: reviewers.map((route) => route.key),
              arbiter: useChairman ? chairman.key : '',
            },
            stages: useChairman ? ['answers', 'reviews', 'synthesize'] : ['answers', 'reviews'],
            seatStages: seatMode === 'subagent'
              ? { answers: 'subagent', reviews: 'llm', synthesize: 'llm' }
              : { answers: 'llm', reviews: 'llm', synthesize: 'llm' },
            workspace,
            seatMode,
          }
          /* Same frozen latency plan as the tool path — the panel path reviews may
             be a SUBSET of the answerers, so its wave count is computed from the
             actual reviewer list, not from `selected`. */
          const plan = planRun({
            answers: selected,
            reviews: reviewers,
            chairman: useChairman ? [chairman] : [],
          })
          const run = {
            id: `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
            createdAt: Date.now(),
            sessionId,
            useChairman,
            /* Budget/latency plan, frozen (see planRun). */
            budgetMs: plan.budgetMs,
            answerMaxTokens: plan.answerMaxTokens,
            reviewMaxTokens: plan.reviewMaxTokens,
            chairmanMaxTokens: plan.chairmanMaxTokens,
            providerConcurrency: plan.providerConcurrency,
            providerWaves: plan.providerWaves,
            budgetPlan: plan.budgetPlan,
            /* Panel path: a chairman the user picked but that could not serve
               (unresolvable, or not among the participants) is reported here
               instead of being replaced without a trace. */
            chairmanProblem,
            seatMode,
            subagentSeats: seatMode === 'subagent' && seatParent !== undefined
              ? (requestedSeats === undefined ? selected.length : Math.min(requestedSeats, selected.length))
              : 0,
            cwd: workspace.cwd,
            ...(seatParent === undefined ? {} : { parent: seatParent }),
            contextState,
            filesState,
            filesPaths,
            filesChars,
            filesRedactions,
            /* Whether a human saw the outbound list before it left. The panel sets
               this after its preview; the tool path cannot, so it stays false —
               the point is to make the difference auditable, not to pretend a
               confirmation happened. */
            manifestConfirmed: body.manifestConfirmed === true,
            codeState,
            codeFiles,
            codeChars,
            codeDiscovered,
            codeTruncated,
            workspace,
            structure,
            contextBlock: contextParts.join('\n\n'),
            status: 'running',
            stage: 'answers',
            question,
            error: '',
            controller: new AbortController(),
            answers: selected.map((route) => ({
              key: route.key,
              provider: route.provider,
              model: route.model,
              name: route.name,
              text: '',
              done: false,
              error: '',
              seat: { phase: 'idle' },
            })),
            reviews: reviewers.map((route) => ({
              key: route.key,
              reviewer: route.name,
              text: '',
              done: false,
              error: '',
              seat: { phase: 'idle' },
            })),
            chairman: {
              key: chairman.key,
              provider: chairman.provider,
              model: chairman.model,
              name: chairman.name,
              text: '',
              done: false,
              error: '',
              seat: { phase: 'idle' },
            },
            liveSeats: new Set(),
            fallbacks: 0,
          }
          const routes = {}
          for (const route of selected) routes[route.key] = route
          run.budgetPlan.startedAt = run.createdAt
          run.watchdog = setTimeout(() => {
            if (run.status !== 'running') return
            terminateRun(run, watchdogMessage(run))
          }, runBudgetOf(run))
          if (typeof run.watchdog.unref === 'function') run.watchdog.unref()
          runs.set(run.id, run)
          persistRuns()
          void execute(run, routes)
          sendJson(res, 200, { runId: run.id })
          return
        }

        const readMatch = /^\/run\/([A-Za-z0-9]+)$/.exec(path)
        if (req.method === 'GET' && readMatch !== null) {
          const run = runs.get(readMatch[1])
          if (run === undefined) {
            sendJson(res, 404, { error: 'run not found' })
            return
          }
          sendJson(res, 200, snapshot(run))
          return
        }

        /* Server-sent events with resume: `Last-Event-ID` is the run's seq. */
        const streamMatch = /^\/run\/([A-Za-z0-9]+)\/stream$/.exec(path)
        if (req.method === 'GET' && streamMatch !== null) {
          const run = runs.get(streamMatch[1])
          if (run === undefined) {
            sendJson(res, 404, { error: 'run not found' })
            return
          }
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          })
          const write = (chunk) => res.write(chunk)
          let listeners = streamSubscribers.get(run.id)
          if (listeners === undefined) {
            listeners = new Map()
            streamSubscribers.set(run.id, listeners)
          }
          listeners.set(write, () => res.end())
          const drop = () => listeners.delete(write)
          req.on('close', drop)
          /*
           * Heartbeat.
           *
           * The stream only carries state changes, so a healthy run emits
           * NOTHING for the minutes a model call takes — measured: one event in
           * 25 s. The client treats 8 s of silence as a stalled stream, so
           * without a beat it declared this stream dead, closed it, and a
           * non-leader tab then had neither a stream nor (by design) a poller:
           * its status card froze on the snapshot taken when the run was
           * adopted. Observed as a card stuck at "0/5, all running" while the
           * host snapshot already had 3 seats finished.
           *
           * `beat` is a NAMED event on purpose: EventSource routes named events
           * to addEventListener listeners and never to onmessage, so a client
           * that only handles onmessage cannot mistake a beat for a snapshot.
           * The client must treat it as liveness only — never as state.
           */
          const beat = setInterval(() => {
            if (res.writableEnded === true) return
            write(`event: beat\ndata: ${JSON.stringify({ seq: typeof run.seq === 'number' ? run.seq : 0 })}\n\n`)
          }, STREAM_BEAT_MS)
          /* Both endings clear it: a closed socket would otherwise keep beating
             into a dead response for as long as the process lives. */
          const clearBeat = () => clearInterval(beat)
          req.on('close', clearBeat)
          listeners.set(write, () => {
            clearBeat()
            res.end()
          })
          /* Catch-up first: the current snapshot, no matter the stored seq. */
          write(`retry: 1000\n`)
          write(`id: ${typeof run.seq === 'number' ? run.seq : 0}\n`)
          write(`data: ${JSON.stringify(snapshot(run))}\n\n`)
          if (run.status !== 'running') {
            write(`event: end\ndata: ${JSON.stringify({ id: run.id, status: run.status, seq: run.seq })}\n\n`)
            clearBeat()
            drop()
            res.end()
          }
          return
        }

        const resumeMatch = /^\/run\/([A-Za-z0-9]+)\/resume$/.exec(path)
        if (req.method === 'POST' && resumeMatch !== null) {
          const run = runs.get(resumeMatch[1])
          if (run === undefined) {
            sendJson(res, 404, { error: 'run not found' })
            return
          }
          let body = {}
          try {
            body = JSON.parse((await readBody(req)) || '{}')
          } catch {
            sendJson(res, 400, { error: 'invalid JSON body' })
            return
          }
          const mode = body.mode === 'silent' ? 'silent' : body.mode === 'wake' ? 'wake' : ''
          if (mode === '') {
            sendJson(res, 400, { error: 'mode must be silent or wake' })
            return
          }
          /* Host-side duplicate defence (see {@link resumeGuard}): a tool-originated
             run needs the explicit, recorded escape hatch, never a client's goodwill. */
          const force = url.searchParams.get('force') === '1' || body.force === true
          const guard = resumeGuard(run, force)
          if (guard.ok !== true) {
            sendJson(res, guard.status, { error: guard.error, code: guard.code })
            return
          }
          if (run.status !== 'done') {
            sendJson(res, 409, { error: '运行尚未完成', code: 'not-finished' })
            return
          }
          if (run.resumed !== undefined) {
            sendJson(res, 409, { error: '该结果已回投过', code: 'already-resumed' })
            return
          }
          try {
            resumeRun(run, mode, guard.forced === true)
            /* A normal delivery keeps the historical response shape byte for byte;
               `forced` is added only when the escape hatch was actually used. */
            sendJson(res, 200, guard.forced === true ? { ok: true, mode, forced: true } : { ok: true, mode })
          } catch (error) {
            sendJson(res, 409, { error: errorText(error) })
          }
          return
        }

        const cancelMatch = /^\/run\/([A-Za-z0-9]+)\/cancel$/.exec(path)
        if (req.method === 'POST' && cancelMatch !== null) {
          const run = runs.get(cancelMatch[1])
          if (run === undefined) {
            sendJson(res, 404, { error: 'run not found' })
            return
          }
          finishRun(run, 'error', '已取消', 'cancelled')
          try {
            run.controller.abort()
          } catch {
            /* best effort */
          }
          const live = run.liveSeats === undefined ? [] : Array.from(run.liveSeats)
          for (const activation of live) {
            try {
              await activation.dispose()
            } catch {
              /* best effort */
            }
          }
          sendJson(res, 200, { ok: true })
          return
        }

        sendJson(res, 404, { error: 'not found' })
      } catch (error) {
        try {
          sendJson(res, 500, { error: errorText(error) })
        } catch {
          /* the response may already be gone */
        }
      }
    },
  }), 'council: http routes')

  ctx.effect(() => () => {
    for (const run of runs.values()) {
      try {
        run.controller.abort()
      } catch {
        /* best effort */
      }
      if (run.watchdog !== undefined) clearTimeout(run.watchdog)
      if (run.liveSeats !== undefined) {
        for (const activation of run.liveSeats) {
          void activation.dispose().catch(() => {})
        }
      }
      const listeners = streamSubscribers.get(run.id)
      if (listeners !== undefined) streamSubscribers.delete(run.id)
    }
    runs.clear()
    streamSubscribers.clear()
  }, 'council: runs')
}

/* Pure helpers and limits exported for the host harness (`dev/verify-host.mjs`).
   The limits are exported so a test can assert the README quotes them. */
export {
  CALL_TIMEOUT_MS,
  CHAIRMAN_FLOOR_MS,
  CHAIRMAN_MAX_TOKENS,
  ANSWER_MAX_TOKENS,
  CODE_FILE_CHARS,
  CODE_MAX_CHARS,
  CODE_WALK_ENTRIES,
  MAX_FALLBACKS_PER_RUN,
  OUTPUT_TOKENS_MAX,
  OUTPUT_TOKENS_MIN,
  PROVIDER_CONCURRENCY,
  PROVIDER_CONCURRENCY_MAX,
  PROVIDER_CONCURRENCY_MIN,
  REVIEW_MAX_TOKENS,
  RUN_BUDGET_MIN_MS,
  RUN_TIMEOUT_MS,
  SEAT_CONCURRENCY,
  SEAT_RESULT_TIMEOUT_MS,
  SEAT_START_TIMEOUT_MS,
  STAGE_BUDGET_SHARE,
  STOP_REASON_CHAIRMAN_SKIPPED,
  TRANSIENT_FAILURE,
  candidatePaths,
  collectCodeContext,
  collectPathContext,
  collectSourceFiles,
  isPathInside,
  looksLikeDeliberatePath,
  readTextFile,
  reasoningTail,
  runLimited,
  withTimeout,
}
