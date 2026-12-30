// 核心转换逻辑

import type { StreamStepId } from "../../web/contract";
import type { ConvertMethod, Env, OutputFormat } from "../types";
import {
  MAX_RESPONSE_BYTES,
  WECHAT_UA,
  MOBILE_UA,
  DESKTOP_UA,
  BROWSER_TIMEOUT,
} from "../config";
import {
  needsBrowserRendering,
  fetchWithSafeRedirects,
} from "../security";
import { withBaseUrl } from "../base-url";
import { htmlToMarkdown, proxyImageUrls, selectorMatches } from "../converter";
import {
  fetchWithBrowser,
  alwaysNeedsBrowser,
  getAdapter,
  genericAdapter,
} from "../browser";
import { fetchViaCfMarkdown, type CfRestConfig } from "../cf-rest";
import {
  consumeProxyRetryCookies,
  extractLegacyProxyRetryCookies,
  extractProxyRetryToken,
} from "../browser/proxy-retry";
import { getCached, getNegativeCache, setCache, setNegativeCache } from "../cache";
import { fetchViaJina } from "../jina";
import { fetchViaFirecrawl, type FirecrawlConfig } from "../firecrawl";
import {
  parseProxyUrl,
  parseProxyPool,
  fetchViaProxy,
  fetchViaProxyPool,
  type ProxyFetchResult,
  type ProxyPoolError,
} from "../proxy";
import { fetchViaBrowserUse } from "../browser-use";
import { fetchViaContextDev } from "../context-dev";
import { fetchViaQuickRender, renderEngines, type QuickRenderResult } from "../quick-render";
import { bumpLimit, peekLimit } from "../middleware/rate-limit-d1";
import { hasWechatArticleBody, isWechatPageChrome } from "../browser/adapters/wechat";
import { isFeishuDocumentUrl } from "../browser/adapters/feishu";
import { fetchFeishuSsr } from "../browser/adapters/feishu-ssr";
import { substackAdapter } from "../browser/adapters/substack";
import {
  FREEDIUM_NOTE,
  FREEDIUM_NOTE_HTML,
  freediumArticle,
  freediumUrlFor,
  mediumArticleFromFeed,
  mediumFeedFor,
} from "../medium-feed";
import { detectChallengePage, detectChallengeText, hasVerificationSigns, isDenialHeading, isSparseVerificationPage, type ChallengeVendor } from "../challenge";
import {
  extractEmbeddedArticles,
  findWpJsonUrl,
  wpJsonArticle,
  type EmbeddedArticle,
} from "../embedded-article";
import {
  applyPaywallHeaders,
  removePaywallElements,
  looksPaywalled,
  getPaywallRule,
  fetchWaybackSnapshot,
  fetchArchiveToday,
  extractAmpLink,
  stripAmpAccessControls,
} from "../paywall";
import { recordConversionLatency } from "../observability/metrics";
import { errorMessage, withTimeout } from "../utils";
import { ConvertError, type ConvertDiagnostics, type ConvertErrorPublic } from "../helpers/response";
import {
  GOV_EMPTY_SHELL_MESSAGE,
  isGovEmptyShell,
  isNegativeOriginStatus,
  anonymousBlockMessage,
} from "../policy/anonymous-guards";
import { formatOutput, markdownBodyChars } from "../helpers/format";
import { trackProvider } from "../observability/provider-attempts";

// ─── 错误类 ──────────────────────────────────────────────────

/** Reports a conversion step to the client (SSE `step` event); a no-op outside /api/stream. */
export type StreamProgress = (step: StreamStepId, label: string) => void | Promise<void>;

export class RequestAbortedError extends Error {
  constructor() {
    super("Request was aborted.");
  }
}

export class SseStreamClosedError extends Error {
  constructor(message: string = "SSE stream is closed.") {
    super(message);
  }
}

export class BodyTooLargeError extends Error {
  constructor(message: string) {
    super(message);
  }
}

// ─── 工具函数 ────────────────────────────────────────────────

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new RequestAbortedError();
  }
}

export function isTimeoutLikeError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  const lower = errorMessage(error).toLowerCase();
  return lower.includes("timeout") || lower.includes("timed out");
}

export function createTimeoutSignal(
  timeoutMs: number,
  parentSignal?: AbortSignal,
  timeoutReason?: unknown,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(timeoutReason), timeoutMs);

  const onParentAbort = () => controller.abort();
  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timeoutId);
      if (parentSignal) {
        parentSignal.removeEventListener("abort", onParentAbort);
      }
    },
  };
}

export async function readBodyWithLimit(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  tooLargeMessage: string,
  abortSignal?: AbortSignal,
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      throwIfAborted(abortSignal);
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new BodyTooLargeError(tooLargeMessage);
      }
      chunks.push(value);
    }
  } catch (error) {
    try { await reader.cancel(); } catch {}
    throw error;
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  if (chunks.length === 0) return new Uint8Array();
  if (chunks.length === 1) return chunks[0];

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function readTextWithLimit(
  response: Response,
  maxBytes: number,
  tooLargeMessage: string,
  abortSignal?: AbortSignal,
): Promise<string> {
  const bytes = await readBodyWithLimit(
    response.body,
    maxBytes,
    tooLargeMessage,
    abortSignal,
  );
  return new TextDecoder().decode(bytes);
}

function fetchTimeoutError(): ConvertError {
  return new ConvertError(
    "Fetch Timeout",
    `Fetching the target URL timed out after ${Math.round(BROWSER_TIMEOUT / 1000)} seconds.`,
    504,
    undefined,
    false,
    { code: "target_timeout" },
  );
}

export function asFetchConvertError(error: unknown): ConvertError {
  const message = errorMessage(error);
  if (message.includes("SSRF")) {
    return new ConvertError(
      "Blocked",
      "Redirect target points to an internal or private address.",
      403,
      undefined,
      false,
      { code: "blocked_address" },
    );
  }
  if (isTimeoutLikeError(error)) return fetchTimeoutError();
  // The thrown message is internal (it can name a provider); callers get target_unreadable.
  return new ConvertError(
    "Fetch Failed",
    message || "Failed to fetch the target URL.",
    502,
    undefined,
    false,
    { code: "target_unreadable" },
  );
}

/**
 * Sites hosted in mainland China, government and university sites above all,
 * often answer only addresses inside mainland China: of 45 such hosts that
 * timed out in November 2026, 30 dropped connections from nearly every
 * location abroad. A proxy that exits abroad timed out on all six tried.
 * Waiting the full 30 seconds only delays the same timeout, so those hosts get
 * a shorter wait, one retry through a proxy that exits in mainland China when
 * PROXY_POOL_MAINLAND names one, and an error that says why.
 */
const MAINLAND_FETCH_TIMEOUT = 10_000;
/** Deadline for that proxy retry, so the whole request ends within about 30 seconds. */
const MAINLAND_PROXY_DEADLINE = 20_000;
/** Browser deadline after the proxy recovers a page: 10 + 22 + 23 + 2 (stats write) s stays under the MCP client's 60 s. */
const MAINLAND_RENDER_DEADLINE = 23_000;
/** What a provider's stats write may add after it answers (ATTEMPT_WRITE_TIMEOUT_MS in provider-attempts). */
const STATS_WRITE_ALLOWANCE = 2_000;
const MAINLAND_PROXY_TIMEOUT_MESSAGE = "Proxy retry deadline exceeded";
/** Per proxy attempt in that retry, so a proxy that does not answer leaves time for the next one. */
const MAINLAND_PROXY_ATTEMPT_TIMEOUT = 9_000;
/** Abort reason of those deadlines; trackProvider records attempts they end as failures. */
const mainlandDeadlineReason = () => new DOMException("Mainland retry deadline timed out", "TimeoutError");
/** Hosts outside .cn that timed out from every overseas location we tested. */
const MAINLAND_ONLY_HOSTS = new Set(["www.tsrcw.com", "tsrcw.com"]);
export const MAINLAND_TIMEOUT_MESSAGE =
  "The site did not answer. Many sites hosted in mainland China, especially government and university sites, only answer visitors inside mainland China.";

/** Caller-facing reasons that several failure sites share. */
const WECHAT_VERIFICATION: ConvertErrorPublic = {
  code: "target_blocked",
  publicMessage: "WeChat returned an environment verification page instead of the article content.",
};
const WECHAT_SHELL: ConvertErrorPublic = {
  code: "no_content",
  publicMessage: "WeChat returned only page controls or a title, without article content.",
};

/** PDF, Office, OpenDocument, RTF, CSV, and image files, which DocParse converts. */
const DOCUMENT_TYPE = /^(application\/(pdf|msword|rtf|vnd\.ms-(excel|powerpoint)|vnd\.openxmlformats-officedocument\.|vnd\.oasis\.opendocument\.)|text\/csv|image\/)/;

const DOCPARSE_HINT =
  "This is a document file. To convert it to Markdown, send the same URL to DocParse: https://docparse.genedai.me/ (POST /v1/parse accepts a file URL; see https://docparse.genedai.me/llms.txt).";

/** The site's content type is the site's own fact, so the caller may see it. */
function unsupportedContent(contentType: string): ConvertErrorPublic {
  const type = contentType.split(";")[0].trim().toLowerCase().replace(/[^\w.+\/-]/g, "").slice(0, 80);
  return {
    code: "unsupported_content",
    publicMessage: `This URL returns ${type || "content"} rather than a web page. Only HTML and plain-text pages can be converted.`,
    ...(DOCUMENT_TYPE.test(type) ? { publicHint: DOCPARSE_HINT } : {}),
  };
}

export function isLikelyMainlandOnlyHost(raw: string): boolean {
  let host = "";
  try {
    // A redirect may name the host with its root dot ("www.example.gov.cn.").
    host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  return host.endsWith(".cn") || MAINLAND_ONLY_HOSTS.has(host);
}

/** Bot walls answer these; other statuses are the page's real answer. */
const BLOCKED_STATUSES = [401, 403, 429, 503];

/** Attach targetStatus only for origin statuses that anonymous callers may remember. */
function originStatusError(response: Response): ConvertError {
  const targetStatus = isNegativeOriginStatus(response.status) ? response.status : undefined;
  return new ConvertError(
    "Fetch Failed",
    `Could not fetch the target URL. Status: ${response.status} ${response.statusText}`,
    502,
    targetStatus,
    false,
    { originStatus: response.status },
  );
}

/**
 * Whether a proxy or Context.dev page is a bot check or login page, not content.
 * The WeChat rule takes any mention of a captcha for a wall, so it applies to WeChat only.
 */
export function isLikelyChallengeHtml(body: string, url: string): boolean {
  if (new URL(url).hostname === "mp.weixin.qq.com" && isWechatVerificationHtml(body)) return true;
  if (detectChallengePage(body) !== null) return true;
  if (!hasVerificationSigns(body)) return false;
  // Judged on what the conversion would return, which leaves out hidden text and page chrome.
  const { markdown, title } = htmlToMarkdown(body, url);
  return isSparseVerificationPage(body, `${title}\n${markdown}`, markdownBodyChars(markdown));
}

export function isWechatVerificationHtml(body: string): boolean {
  return (
    body.includes("wappoc_appmsgcaptcha") ||
    body.includes("当前环境异常") ||
    body.includes("完成验证后即可继续访问") ||
    /(?:请(?:先)?完成(?:安全)?验证|请进行(?:安全)?验证|拖动滑块|滑动验证|拼图验证|验证后(?:即可)?继续访问)/.test(body) ||
    (/(?:安全验证|验证码|captcha|tcaptcha)/i.test(body) &&
      (/(?:<title[^>]*>\s*[^<]*(?:验证|captcha)|\b(?:id|class|src|action)\s*=\s*["'][^"']*(?:captcha|verify))/i.test(body) ||
        !hasWechatArticleBody(body)))
  );
}

/**
 * WeChat pages that no fallback can turn into an article: a deleted or blocked
 * post, or a video post. targetStatus 410 lets anonymous repeats hit the
 * negative cache for a day instead of rerunning the remote browser and proxy.
 */
export function wechatUnavailableError(html: string): ConvertError | null {
  if (/weui-msg__title[^>]*>[^<]*(?:无法查看|删除|违规|停止访问)/.test(html)) {
    return new ConvertError(
      "Content Unavailable",
      "This WeChat article was deleted or blocked by WeChat and cannot be viewed.",
      410,
      410,
      false,
      { code: "target_gone", publicMessage: "This WeChat article was deleted or blocked by WeChat and cannot be viewed." },
    );
  }
  if (/\bitem_show_type\s*[:=]\s*['"]5['"]/.test(html)) {
    return new ConvertError(
      "Unsupported Content",
      "This WeChat post is a video and has no article text to convert.",
      422,
      410,
      false,
      { code: "no_content", publicMessage: "This WeChat post is a video and has no article text to convert." },
    );
  }
  return null;
}

function throwIfWechatUnavailable(targetUrl: string, html: string): void {
  if (!targetUrl.includes("mp.weixin.qq.com")) return;
  const error = wechatUnavailableError(html);
  if (error) throw error;
}

function isWechatVerificationUrl(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().includes("wappoc_appmsgcaptcha");
  } catch {
    return false;
  }
}

function isWechatMarkdownShell(markdown: string, title: string): boolean {
  const normalizedTitle = title.replace(/\s+/g, " ").trim();
  const lines = markdown.split(/\r?\n/).map((line) =>
    line.trim()
      .replace(/^#{1,6}\s*/, "")
      .replace(/^\*\*(.*?)\*\*$/, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .trim(),
  ).filter(Boolean);
  return lines.every((line) =>
    line === normalizedTitle ||
    /^(?:作者|发布时间)\s*[:：]/.test(line) ||
    isWechatPageChrome(line),
  );
}

// ─── CF REST API helpers ─────────────────────────────────────

export function getCfRestConfig(env: Env): CfRestConfig | null {
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) return null;
  return { accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_API_TOKEN };
}

export function extractTitleFromCfMarkdown(markdown: string): string {
  const match = markdown.match(/^#\s+(.+)$/m);
  return match ? match[1].trim() : "";
}

/**
 * Fallback tags that only record what was tried, skipped or detected. Every other tag
 * means the content came from a source other than the plain fetch.
 */
const NOTE_FALLBACKS = new Set([
  "cf_empty_fallthrough",
  "cf_error_fallthrough",
  "context_dev_failed",
  "context_dev_retry",
  "context_dev_skipped_slow_host",
  "context_dev_anon_budget_exhausted",
  "quick_render_failed",
  "quick_render_host_refused",
  "quick_render_anon_budget_exhausted",
  "proxy_anon_budget_exhausted",
  "proxy_anon_host_refused",
  "firecrawl_error_fallthrough",
]);

/** The fallback tags that supplied content, leaving out notes such as a failed attempt. */
export function contentSources(fallbacks: Iterable<string>): string[] {
  return [...fallbacks].filter((tag) => !NOTE_FALLBACKS.has(tag) && !tag.startsWith("challenge_"));
}

// ─── 转换结果接口 ────────────────────────────────────────────

export interface ConvertResult {
  content: string;
  title: string;
  method: ConvertMethod;
  tokenCount: string;
  /** markdownBodyChars of the markdown before formatting; absent on cache entries written before it was stored. */
  bodyChars?: number;
  /** What relative links in HTML content resolve against, after redirects and <base>. Absent when not known. */
  baseUrl?: string;
  sourceContentType: string;
  cached: boolean;
  diagnostics: ConvertDiagnostics;
}

function resolveCachedSourceContentType(method: string, sourceContentType?: string): string {
  if (sourceContentType) return sourceContentType;
  if (method === "jina" || method === "firecrawl" || method === "native") return "text/markdown";
  return "text/html";
}

function getFirecrawlConfig(env: Env, allowApiKey: boolean = true): FirecrawlConfig {
  const parsedTimeout = Number(env.FIRECRAWL_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(parsedTimeout) && parsedTimeout > 0
    ? Math.min(Math.max(parsedTimeout, 5_000), 60_000)
    : 20_000;
  return {
    apiKey: allowApiKey ? env.FIRECRAWL_API_KEY : undefined,
    apiUrl: env.FIRECRAWL_API_URL,
    timeoutMs,
  };
}

// ─── 核心转换函数 ────────────────────────────────────────────

export async function convertUrl(
  targetUrl: string,
  env: Env,
  host: string,
  format: OutputFormat,
  selector: string | undefined,
  forceBrowser: boolean,
  noCache: boolean,
  onProgress?: StreamProgress,
  abortSignal?: AbortSignal,
  engine?: string,
  browserAllowed: boolean = true,
  providerApiKeysAllowed: boolean = true,
  sessionProfileScope?: string,
  anonymousCaller: boolean = false,
): Promise<ConvertResult> {
  const progress = onProgress || (() => {});
  throwIfAborted(abortSignal);
  // Search pages and proxy services are rejected before either cache, and are not remembered as origin failures.
  const anonymousBlock = anonymousCaller ? anonymousBlockMessage(targetUrl) : null;
  if (anonymousBlock) {
    throw new ConvertError("Unauthorized", anonymousBlock, 401, undefined, false, { code: "auth_required", publicMessage: anonymousBlock });
  }
  const fallbacks = new Set<string>();
  let browserRendered = false;
  let paywallDetected = false;
  let sourceContentType = "text/html";

  // Anonymous tier: forceBrowser is ineffective when browser is not allowed
  const effectiveForceBrowser = browserAllowed ? forceBrowser : false;
  const cacheAllowed = !noCache && !effectiveForceBrowser;

  // 1. Positive cache first. Anonymous origin failures use a separate keyspace.
  if (cacheAllowed) {
    const cached = await getCached(env, targetUrl, format, selector, engine);
    if (cached) {
      return {
        content: cached.content,
        title: cached.title || "",
        method: cached.method as ConvertMethod,
        tokenCount: "",
        bodyChars: cached.bodyChars,
        baseUrl: cached.baseUrl,
        sourceContentType: resolveCachedSourceContentType(
          cached.method,
          cached.sourceContentType,
        ),
        cached: true,
        diagnostics: {
          cacheHit: true,
          browserRendered: false,
          paywallDetected: false,
          fallbacks: [],
        },
      };
    }
  }

  if (anonymousCaller && cacheAllowed) {
    const negative = await getNegativeCache(env, targetUrl);
    // Entries written before reasons were stored cannot tell a status the site
    // sent from one we synthesized (WeChat's 410), so they count as a miss.
    if (negative?.code) {
      throw new ConvertError(
        negative.title,
        negative.message,
        negative.statusCode,
        negative.targetStatus,
        true,
        {
          code: negative.code,
          publicMessage: negative.publicMessage,
          originStatus: negative.originStatus,
        },
      );
    }
  }

  try {
    // Anonymous requests must not call Firecrawl or Jina, including explicit
    // engine selection. Authenticated free and pro keys still can.
    if ((engine === "firecrawl" || engine === "jina") && !providerApiKeysAllowed) {
      throw new ConvertError(
        "Unauthorized",
        "engine selection requires an API key.",
        401,
        undefined,
        false,
        { code: "auth_required", publicMessage: "engine selection requires an API key." },
      );
    }

    // 2a. Firecrawl 快速路径 — engine=firecrawl 时跳过所有其他转换
    if (engine === "firecrawl") {
      return tryFirecrawlFastPath(
        targetUrl,
        env,
        format,
        selector,
        !cacheAllowed,
        engine,
        progress,
        abortSignal,
        providerApiKeysAllowed,
      );
    }

    // 2b. Jina 快速路径 — engine=jina 时跳过所有其他转换
    if (engine === "jina") {
      return tryJinaFastPath(targetUrl, env, format, selector, !cacheAllowed, engine, progress, abortSignal);
    }

    // 2c. CF Markdown path, only when requested with engine=cf. Every /markdown
    // call launches a billed browser, so it shares the browser-rendering gate.
    if (engine === "cf" && browserAllowed) {
      const cfResult = await tryCfRestApi(
        targetUrl, env, format, selector, effectiveForceBrowser, !cacheAllowed, engine, fallbacks, progress, abortSignal,
      );
      if (cfResult) return cfResult;
    }

    // 3. Fetch & parse
    return await tryFetchAndParse(
      targetUrl, env, host, format, selector, effectiveForceBrowser, !cacheAllowed, engine,
      fallbacks, browserRendered, paywallDetected, sourceContentType,
      progress, abortSignal, browserAllowed, providerApiKeysAllowed, sessionProfileScope,
    );
  } catch (error) {
    if (error instanceof ConvertError) error.fallbacks = [...fallbacks];
    if (
      anonymousCaller &&
      cacheAllowed &&
      error instanceof ConvertError &&
      error.targetStatus !== undefined &&
      isNegativeOriginStatus(error.targetStatus)
    ) {
      try {
        await setNegativeCache(env, targetUrl, {
          title: error.title,
          message: error.message,
          statusCode: error.statusCode,
          targetStatus: error.targetStatus,
          // Always resolved: an entry without a code is treated as legacy and not replayed.
          code: error.toPublic().code,
          ...(error.reason.publicMessage ? { publicMessage: error.reason.publicMessage } : {}),
          ...(error.reason.originStatus !== undefined ? { originStatus: error.reason.originStatus } : {}),
        });
      } catch {
        // A cache write must not replace the origin error.
      }
    }
    throw error;
  }
}

// ─── 子函数：Firecrawl 快速路径 ───────────────────────────────

async function tryFirecrawlFastPath(
  targetUrl: string,
  env: Env,
  format: OutputFormat,
  selector: string | undefined,
  noCache: boolean,
  engine: string | undefined,
  progress: StreamProgress,
  abortSignal?: AbortSignal,
  providerApiKeysAllowed: boolean = true,
): Promise<ConvertResult> {
  await progress("fetch", "Fetching page");
  const firecrawlResult = await trackProvider(env, "firecrawl", abortSignal, () => fetchViaFirecrawl(
    targetUrl,
    getFirecrawlConfig(env, providerApiKeysAllowed),
    abortSignal,
  ));
  const sourceContentType = "text/markdown";
  const output = formatOutput(
    firecrawlResult.markdown,
    format,
    targetUrl,
    firecrawlResult.title,
    "firecrawl",
  );
  const outputBodyChars = markdownBodyChars(firecrawlResult.markdown);

  if (!noCache) {
    await setCache(
      env, targetUrl, format,
      {
        content: output,
        method: "firecrawl",
        title: firecrawlResult.title,
        sourceContentType,
        bodyChars: outputBodyChars,
      },
      selector, undefined, engine,
    );
  }

  return {
    content: output,
    title: firecrawlResult.title,
    method: "firecrawl",
    tokenCount: "",
    bodyChars: outputBodyChars,
    sourceContentType,
    cached: false,
    diagnostics: {
      cacheHit: false,
      browserRendered: false,
      paywallDetected: false,
      fallbacks: [],
    },
  };
}

async function buildExternalMarkdownResult(
  targetUrl: string,
  env: Env,
  format: OutputFormat,
  selector: string | undefined,
  noCache: boolean,
  engine: string | undefined,
  method: Extract<ConvertMethod, "firecrawl" | "jina">,
  markdown: string,
  title: string,
  fallbacks: Set<string>,
  /** The URL the caller requested, when `targetUrl` is where a redirect led. */
  cacheUrl: string = targetUrl,
): Promise<ConvertResult> {
  const sourceContentType = "text/markdown";
  const output = formatOutput(markdown, format, targetUrl, title, method);
  const outputBodyChars = markdownBodyChars(markdown);

  if (!noCache) {
    await setCache(
      env, cacheUrl, format,
      { content: output, method, title, sourceContentType, bodyChars: outputBodyChars },
      selector, undefined, engine,
    );
  }

  return {
    content: output,
    title,
    method,
    tokenCount: "",
    bodyChars: outputBodyChars,
    sourceContentType,
    cached: false,
    diagnostics: {
      cacheHit: false,
      browserRendered: false,
      paywallDetected: false,
      fallbacks: [...fallbacks],
    },
  };
}

/** Firecrawl's copy of a page the origin refused, unless it is that site's block page too. Cached under `targetUrl`. */
async function tryFirecrawlRescue(
  targetUrl: string,
  fetchUrl: string,
  env: Env,
  format: OutputFormat,
  selector: string | undefined,
  noCache: boolean,
  engine: string | undefined,
  fallbacks: Set<string>,
  abortSignal?: AbortSignal,
): Promise<ConvertResult | null> {
  // A few lines of text are an error shell, not the page.
  const usable = (result: { markdown: string; title: string }) =>
    markdownBodyChars(result.markdown) >= 200 && markdownChallenge(result.markdown, result.title, true) === null;
  try {
    const result = await trackProvider(env, "firecrawl", abortSignal, () => fetchViaFirecrawl(
      fetchUrl,
      getFirecrawlConfig(env),
      abortSignal,
    ), usable);
    if (!usable(result)) return null;
    fallbacks.add("firecrawl_fallback");
    return buildExternalMarkdownResult(
      fetchUrl, env, format, selector, noCache, engine, "firecrawl", result.markdown, result.title, fallbacks, targetUrl,
    );
  } catch (error) {
    if (abortSignal?.aborted) throw new RequestAbortedError();
    console.debug("Firecrawl fallback unavailable:", errorMessage(error));
    return null;
  }
}

async function tryExternalMarkdownEarlyReturn(
  targetUrl: string,
  env: Env,
  format: OutputFormat,
  selector: string | undefined,
  noCache: boolean,
  engine: string | undefined,
  fallbacks: Set<string>,
  abortSignal?: AbortSignal,
  providerApiKeysAllowed: boolean = true,
): Promise<ConvertResult | null> {
  if (!providerApiKeysAllowed) return null;
  let firecrawlFailed = false;

  try {
    const firecrawlResult = await trackProvider(env, "firecrawl", abortSignal, () => fetchViaFirecrawl(
      targetUrl,
      getFirecrawlConfig(env, providerApiKeysAllowed),
      abortSignal,
    ));
    fallbacks.add("firecrawl_fallback");
    return buildExternalMarkdownResult(
      targetUrl,
      env,
      format,
      selector,
      noCache,
      engine,
      "firecrawl",
      firecrawlResult.markdown,
      firecrawlResult.title,
      fallbacks,
    );
  } catch (error) {
    firecrawlFailed = true;
    console.debug("Firecrawl fallback unavailable:", errorMessage(error));
  }

  try {
    const jinaResult = await trackProvider(env, "jina", abortSignal, () => fetchViaJina(targetUrl, 15_000, abortSignal));
    if (firecrawlFailed) {
      fallbacks.add("firecrawl_error_fallthrough");
    }
    fallbacks.add("jina_fallback");
    return buildExternalMarkdownResult(
      targetUrl,
      env,
      format,
      selector,
      noCache,
      engine,
      "jina",
      jinaResult.markdown,
      jinaResult.title,
      fallbacks,
    );
  } catch (error) {
    console.debug("Jina fallback unavailable:", errorMessage(error));
  }

  return null;
}

// ─── 子函数：Jina 快速路径 ──────────────────────────────────

async function tryJinaFastPath(
  targetUrl: string,
  env: Env,
  format: OutputFormat,
  selector: string | undefined,
  noCache: boolean,
  engine: string | undefined,
  progress: StreamProgress,
  abortSignal?: AbortSignal,
): Promise<ConvertResult> {
  await progress("fetch", "Fetching page");
  const jinaResult = await trackProvider(env, "jina", abortSignal, () => fetchViaJina(targetUrl, 15_000, abortSignal));
  const jinaMarkdown = jinaResult.markdown;
  const jinaTitle = jinaResult.title;
  const sourceContentType = "text/markdown";

  const output = formatOutput(jinaMarkdown, format, targetUrl, jinaTitle, "jina");
  const outputBodyChars = markdownBodyChars(jinaMarkdown);

  if (!noCache) {
    await setCache(
      env, targetUrl, format,
      { content: output, method: "jina", title: jinaTitle, sourceContentType, bodyChars: outputBodyChars },
      selector, undefined, engine,
    );
  }

  return {
    content: output,
    title: jinaTitle,
    method: "jina",
    tokenCount: "",
    bodyChars: outputBodyChars,
    sourceContentType,
    cached: false,
    diagnostics: {
      cacheHit: false,
      browserRendered: false,
      paywallDetected: false,
      fallbacks: [],
    },
  };
}

// ─── 子函数：CF REST API 路径 ────────────────────────────────

async function tryCfRestApi(
  targetUrl: string,
  env: Env,
  format: OutputFormat,
  selector: string | undefined,
  forceBrowser: boolean,
  noCache: boolean,
  engine: string | undefined,
  fallbacks: Set<string>,
  progress: StreamProgress,
  abortSignal?: AbortSignal,
): Promise<ConvertResult | null> {
  const cfConfig = getCfRestConfig(env);
  if (!cfConfig) return null;

  await progress("fetch", "Converting to Markdown");
  try {
    const cfResult = await trackProvider(env, "cf_markdown", abortSignal, () => fetchViaCfMarkdown(targetUrl, cfConfig, {
      signal: abortSignal,
    }), (r) => (r.markdown?.length ?? 0) > 200);

    if (cfResult.markdown && cfResult.markdown.length > 200) {
      if (new TextEncoder().encode(cfResult.markdown).byteLength > MAX_RESPONSE_BYTES) {
        throw new ConvertError("Content Too Large", "The CF response exceeds the 5 MB size limit.", 413, undefined, false, { code: "content_too_large" });
      }
      const cfTitle = extractTitleFromCfMarkdown(cfResult.markdown);
      const sourceContentType = "text/markdown";

      const output = formatOutput(cfResult.markdown, format, targetUrl, cfTitle, "cf");
      const outputBodyChars = markdownBodyChars(cfResult.markdown);

      if (!noCache) {
        await setCache(env, targetUrl, format, {
          content: output, method: "cf", title: cfTitle, sourceContentType, bodyChars: outputBodyChars,
        }, selector, undefined, engine);
      }

      return {
        content: output,
        title: cfTitle,
        method: "cf" as ConvertMethod,
        tokenCount: "",
        bodyChars: outputBodyChars,
        sourceContentType,
        cached: false,
        diagnostics: {
          cacheHit: false,
          browserRendered: true,
          paywallDetected: false,
          fallbacks: [],
        },
      };
    }
    // CF 返回空/短内容 — 降级到后续路径
    fallbacks.add("cf_empty_fallthrough");
  } catch (e) {
    const errMsg = errorMessage(e);
    console.warn("CF REST API failed, falling through:", errMsg);
    fallbacks.add("cf_error_fallthrough");
  }

  return null;
}

// ─── 子函数：Fetch & Parse 路径 ──────────────────────────────

async function tryFetchAndParse(
  targetUrl: string,
  env: Env,
  host: string,
  format: OutputFormat,
  selector: string | undefined,
  forceBrowser: boolean,
  noCache: boolean,
  engine: string | undefined,
  fallbacks: Set<string>,
  browserRendered: boolean,
  paywallDetected: boolean,
  sourceContentType: string,
  progress: StreamProgress,
  abortSignal?: AbortSignal,
  browserAllowed: boolean = true,
  providerApiKeysAllowed: boolean = true,
  sessionProfileScope?: string,
): Promise<ConvertResult> {
  let finalHtml = "";
  let method: ConvertMethod = "readability+turndown";
  let resolvedUrl = targetUrl;
  let wechatShellSeen = false;

  // 应用 adapter URL 变换（如 reddit.com → old.reddit.com）
  const fetchAdapter = getAdapter(targetUrl);
  if (fetchAdapter.transformUrl) {
    targetUrl = fetchAdapter.transformUrl(targetUrl);
    resolvedUrl = targetUrl;
  }

  // Direct fetch 路径 — adapter 完全处理获取逻辑（如基于 API 的站点）
  if (fetchAdapter.fetchDirect) {
    throwIfAborted(abortSignal);
    await progress("fetch", "Fetching page");
    try {
      const directHtml = await fetchAdapter.fetchDirect(targetUrl, env);
      if (directHtml) {
        finalHtml = directHtml;
        method = "readability+turndown";
        fallbacks.add("direct_fetch");
      }
    } catch (e) {
      console.error("fetchDirect failed, falling through:", errorMessage(e));
    }
  }

  // 早期浏览器路径 — 对总是需要浏览器的站点跳过多余的静态获取
  const requiresBrowser = alwaysNeedsBrowser(targetUrl);

  if (!finalHtml && requiresBrowser && browserAllowed) {
    const result = await tryBrowserRendering(
      targetUrl,
      env,
      host,
      fallbacks,
      abortSignal,
      progress,
      sessionProfileScope,
      providerApiKeysAllowed,
    );
    finalHtml = result.html;
    if (result.rendered) {
      method = "browser+readability+turndown";
      browserRendered = true;
    }
  } else if (!finalHtml && requiresBrowser && !browserAllowed) {
    // WeChat often serves usable article HTML to a MicroMessenger UA. Try this
    // before the slower remote-browser/proxy paths so public page loads do not
    // wait on a long-running Browser Use session.
    if (targetUrl.includes("mp.weixin.qq.com")) {
      const staticResult = await tryStaticFetch(
        targetUrl, env, host, format, selector, forceBrowser, noCache, engine,
        fallbacks, browserRendered, paywallDetected, sourceContentType,
        resolvedUrl, method, progress, abortSignal, browserAllowed,
        providerApiKeysAllowed, sessionProfileScope,
      );
      if (staticResult.earlyReturn) {
        return staticResult.earlyReturn;
      }
      finalHtml = staticResult.finalHtml;
      method = staticResult.method;
      resolvedUrl = staticResult.resolvedUrl;
      browserRendered = staticResult.browserRendered;
      paywallDetected = staticResult.paywallDetected;
      sourceContentType = staticResult.sourceContentType;
      if (finalHtml && !hasWechatArticleBody(finalHtml)) {
        throwIfWechatUnavailable(targetUrl, finalHtml);
        finalHtml = "";
        wechatShellSeen = true;
      }
      if (finalHtml) {
        fallbacks.add("wechat_static_fallback");
      }
    }

    // Public Feishu docs embed their text for crawlers. One plain fetch beats
    // Browser Use, which for wiki pages often returned only the sidebar.
    if (!finalHtml && isFeishuDocumentUrl(targetUrl)) {
      throwIfAborted(abortSignal);
      await progress("fetch", "Fetching Feishu document data");
      try {
        const ssr = await fetchFeishuSsr(targetUrl);
        if (ssr) {
          finalHtml = ssr.html;
          fallbacks.add(ssr.complete ? "feishu_ssr" : "feishu_ssr_partial");
        }
      } catch (e) {
        console.error("Feishu SSR fetch failed, falling through:", errorMessage(e));
      }
    }

    // Anonymous 用户无 browser 权限 — 先走 Browser Use 远程浏览器，再降级住宅代理
    const browserUseKey = env.BROWSER_USE_API_KEY;
    if (!finalHtml && browserUseKey) {
      throwIfAborted(abortSignal);
      await progress("browser", "Rendering with browser");
      const buHtml = await trackProvider(env, "browser_use", abortSignal, () => fetchViaBrowserUse(targetUrl, browserUseKey, abortSignal), (html) => Boolean(html));
      if (buHtml) {
        if (targetUrl.includes("mp.weixin.qq.com") && isWechatVerificationHtml(buHtml)) {
          throw new ConvertError(
            "Fetch Failed",
            "WeChat returned an environment verification page instead of the article content.",
            502,
            undefined,
            false,
            WECHAT_VERIFICATION,
          );
        }
        if (targetUrl.includes("mp.weixin.qq.com") && !hasWechatArticleBody(buHtml)) {
          throwIfWechatUnavailable(targetUrl, buHtml);
          wechatShellSeen = true;
        } else {
          finalHtml = buHtml;
          method = "proxy+readability+turndown";
          fallbacks.add("browser_use");
        }
      }
    }
    if (!finalHtml && (providerApiKeysAllowed || !(await proxyRefusedHost(targetUrl, env, fallbacks)))) {
      const proxyResult = await tryDirectProxyFetch(
        targetUrl, env, fallbacks, abortSignal, progress,
      );
      if (proxyResult) {
        if (targetUrl.includes("mp.weixin.qq.com") && isWechatVerificationHtml(proxyResult)) {
          throw new ConvertError(
            "Fetch Failed",
            "WeChat returned an environment verification page instead of the article content.",
            502,
            undefined,
            false,
            WECHAT_VERIFICATION,
          );
        }
        if (targetUrl.includes("mp.weixin.qq.com") && !hasWechatArticleBody(proxyResult)) {
          throwIfWechatUnavailable(targetUrl, proxyResult);
          wechatShellSeen = true;
        } else {
          finalHtml = proxyResult;
          method = "proxy+readability+turndown";
        }
      }
    }
    if (!finalHtml) {
      const rescued = await tryContextDev(
        targetUrl, env, fallbacks, abortSignal, progress, !providerApiKeysAllowed,
      );
      if (rescued) {
        if (targetUrl.includes("mp.weixin.qq.com") && !hasWechatArticleBody(rescued)) {
          throwIfWechatUnavailable(targetUrl, rescued);
          wechatShellSeen = true;
        } else {
          finalHtml = rescued;
          method = "proxy+readability+turndown";
        }
      }
    }

    if (!finalHtml) {
      throw new ConvertError(
        "Fetch Failed",
        wechatShellSeen
          ? "WeChat returned only page controls or a title, without article content."
          : "This URL requires browser or proxy access, but no content was returned by the available fallback methods.",
        502,
        undefined,
        false,
        wechatShellSeen ? WECHAT_SHELL : { code: "target_unreadable" },
      );
    }
  } else if (!finalHtml) {
    // 3. 静态获取
    const staticResult = await tryStaticFetch(
      targetUrl, env, host, format, selector, forceBrowser, noCache, engine,
      fallbacks, browserRendered, paywallDetected, sourceContentType,
      resolvedUrl, method, progress, abortSignal, browserAllowed,
      providerApiKeysAllowed, sessionProfileScope,
    );
    if (staticResult.earlyReturn) {
      return staticResult.earlyReturn;
    }
    finalHtml = staticResult.finalHtml;
    method = staticResult.method;
    resolvedUrl = staticResult.resolvedUrl;
    browserRendered = staticResult.browserRendered;
    paywallDetected = staticResult.paywallDetected;
    sourceContentType = staticResult.sourceContentType;
  }

  // A challenge page is not the content. Keyed callers still get the
  // external providers below; if they fail too, the request fails, so the
  // page is neither cached nor charged.
  let challenge = detectChallengePage(finalHtml);

  // 7. 去除 <script> 和 <style> 标签
  throwIfAborted(abortSignal);
  if (!finalHtml.trim()) {
    throw new ConvertError(
      "Fetch Failed",
      "The target URL returned no HTML content.",
      502,
      undefined,
      false,
      { code: "no_content" },
    );
  }
  if (targetUrl.includes("mp.weixin.qq.com") && isWechatVerificationHtml(finalHtml)) {
    throw new ConvertError(
      "Fetch Failed",
      "WeChat returned an environment verification page instead of the article content.",
      502,
      undefined,
      false,
      WECHAT_VERIFICATION,
    );
  }
  if (targetUrl.includes("mp.weixin.qq.com") && !hasWechatArticleBody(finalHtml)) {
    throwIfWechatUnavailable(targetUrl, finalHtml);
    throw new ConvertError(
      "Fetch Failed",
      "WeChat returned only page controls or a title, without article content.",
      502,
      undefined,
      false,
      WECHAT_SHELL,
    );
  }

  // Embedded article data (JSON-LD, __NEXT_DATA__, ...) lives in scripts.
  const rawHtml = finalHtml;
  finalHtml = finalHtml
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  if (new TextEncoder().encode(finalHtml).byteLength > MAX_RESPONSE_BYTES) {
    throw new ConvertError("Content Too Large", "The page content exceeds the 5 MB size limit.", 413, undefined, false, { code: "content_too_large" });
  }

  // 8. 应用 adapter 后处理
  const siteAdapter = getAdapter(targetUrl);
  if (siteAdapter.postProcess) {
    finalHtml = siteAdapter.postProcess(finalHtml);
  }

  // 8.5. Paywall 绕过：移除 paywall 元素并提取 JSON-LD 回退
  // Cleanup also removes subscription prompts inside .paywall; the REST
  // fallback below judges the page as it was before.
  const htmlBeforeCleanup = finalHtml;
  finalHtml = removePaywallElements(finalHtml, getPaywallRule(resolvedUrl));

  // 8.6. 如果内容看起来被 paywall 挡住，尝试 AMP 版本
  const htmlLooksPaywalled = looksPaywalled(finalHtml);
  if (htmlLooksPaywalled && getPaywallRule(resolvedUrl)) {
    paywallDetected = true;
    const ampUrl = extractAmpLink(finalHtml);
    if (ampUrl) {
      try {
        const ampHeaders: Record<string, string> = { Accept: "text/html" };
        applyPaywallHeaders(resolvedUrl, ampHeaders);
        const { signal: ampSignal, cleanup: ampCleanup } = createTimeoutSignal(15_000, abortSignal);
        try {
          const { response: ampResp, finalUrl: ampFinalUrl } = await fetchWithSafeRedirects(ampUrl, {
            headers: ampHeaders,
            signal: ampSignal,
          });
          if (ampResp.ok) {
            const ampHtml = stripAmpAccessControls(await ampResp.text());
            if (!looksPaywalled(ampHtml) && ampHtml.length > finalHtml.length / 2) {
              finalHtml = withBaseUrl(ampHtml, ampFinalUrl, resolvedUrl || targetUrl);
              fallbacks.add("amp");
              challenge = detectChallengePage(ampHtml);
            }
          }
        } finally {
          ampCleanup();
        }
      } catch {
        /* AMP 获取失败，继续使用原始内容 */
      }
    }
  }

  // 9. 转换
  throwIfAborted(abortSignal);
  await progress("convert", "Converting to Markdown");
  const conversionUrl = resolvedUrl || targetUrl;
  let { markdown, title: extractedTitle, contentHtml, baseUrl, sourceLength } = htmlToMarkdown(
    finalHtml,
    conversionUrl,
    selector,
  );
  // A browser's block page the HTML rules missed (its markup varies by session):
  // its Markdown, title and headings still read as one.
  // Only Akamai's denial, whose title and reference number are hard to mistake (Newark's);
  // only the page's title counts as its heading, and not for the part a selector picked.
  if (!challenge && browserRendered && !selector && isDenialHeading(extractedTitle)) {
    if (markdownChallenge(markdown, extractedTitle, false) === "akamai") challenge = "akamai";
    // Or the denial title and nothing else, as Macy's sometimes renders it.
    else if (sourceLength < 500 && repeatedUnit(markdownWords(markdown)) === markdownWords(extractedTitle)) challenge = "generic";
  }
  // The challenge page's own text; once another source replaces it, the page is rescued.
  const challengeMarkdown = challenge ? markdown : null;
  let output: string;

  // 如果 Readability 产出极少但 JSON-LD 有更多内容，使用 JSON-LD
  const stillLooksPaywalled = looksPaywalled(finalHtml);
  if (stillLooksPaywalled) {
    paywallDetected = true;
  }
  // An embedded copy may itself be a preview, so a short page keeps its archive fallback below.
  const shortBeforeEmbedded = sourceLength < 500;
  // Pages that hide or hydrate the body with JavaScript often embed all of it
  // as data. A caller's selector targets the page markup, so it skips this.
  if (!selector) {
    const candidates = extractEmbeddedArticles(rawHtml, extractedTitle, conversionUrl);
    // An embedded copy may be a preview too, so a paywalled post's REST copy always competes.
    if (stillLooksPaywalled || looksPaywalled(htmlBeforeCleanup)) {
      const wp = await fetchWpJsonArticle(rawHtml, conversionUrl, host, extractedTitle, abortSignal);
      if (wp) candidates.push(wp);
    }
    const embedded = longerEmbeddedArticle(
      markdown, candidates, fallbacks.has("amp") ? conversionUrl : baseUrl,
    );
    if (embedded) {
      markdown = embedded.markdown;
      extractedTitle = embedded.title || extractedTitle;
      contentHtml = embedded.contentHtml;
      baseUrl = embedded.baseUrl;
      sourceLength = embedded.sourceLength;
      fallbacks.add(embedded.source);
    }
  }

  // 如果 JSON-LD 后仍然被 paywall 挡住，尝试存档源
  if ((sourceLength < 500 || shortBeforeEmbedded) && stillLooksPaywalled && getPaywallRule(conversionUrl)) {
    const waybackHtml = await trackProvider(env, "wayback", abortSignal, () => fetchWaybackSnapshot(conversionUrl, abortSignal), (html) => Boolean(html));
    if (waybackHtml) {
      const wbResult = htmlToMarkdown(
        removePaywallElements(waybackHtml, getPaywallRule(conversionUrl)),
        conversionUrl,
        selector,
      );
      if (wbResult.sourceLength > sourceLength) {
        markdown = wbResult.markdown;
        extractedTitle = wbResult.title || extractedTitle;
        contentHtml = wbResult.contentHtml;
        baseUrl = wbResult.baseUrl;
        sourceLength = wbResult.sourceLength;
        fallbacks.add("wayback_post_convert");
      }
    } else {
      console.debug("Wayback fallback unavailable", { stage: "post_convert" });
    }

    if (sourceLength < 500 || (shortBeforeEmbedded && !fallbacks.has("wayback_post_convert"))) {
      const archiveHtml = await trackProvider(env, "archive_today", abortSignal, () => fetchArchiveToday(conversionUrl, abortSignal), (html) => Boolean(html));
      if (archiveHtml) {
        const arResult = htmlToMarkdown(
          removePaywallElements(archiveHtml, getPaywallRule(conversionUrl)),
          conversionUrl,
          selector,
        );
        if (arResult.sourceLength > sourceLength) {
          markdown = arResult.markdown;
          extractedTitle = arResult.title || extractedTitle;
          contentHtml = arResult.contentHtml;
          baseUrl = arResult.baseUrl;
          sourceLength = arResult.sourceLength;
          fallbacks.add("archive_post_convert");
        }
      } else {
        console.debug("Archive.today fallback unavailable", { stage: "post_convert" });
      }
    }
  }

  // External provider 回退 — 基本转换产出极少时的最后手段。匿名请求不走这里。
  if (
    providerApiKeysAllowed &&
    (markdown === challengeMarkdown ||
      (sourceLength < 500 && !browserRendered && contentSources(fallbacks).length === 0 && finalHtml.length > 2000))
  ) {
    // A challenge page's wording is no content: any provider text beats it,
    // unless the provider was shown the challenge too.
    const rescueFloor = markdown === challengeMarkdown ? 0 : sourceLength;
    // A provider that returns the challenge page failed, for its health stats too.
    const notChallenge = (result: { markdown: string; title?: string }) =>
      !(challenge && isChallengeMarkdown(result.markdown, result.title ?? "", challengeMarkdown ?? ""));
    const rescues = (result: { markdown: string; title?: string }) => result.markdown.length > rescueFloor && notChallenge(result);
    let firecrawlFailed = false;
    try {
      const firecrawlResult = await trackProvider(env, "firecrawl", abortSignal, () => fetchViaFirecrawl(
        conversionUrl,
        getFirecrawlConfig(env, providerApiKeysAllowed),
        abortSignal,
      ), notChallenge);
      if (rescues(firecrawlResult)) {
        markdown = firecrawlResult.markdown;
        extractedTitle = firecrawlResult.title || extractedTitle;
        method = "firecrawl";
        sourceContentType = "text/markdown";
        fallbacks.add("firecrawl_fallback");
      }
    } catch (error) {
      firecrawlFailed = true;
      console.debug("Firecrawl fallback unavailable:", errorMessage(error));
    }

    if (method !== "firecrawl") {
      try {
        const jinaResult = await trackProvider(env, "jina", abortSignal, () => fetchViaJina(conversionUrl, 15_000, abortSignal), notChallenge);
        if (rescues(jinaResult)) {
          markdown = jinaResult.markdown;
          extractedTitle = jinaResult.title || extractedTitle;
          method = "jina";
          sourceContentType = "text/markdown";
          if (firecrawlFailed) {
            fallbacks.add("firecrawl_error_fallthrough");
          }
          fallbacks.add("jina_fallback");
        }
      } catch (error) {
        console.debug("Jina fallback unavailable:", errorMessage(error));
      }
    }
  }

  if (challenge && markdown === challengeMarkdown) {
    throw new ConvertError(
      "Fetch Failed",
      `The site returned a ${challenge} bot-protection page instead of the content.`,
      502,
      undefined,
      false,
      { code: "target_blocked", publicMessage: "The site answered with a bot check instead of the page: it refuses automated access." },
    );
  }

  if (targetUrl.includes("mp.weixin.qq.com") && isWechatMarkdownShell(markdown, extractedTitle)) {
    throw new ConvertError(
      "Fetch Failed",
      "WeChat returned only page controls or a title, without article content.",
      502,
      undefined,
      false,
      WECHAT_SHELL,
    );
  }

  // Only after a browser render. Static text and short real notices stay successes.
  if (browserRendered && isGovEmptyShell(targetUrl, resolvedUrl, markdown, extractedTitle)) {
    throw new ConvertError("Fetch Failed", GOV_EMPTY_SHELL_MESSAGE, 502, undefined, false, { code: "no_content", publicMessage: GOV_EMPTY_SHELL_MESSAGE });
  }

  // Billed on the article alone, before the Freedium note.
  const bodyChars = markdownBodyChars(markdown);
  const viaFreedium = fallbacks.has("freedium") && Boolean(markdown.trim());
  if (viaFreedium) {
    markdown += FREEDIUM_NOTE;
  }

  if (!markdown.trim()) {
    throw new ConvertError(
      "No Content",
      "The target page was fetched, but no readable content could be extracted.",
      422,
      undefined,
      false,
      { code: "no_content" },
    );
  }

  switch (format) {
    case "html":
      output = method === "jina" || method === "firecrawl"
        ? formatOutput(markdown, "html", conversionUrl, extractedTitle, method)
        : viaFreedium ? contentHtml + FREEDIUM_NOTE_HTML : contentHtml;
      break;
    case "text":
      output = formatOutput(markdown, "text", conversionUrl, extractedTitle, method);
      break;
    case "json":
      output = formatOutput(markdown, "json", conversionUrl, extractedTitle, method);
      break;
    default:
      output = markdown;
  }

  // 9. 微信图片代理
  if (
    conversionUrl.includes("mmbiz.qpic.cn") ||
    conversionUrl.includes("mp.weixin.qq.com")
  ) {
    output = proxyImageUrls(output, host);
  }

  // 10. 缓存 — the cache is shared across tiers, so the text-only (and possibly
  // truncated) anonymous Feishu result must not be served to callers whose
  // browser path returns the full doc with images.
  if (!noCache && !fallbacks.has("feishu_ssr") && !fallbacks.has("feishu_ssr_partial")) {
    throwIfAborted(abortSignal);
    await setCache(
      env, targetUrl, format,
      { content: output, method, title: extractedTitle, sourceContentType, bodyChars, baseUrl },
      selector, undefined, engine,
    );
  }

  return {
    content: output,
    title: extractedTitle,
    method,
    tokenCount: "",
    bodyChars,
    baseUrl,
    sourceContentType,
    cached: false,
    diagnostics: {
      cacheHit: false,
      browserRendered,
      paywallDetected,
      fallbacks: [...fallbacks],
    },
  };
}

// ─── 子函数：嵌入正文 ────────────────────────────────────────

/**
 * The embedded article whose Markdown body is clearly longer than the normal
 * conversion's, or null. The margin keeps a full Readability result (with its
 * images and structure) over a plain-text copy of similar length.
 */
function longerEmbeddedArticle(
  markdown: string,
  candidates: EmbeddedArticle[],
  url: string,
): { source: string; markdown: string; title: string; contentHtml: string; baseUrl: string; sourceLength: number } | null {
  const current = markdownBodyChars(markdown, Infinity);
  let best: { source: string; markdown: string; title: string; contentHtml: string; baseUrl: string; sourceLength: number } | null = null;
  let bestChars = Math.max(current * 1.5, current + 300);
  for (const candidate of candidates) {
    const result = htmlToMarkdown(candidate.html, url);
    const chars = markdownBodyChars(result.markdown, Infinity);
    if (chars > bestChars) {
      best = { source: candidate.source, ...result };
      bestChars = chars;
    }
  }
  return best;
}

/** Reads a paywalled WordPress post from the REST API the page links to. */
async function fetchWpJsonArticle(
  rawHtml: string,
  pageUrl: string,
  host: string,
  title: string,
  abortSignal?: AbortSignal,
): Promise<EmbeddedArticle | null> {
  const apiUrl = findWpJsonUrl(rawHtml, pageUrl);
  if (!apiUrl) return null;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": `${host}/1.0 (Markdown Converter)`,
  };
  applyPaywallHeaders(pageUrl, headers);
  const { signal, cleanup } = createTimeoutSignal(8_000, abortSignal);
  try {
    const { response } = await fetchWithSafeRedirects(apiUrl, { headers, signal });
    if (!response.ok) return null;
    const body = await readTextWithLimit(response, MAX_RESPONSE_BYTES, "WordPress REST response too large", signal);
    return wpJsonArticle(JSON.parse(body), title);
  } catch (error) {
    console.debug("WordPress REST fallback unavailable:", errorMessage(error));
    return null;
  } finally {
    cleanup();
  }
}

/** Markdown's letters and digits as lowercase words separated by single spaces. */
function markdownWords(md: string): string {
  return md.replace(/[^\p{L}\p{N}]+/gu, " ").trim().toLowerCase();
}

/** Whether a provider's Markdown is the challenge page again: the same wording, or a block page's. */
function isChallengeMarkdown(markdown: string, title: string, challengeMarkdown: string): boolean {
  const words = markdownWords;
  // The same wording, or part of it, perhaps repeated (a provider may drop the
  // text and repeat the title: "Access Denied - Macy's Access Denied - Macy's").
  const got = words(markdown);
  const challenge = words(challengeMarkdown);
  if (got && challenge && (challenge.includes(repeatedUnit(got)) || (got.includes(challenge) && got.length < challenge.length * 2))) return true;
  return markdownChallenge(markdown, title, true) !== null;
}

/** The shortest run of words that `text` repeats whole ("a b a b" gives "a b"), or `text`. */
function repeatedUnit(text: string): string {
  const words = text.split(" ");
  for (let size = 1; size <= words.length / 2; size++) {
    if (words.length % size === 0 && words.every((word, i) => word === words[i % size])) return words.slice(0, size).join(" ");
  }
  return text;
}

/** The vendor whose block page this Markdown reads as, by the page rules on its title, first headings if `withHeadings`, and text. */
function markdownChallenge(markdown: string, title: string, withHeadings: boolean): ChallengeVendor | null {
  // A block page is a few lines (the page rules stop at 2,500 characters of text); a long page is not one.
  if (markdown.length > 10_000) return null;
  const headings = withHeadings ? [...markdown.matchAll(/^#{1,2}\s+(.+)$/gm)].slice(0, 2).map((m) => m[1].trim()) : [];
  // Headings apart too, and the text (headings included) without Markdown marks, as the page rules expect.
  // Only heading marks are dropped; a "#" in the text (Akamai's "Reference #18.4f...") stays.
  // An underscore inside a word ("request_id") is the word's, not emphasis.
  // Images and link targets are not text a reader sees.
  const text = markdown.replace(/!\[[^\]\n]{0,500}\]\([^)\n]{0,2000}\)/g, " ").replace(/\]\([^)\n]{0,2000}\)/g, "]").replace(/^\s{0,3}#{1,6}\s+/gm, " ").replace(/[*`>[\]]|(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, " ").replace(/\s+/g, " ").trim();
  return detectChallengeText(title, headings, text);
}

// ─── 子函数：浏览器渲染 ──────────────────────────────────────

// ─── 子函数：Kitesurf / Chromium 快速渲染 ────────────────────

/** Anonymous quick renders allowed per UTC day across the whole site, to bound browser hours. */
const QUICK_RENDER_ANON_DAILY_LIMIT = 200;
/** Both engines together, so a slow site still leaves time for the proxy or Context.dev. */
const QUICK_RENDER_DEADLINE_MS = 25_000;
/** Not worth starting an engine with less time than this left. */
const QUICK_RENDER_MIN_BUDGET_MS = 4_000;
/** How long a host that refused every engine skips this step. */
const QUICK_RENDER_REFUSED_TTL_S = 86_400;
/** Less visible text than this is a loader or an unlabelled bot wall, not the page. */
const QUICK_RENDER_MIN_TEXT_CHARS = 200;

/** A path a site redirects to when it wants a login: that page is not the one asked for. */
const LOGIN_PATH = /\/(?:log-?in|sign-?in|sso|auth|authorize|account\/login)(?:[/.]|$)/i;

/**
 * Whether the site turned the browser itself away, rather than this one page being gone or thin.
 * Not isLikelyChallengeHtml: that also matches a page that only has a login form.
 */
function isQuickRenderRefusal({ html, status }: QuickRenderResult): boolean {
  return BLOCKED_STATUSES.includes(status) || detectChallengePage(html) !== null;
}

function isUsableQuickRender(result: QuickRenderResult, requestedUrl: string): boolean {
  const { html, status, finalUrl } = result;
  if (status < 200 || status >= 400 || isQuickRenderRefusal(result)) return false;
  if (LOGIN_PATH.test(new URL(finalUrl).pathname) && !LOGIN_PATH.test(new URL(requestedUrl).pathname)) return false;
  const text = html
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, "");
  return text.length >= QUICK_RENDER_MIN_TEXT_CHARS;
}

/**
 * Renders a page that answered 403 to the plain fetch: Kitesurf first, then
 * Chromium. Many of these sites refuse only non-browser clients. Runs before
 * the proxy and Context.dev, which cost more per page.
 */
async function tryQuickRender(
  targetUrl: string,
  env: Env,
  fallbacks: Set<string>,
  abortSignal: AbortSignal | undefined,
  progress: StreamProgress,
  anonymous: boolean,
): Promise<QuickRenderResult | null> {
  const engines = renderEngines(env);
  if (engines.length === 0) return null;
  const target = new URL(targetUrl);
  // A browser downloads a PDF instead of rendering it, and WeChat has its own path.
  if (/\.pdf$/i.test(target.pathname) || target.hostname === "mp.weixin.qq.com") return null;

  const refusedKey = `quick-render-refused:${target.hostname.replace(/\.$/, "")}`;
  const refused = await withTimeout(env.CACHE_KV.get(refusedKey), PROXY_REFUSED_KV_TIMEOUT_MS, "KV read timed out").catch(() => null);
  if (refused) {
    fallbacks.add("quick_render_host_refused");
    return null;
  }
  if (anonymous) {
    const day = new Date().toISOString().slice(0, 10);
    const budget = await bumpLimit(env, `quick-render-anon:${day}`, QUICK_RENDER_ANON_DAILY_LIMIT, 86_400);
    // bumpLimit counts 0 when D1 fails; without a count the cap on billed browsers would not hold.
    if (budget.blocked || (env.AUTH_DB && budget.count === 0)) {
      fallbacks.add("quick_render_anon_budget_exhausted");
      return null;
    }
  }

  await progress("browser", "Rendering with browser");
  const deadline = Date.now() + QUICK_RENDER_DEADLINE_MS;
  let refusals = 0;
  for (const engine of engines) {
    throwIfAborted(abortSignal);
    const budgetMs = deadline - Date.now();
    if (budgetMs < QUICK_RENDER_MIN_BUDGET_MS) break;
    try {
      let usable = false;
      const result = await trackProvider(
        env, engine === "kitesurf" ? "kitesurf" : "chromium_quick", abortSignal,
        () => fetchViaQuickRender(env, targetUrl, engine, budgetMs),
        (r) => (usable = isUsableQuickRender(r, targetUrl)),
      );
      throwIfAborted(abortSignal);
      if (usable) {
        fallbacks.add(engine === "kitesurf" ? "kitesurf" : "chromium_quick");
        return result;
      }
      if (isQuickRenderRefusal(result)) refusals++;
    } catch (error) {
      if (abortSignal?.aborted) throw new RequestAbortedError();
      console.error(`Quick render failed (${engine}):`, errorMessage(error));
    }
  }
  fallbacks.add("quick_render_failed");
  // Only when the site refused every engine: a timeout, an outage or one missing page says nothing about it.
  if (refusals === engines.length) {
    await withTimeout(
      env.CACHE_KV.put(refusedKey, "1", { expirationTtl: QUICK_RENDER_REFUSED_TTL_S }),
      PROXY_REFUSED_KV_TIMEOUT_MS,
      "KV write timed out",
    ).catch(() => {});
  }
  return null;
}

// ─── 子函数：Context.dev 兜底 ────────────────────────────────

/**
 * Anonymous Context.dev calls allowed per UTC day across the whole site.
 * 25/day keeps a full month (~750) under the free tier's 1,000 credits.
 */
const CONTEXT_DEV_ANON_DAILY_LIMIT = 25;
/**
 * The free tier runs 2 requests at once and answers a third with 429 at once:
 * wait this long and try once more.
 */
const CONTEXT_DEV_RETRY_DELAY_MS = 1_000;
/**
 * Context.dev timeouts on one host within the window after which the host
 * skips Context.dev until the window ends: each timeout costs 30 s and brings
 * nothing (csdn, some government sites).
 */
const CONTEXT_DEV_HOST_TIMEOUT_LIMIT = 3;
const CONTEXT_DEV_HOST_TIMEOUT_WINDOW_S = 3_600;

/** Origin statuses an anonymous request may retry once through the proxy. */
const ANON_PROXY_STATUSES = [403, 429];
/** Site-wide daily cap on those retries, to protect the proxy's monthly traffic. */
const ANON_PROXY_DAILY_LIMIT = 100;
/**
 * How long a host the site turned the proxy away from (a challenge page or 429
 * on every attempt) skips the anonymous proxy. Some bot walls refuse the proxy
 * every time (Britannica, Merriam-Webster), others let it through, so the first
 * request still tries.
 */
const PROXY_REFUSED_HOST_TTL_S = 86_400;
/** The record is optional: a slow KV read counts as a miss, a slow write is skipped. */
const PROXY_REFUSED_KV_TIMEOUT_MS = 1_000;

/** Per pool: a site that turns away an address abroad may still answer a mainland one. */
function proxyRefusedHostKey(url: string, mainland = false): string {
  // Without the root dot, so "example.com." shares example.com's record.
  return `proxy-refused${mainland ? "-mainland" : ""}:${new URL(url).hostname.replace(/\.$/, "")}`;
}

/** Whether the site refused the proxy within the last day, so an anonymous request skips it. */
async function proxyRefusedHost(targetUrl: string, env: Env, fallbacks: Set<string>, mainland = false): Promise<boolean> {
  const refused = await withTimeout(
    env.CACHE_KV.get(proxyRefusedHostKey(targetUrl, mainland)),
    PROXY_REFUSED_KV_TIMEOUT_MS,
    "KV read timed out",
  ).catch(() => null);
  if (!refused) return false;
  fallbacks.add("proxy_anon_host_refused");
  return true;
}

/**
 * Retries a blocked anonymous request once through the residential proxy,
 * within a site-wide daily budget. Returns null when the budget is spent, the
 * site refused the proxy within the last day, or the proxy also fails.
 */
async function tryAnonymousProxy(
  targetUrl: string,
  env: Env,
  fallbacks: Set<string>,
  abortSignal?: AbortSignal,
  progress?: StreamProgress,
  attemptTimeoutMs?: number,
  mainland = false,
): Promise<string | null> {
  // Checked before the budget: a request no proxy can serve must not spend it.
  if (mainland ? parseProxyPool(env.PROXY_POOL_MAINLAND ?? "").length === 0 : !env.PROXY_POOL && !env.PROXY_URL) return null;
  if (await proxyRefusedHost(targetUrl, env, fallbacks, mainland)) return null;
  const day = new Date().toISOString().slice(0, 10);
  const budget = await bumpLimit(env, `proxy-anon:${day}`, ANON_PROXY_DAILY_LIMIT, 86_400);
  if (budget.blocked) {
    fallbacks.add("proxy_anon_budget_exhausted");
    return null;
  }
  return tryDirectProxyFetch(targetUrl, env, fallbacks, abortSignal, progress, attemptTimeoutMs, mainland);
}

/**
 * Reads a blocked Medium post from its author's or publication's RSS feed.
 * Medium answers feed reads from Cloudflare egress with 429, so a failed
 * direct read retries through the proxy (the anonymous one within its budget).
 */
async function tryMediumFeed(
  url: string,
  env: Env,
  fallbacks: Set<string>,
  abortSignal: AbortSignal | undefined,
  progress: StreamProgress,
  providerApiKeysAllowed: boolean,
): Promise<string | null> {
  const target = mediumFeedFor(url);
  if (!target) return null;
  await progress("fetch", "Fetching page");
  let xml = "";
  const { signal, cleanup } = createTimeoutSignal(8_000, abortSignal);
  try {
    const resp = await fetch(target.feedUrl, {
      headers: { "User-Agent": DESKTOP_UA, Accept: "application/rss+xml, application/xml;q=0.9, */*;q=0.8" },
      signal,
    });
    if (resp.ok) xml = await resp.text();
  } catch {
    if (abortSignal?.aborted) throw new RequestAbortedError();
  } finally {
    cleanup();
  }
  if (!xml.includes("<item>")) {
    xml = (providerApiKeysAllowed
      ? await tryDirectProxyFetch(target.feedUrl, env, fallbacks, abortSignal, progress)
      : await tryAnonymousProxy(target.feedUrl, env, fallbacks, abortSignal, progress)) ?? "";
  }
  const html = mediumArticleFromFeed(xml, target.postId);
  if (html) fallbacks.add("medium_feed");
  return html;
}

/**
 * Reads a blocked Medium post, member-only ones included, through Freedium.
 * Used after the feed, since Freedium is a third party; the Wayback Machine,
 * tried after it, has only the preview of member-only posts.
 */
async function tryFreedium(
  url: string,
  env: Env,
  fallbacks: Set<string>,
  abortSignal: AbortSignal | undefined,
  progress: StreamProgress,
): Promise<string | null> {
  const freediumUrl = freediumUrlFor(url);
  if (!freediumUrl) return null;
  await progress("fetch", "Fetching page");
  const html = await trackProvider(env, "freedium", abortSignal, async () => {
    const { signal, cleanup } = createTimeoutSignal(12_000, abortSignal);
    try {
      const resp = await fetch(freediumUrl, { headers: { "User-Agent": DESKTOP_UA, Accept: "text/html" }, signal });
      if (!resp.ok) return null;
      return freediumArticle(await readTextWithLimit(resp, MAX_RESPONSE_BYTES, "Freedium page too large", signal));
    } catch {
      if (abortSignal?.aborted) throw new RequestAbortedError();
      return null;
    } finally {
      cleanup();
    }
  }, (result) => Boolean(result));
  if (html) fallbacks.add("freedium");
  return html;
}

/**
 * Last resort for a page our own fetch and browser could not get. Context.dev
 * renders in a real browser behind escalating proxies. Its free quota is small,
 * so callers use it only for signed-in requests and only where the request
 * would otherwise fail.
 */
async function tryContextDev(
  targetUrl: string,
  env: Env,
  fallbacks: Set<string>,
  abortSignal?: AbortSignal,
  progress?: StreamProgress,
  anonymous: boolean = false,
): Promise<string | null> {
  const apiKey = env.CONTEXT_DEV_API_KEY;
  if (!apiKey) return null;
  // Context.dev has never returned a WeChat article body, only the
  // verification page or an empty shell, so a call there only spends credits.
  if (targetUrl.includes("mp.weixin.qq.com")) return null;
  let host = "";
  try { host = new URL(targetUrl).host; } catch { /* keep "" */ }
  // 0 of 1,590 requests in December 2026: Zhihu refuses it on question pages,
  // and those calls used up the anonymous daily budget. zhuanlan does work at times.
  if (host === "www.zhihu.com") return null;
  const timeoutKey = `context-dev-timeout:${host}`;
  if (host && ((await peekLimit(env, timeoutKey))?.count ?? 0) >= CONTEXT_DEV_HOST_TIMEOUT_LIMIT) {
    fallbacks.add("context_dev_skipped_slow_host");
    return null;
  }
  if (anonymous) {
    // One site-wide daily budget for anonymous callers, so they cannot drain
    // the monthly quota that signed-in requests rely on.
    const day = new Date().toISOString().slice(0, 10);
    const budget = await bumpLimit(env, `context-dev-anon:${day}`, CONTEXT_DEV_ANON_DAILY_LIMIT, 86_400);
    if (budget.blocked) {
      fallbacks.add("context_dev_anon_budget_exhausted");
      return null;
    }
  }
  throwIfAborted(abortSignal);
  await progress?.("fetch", "Fetching page");
  const usable = (html: string) => html.length > 1000 && !isLikelyChallengeHtml(html, targetUrl);
  try {
    const result = await trackProvider(
      env, "context_dev", abortSignal,
      async () => {
        try {
          return await fetchViaContextDev(targetUrl, apiKey, 30_000, abortSignal);
        } catch (error) {
          if (!errorMessage(error).includes("(429)")) throw error;
          await new Promise((resolve) => setTimeout(resolve, CONTEXT_DEV_RETRY_DELAY_MS));
          throwIfAborted(abortSignal);
          fallbacks.add("context_dev_retry");
          return await fetchViaContextDev(targetUrl, apiKey, 30_000, abortSignal);
        }
      },
      (r) => usable(r.html),
    );
    if (!usable(result.html)) {
      fallbacks.add("context_dev_failed");
      return null;
    }
    fallbacks.add("context_dev");
    return withBaseUrl(result.html, result.finalUrl, targetUrl);
  } catch (error) {
    if (abortSignal?.aborted) throw new RequestAbortedError();
    fallbacks.add("context_dev_failed");
    console.error("Context.dev fallback failed:", errorMessage(error));
    if (host && errorMessage(error).includes("REQUEST_TIMEOUT")) {
      await bumpLimit(env, timeoutKey, CONTEXT_DEV_HOST_TIMEOUT_LIMIT, CONTEXT_DEV_HOST_TIMEOUT_WINDOW_S);
    }
    return null;
  }
}

async function tryBrowserRendering(
  targetUrl: string,
  env: Env,
  host: string,
  fallbacks: Set<string>,
  abortSignal?: AbortSignal,
  progress?: StreamProgress,
  sessionProfileScope?: string,
  providerApiKeysAllowed: boolean = false,
): Promise<{ html: string; rendered: boolean }> {
  const _progress = progress || (() => {});
  throwIfAborted(abortSignal);
  await _progress("browser", "Rendering with browser");
  try {
    const html = await trackProvider(env, "browser", abortSignal, () => fetchWithBrowser(
      targetUrl,
      env,
      host,
      abortSignal,
      { sessionProfileScope },
    ));
    fallbacks.add("always_browser");
    // A block page from the browser gets the same rescue as a failed render;
    // one that stays a block page fails in convertUrl.
    const challenge = detectChallengePage(html);
    if (challenge && providerApiKeysAllowed) {
      fallbacks.add(`challenge_${challenge}`);
      const rescued = await tryContextDev(targetUrl, env, fallbacks, abortSignal, _progress);
      if (rescued) return { html: rescued, rendered: true };
    }
    return { html, rendered: true };
  } catch (error) {
    if (abortSignal?.aborted) throw new RequestAbortedError();
    const msg = error instanceof Error ? error.message : "";
    const retryToken = extractProxyRetryToken(msg);
    const legacyCookies = extractLegacyProxyRetryCookies(msg);

    // 混合代理路径：浏览器解决了 JS 挑战但数据中心 IP 被屏蔽
    let failure: ConvertError;
    if (retryToken || legacyCookies) {
      try {
        return await tryProxyRetry(
          targetUrl, env, fallbacks, retryToken, legacyCookies, abortSignal, _progress,
        );
      } catch (proxyError) {
        if (!(proxyError instanceof ConvertError)) throw proxyError;
        failure = proxyError;
      }
    } else {
      console.error("Browser rendering failed:", errorMessage(error));
      failure = new ConvertError("Fetch Failed", "Browser rendering failed for this URL.", 502, undefined, false, { code: "target_unreadable" });
    }
    const rescued = providerApiKeysAllowed
      ? await tryContextDev(targetUrl, env, fallbacks, abortSignal, _progress)
      : null;
    if (rescued) return { html: rescued, rendered: true };
    throw failure;
  }
}

// ─── 子函数：代理重试 ────────────────────────────────────────

async function tryProxyRetry(
  targetUrl: string,
  env: Env,
  fallbacks: Set<string>,
  retryToken: string | null,
  legacyCookies: string | null,
  abortSignal?: AbortSignal,
  progress?: StreamProgress,
): Promise<{ html: string; rendered: boolean }> {
  const _progress = progress || (() => {});
  const pooledConfigs = env.PROXY_POOL ? parseProxyPool(env.PROXY_POOL) : [];
  const fallbackProxy = env.PROXY_URL ? parseProxyUrl(env.PROXY_URL) : null;
  if (pooledConfigs.length === 0 && fallbackProxy) {
    pooledConfigs.push(fallbackProxy);
  }
  if (pooledConfigs.length === 0) {
    throw new ConvertError(
      "Fetch Failed",
      "Site requires proxy access. Please configure PROXY_URL or PROXY_POOL.",
      502,
      undefined,
      false,
      { code: "target_blocked" },
    );
  }
  const cookies = retryToken
    ? consumeProxyRetryCookies(retryToken)
    : legacyCookies;
  if (!cookies) {
    throw new ConvertError(
      "Fetch Failed",
      "Proxy retry cookies are unavailable. Please retry the request.",
      502,
      undefined,
      false,
      { code: "temporary_failure" },
    );
  }


  throwIfAborted(abortSignal);
  await _progress("fetch", "Retrying");
  try {
    const headerVariants = [
      {
        name: "desktop",
        headers: {
          "User-Agent": DESKTOP_UA,
          "Accept": "text/html,application/xhtml+xml",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
          "Accept-Encoding": "identity",
          "Cookie": cookies,
        },
      },
      {
        name: "mobile",
        headers: {
          "User-Agent": MOBILE_UA,
          "Accept": "text/html,application/xhtml+xml",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
          "Accept-Encoding": "identity",
          "Cookie": cookies,
        },
      },
    ];

    const usePool = !!(env.PROXY_POOL && pooledConfigs.length > 0);
    if (usePool) {
      const proxyResult = await trackProvider(env, "proxy_pool", abortSignal, () => fetchViaProxyPool(
        targetUrl,
        pooledConfigs,
        headerVariants,
        {
          timeoutMs: 25_000,
          signal: abortSignal,
          acceptResult: (candidate) =>
            candidate.status >= 200 &&
            candidate.status < 400 &&
            candidate.body.length > 1000 &&
            !isLikelyChallengeHtml(candidate.body, targetUrl),
        },
      ));
      fallbacks.add(`proxy_pool_${proxyResult.proxyIndex + 1}_${proxyResult.variant}`);
      return { html: proxyResult.body, rendered: true };
    } else {
      const proxyResult = await trackProvider(env, "proxy", abortSignal, () => fetchViaProxy(
        targetUrl,
        pooledConfigs[0],
        headerVariants[0].headers,
        25_000,
        abortSignal,
      ), (r) => r.status >= 200 && r.status < 400 && r.body.length > 1000 && !isLikelyChallengeHtml(r.body, targetUrl));
      if (
        proxyResult.status >= 200 &&
        proxyResult.status < 400 &&
        proxyResult.body.length > 1000 &&
        !isLikelyChallengeHtml(proxyResult.body, targetUrl)
      ) {
        fallbacks.add("proxy_retry");
        return { html: proxyResult.body, rendered: true };
      } else {
        throw new Error(
          `Proxy fetch returned ${proxyResult.status}, body ${proxyResult.body.length} bytes`,
        );
      }
    }
  } catch (proxyError) {
    const proxyDetail = errorMessage(proxyError);
    console.error("Proxy fetch failed:", proxyDetail);
    throw new ConvertError(
      "Fetch Failed",
      `Proxy access failed: ${proxyDetail}`,
      502,
      undefined,
      false,
      { code: "target_unreadable" },
    );
  }
}

// ─── 子函数：直接代理获取（anonymous 用户） ──────────────────

async function tryDirectProxyFetch(
  targetUrl: string,
  env: Env,
  fallbacks: Set<string>,
  abortSignal?: AbortSignal,
  progress?: StreamProgress,
  attemptTimeoutMs = 25_000,
  /** Use only the proxies that exit in mainland China (PROXY_POOL_MAINLAND). */
  mainland = false,
): Promise<string | null> {
  const _progress = progress || (() => {});
  const pool = mainland ? env.PROXY_POOL_MAINLAND : env.PROXY_POOL;
  const pooledConfigs = pool ? parseProxyPool(pool) : [];
  const fallbackProxy = !mainland && env.PROXY_URL ? parseProxyUrl(env.PROXY_URL) : null;
  if (pooledConfigs.length === 0 && fallbackProxy) {
    pooledConfigs.push(fallbackProxy);
  }
  if (pooledConfigs.length === 0) {
    return null; // No proxy configured — can't help anonymous users
  }


  throwIfAborted(abortSignal);
  await _progress("fetch", "Fetching page");

  // Build headers matching what the adapter expects
  const isWechat = targetUrl.includes("mp.weixin.qq.com");
  const headers: Record<string, string> = {
    "User-Agent": isWechat ? WECHAT_UA : MOBILE_UA,
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    "Accept-Encoding": "identity",
  };
  if (isWechat) {
    headers["Referer"] = "https://mp.weixin.qq.com/";
  }

  let result: ProxyFetchResult;
  // Attempts the site answered with a bot-wall challenge or 429, which apply to the
  // whole host. A plain 403 or a login form may be one restricted page.
  let refusals = 0;
  try {
    const headerVariants = [
      { name: "mobile", headers },
      {
        name: "desktop",
        headers: { ...headers, "User-Agent": DESKTOP_UA },
      },
    ];

    const proxyResult = await trackProvider(env, mainland ? "proxy_pool_mainland" : "proxy_pool", abortSignal, () => fetchViaProxyPool(
      targetUrl,
      pooledConfigs,
      headerVariants,
      {
        timeoutMs: attemptTimeoutMs,
        signal: abortSignal,
        acceptResult: (candidate) => {
          // 2xx only: the proxy does not follow redirects, and a 3xx body is not the page.
          if (
            candidate.status >= 200 &&
            candidate.status < 300 &&
            candidate.body.length > 1000 &&
            !isLikelyChallengeHtml(candidate.body, targetUrl)
          ) {
            return true;
          }
          // Only a bot wall: isLikelyChallengeHtml also matches one page's login form.
          if (candidate.status === 429 || detectChallengePage(candidate.body)) refusals += 1;
          return false;
        },
      },
    ));
    fallbacks.add(`direct_proxy_${proxyResult.variant}`);
    result = proxyResult;
  } catch (e) {
    console.error("Direct proxy fetch failed:", errorMessage(e));
    // Every attempt reached the site and was turned away. A plain 403, a 404 or
    // a thin page is about this URL, and a proxy error is about the proxy.
    const attempts = (e as Partial<ProxyPoolError>).attempts ?? 0;
    if (attempts > 0 && refusals === attempts) {
      await withTimeout(
        env.CACHE_KV.put(proxyRefusedHostKey(targetUrl, mainland), "1", { expirationTtl: PROXY_REFUSED_HOST_TTL_S }),
        PROXY_REFUSED_KV_TIMEOUT_MS,
        "KV write timed out",
      ).catch(() => {});
    }
    return null;
  }
  // The site said what it sent; a PDF or image must not be decoded as a page.
  const contentType = result.headers["content-type"] || "";
  if (contentType && !/text\/|html|xml/i.test(contentType)) {
    throw new ConvertError(
      "Unsupported Content",
      `This URL returned non-text content (${contentType}). Only HTML and text pages can be converted to Markdown.`,
      415,
      undefined,
      false,
      unsupportedContent(contentType),
    );
  }
  // Text the static path also refuses to convert.
  if (/text\/(css|javascript|csv)/i.test(contentType)) {
    throw new ConvertError(
      "Unsupported Content",
      `This URL returned ${contentType} which cannot be converted to Markdown.`,
      415,
      undefined,
      false,
      unsupportedContent(contentType),
    );
  }
  return result.body;
}

// ─── 子函数：静态获取 ────────────────────────────────────────

interface StaticFetchResult {
  earlyReturn?: ConvertResult;
  finalHtml: string;
  method: ConvertMethod;
  resolvedUrl: string;
  browserRendered: boolean;
  paywallDetected: boolean;
  sourceContentType: string;
}

async function tryStaticFetch(
  targetUrl: string,
  env: Env,
  host: string,
  format: OutputFormat,
  selector: string | undefined,
  forceBrowser: boolean,
  noCache: boolean,
  engine: string | undefined,
  fallbacks: Set<string>,
  browserRendered: boolean,
  paywallDetected: boolean,
  sourceContentType: string,
  resolvedUrl: string,
  method: ConvertMethod,
  progress: StreamProgress,
  abortSignal?: AbortSignal,
  browserAllowed: boolean = true,
  providerApiKeysAllowed: boolean = true,
  sessionProfileScope?: string,
): Promise<StaticFetchResult> {
  let finalHtml = "";

  throwIfAborted(abortSignal);
  await progress("fetch", "Fetching page");
  const isWechat = targetUrl.includes("mp.weixin.qq.com");
  const fetchHeaders: Record<string, string> = {
    Accept: "text/markdown, text/html;q=0.9, */*;q=0.8",
    "User-Agent": isWechat
      ? WECHAT_UA
      : `${host}/1.0 (Markdown Converter)`,
  };
  if (isWechat) {
    fetchHeaders["Accept-Language"] = "zh-CN,zh;q=0.9,en;q=0.8";
    fetchHeaders["Referer"] = "https://mp.weixin.qq.com/";
  }

  applyPaywallHeaders(targetUrl, fetchHeaders);

  let response: Response;
  let cleanupFetchSignal = () => {};
  let fetchSignal: AbortSignal | undefined;
  const mainlandOnly = isLikelyMainlandOnlyHost(targetUrl);
  try {
    const { signal, cleanup } = createTimeoutSignal(
      mainlandOnly ? MAINLAND_FETCH_TIMEOUT : BROWSER_TIMEOUT,
      abortSignal,
    );
    cleanupFetchSignal = cleanup;
    fetchSignal = signal;
    const result = await fetchWithSafeRedirects(targetUrl, {
      headers: fetchHeaders,
      signal,
    });
    response = result.response;
    resolvedUrl = result.finalUrl;
  } catch (e) {
    if (abortSignal?.aborted) throw new RequestAbortedError();
    // The caller did not cancel, so an ended signal means the timeout fired (also mid retry backoff).
    if (mainlandOnly && (isTimeoutLikeError(e) || fetchSignal?.aborted)) {
      // The proxy does not follow redirects, so it asks for the hop that timed out.
      resolvedUrl = (e as { url?: string }).url ?? targetUrl;
      // A mainland host did not answer an address abroad, and the general proxy exits abroad too:
      // only the mainland proxies retry it (none configured: no retry). A redirect target
      // elsewhere keeps the general proxy.
      const viaMainland = isLikelyMainlandOnlyHost(resolvedUrl);
      const deadline = createTimeoutSignal(MAINLAND_PROXY_DEADLINE, abortSignal, mainlandDeadlineReason());
      let viaProxy: string | null;
      try {
        // The anonymous budget check does not watch the signal, so the timeout bounds the wait.
        viaProxy = await withTimeout(
          providerApiKeysAllowed
            ? tryDirectProxyFetch(resolvedUrl, env, fallbacks, deadline.signal, progress, MAINLAND_PROXY_ATTEMPT_TIMEOUT, viaMainland)
            : tryAnonymousProxy(resolvedUrl, env, fallbacks, deadline.signal, progress, MAINLAND_PROXY_ATTEMPT_TIMEOUT, viaMainland),
          // The proxy stops at the deadline; the extra time lets a late answer's stats write finish.
          MAINLAND_PROXY_DEADLINE + STATS_WRITE_ALLOWANCE,
          MAINLAND_PROXY_TIMEOUT_MESSAGE,
        );
      } catch (error) {
        if (abortSignal?.aborted) throw new RequestAbortedError();
        // The deadline, not the caller, ended it (an aborted signal throws RequestAbortedError): a timeout.
        if (!deadline.signal.aborted && errorMessage(error) !== MAINLAND_PROXY_TIMEOUT_MESSAGE) throw error;
        viaProxy = null;
      } finally {
        deadline.cleanup();
      }
      if (abortSignal?.aborted) throw new RequestAbortedError();
      if (viaProxy) {
        let recoveredHtml = viaProxy;
        let recoveredMethod: ConvertMethod = "proxy+readability+turndown";
        // The proxy runs no scripts. A forced or needed render still goes to the browser,
        // which sometimes reaches these sites; the proxy page stays if it does not.
        if (browserAllowed && (forceBrowser || needsBrowserRendering(viaProxy, resolvedUrl) || detectChallengePage(viaProxy))) {
          await progress("browser", "Rendering with browser");
          // Only the render sees the deadline; trackProvider keeps the caller's signal, so an expiry counts as a failure.
          // Launch and page setup ignore the signal, so the timeout bounds the wait and the signal stops what is left.
          const renderDeadline = createTimeoutSignal(MAINLAND_RENDER_DEADLINE, abortSignal);
          // The browser's datacenter address can get a bot wall, a soft 404 or a blank page where
          // the proxy got the page; it replaces the proxy page only with at least as much text.
          let usable = false;
          // Compared the way the page is finally converted: same selector, full length (no billing cap).
          const bodyChars = (markdown: string) => markdownBodyChars(markdown, Number.POSITIVE_INFINITY);
          const isUsableRender = (html: string) => {
            if (detectChallengePage(html)) return false;
            const { markdown, title } = htmlToMarkdown(html, resolvedUrl, selector);
            // A denial title is how convertUrl spots a block page the HTML rules missed.
            if (!selector && isDenialHeading(title)) return false;
            const chars = bodyChars(markdown);
            // A selector the proxy page lacks (built by scripts) would compare its whole page: no baseline then.
            const proxyChars = selector && !selectorMatches(viaProxy, selector)
              ? 0
              : bodyChars(htmlToMarkdown(viaProxy, resolvedUrl, selector).markdown);
            return chars > 0 && chars >= proxyChars
              && !isGovEmptyShell(targetUrl, resolvedUrl, markdown, title);
          };
          try {
            // The recovered URL, so the HTML and the URL its links resolve against match.
            const rendered = await trackProvider(env, "browser", abortSignal, () => withTimeout(
              fetchWithBrowser(resolvedUrl, env, host, renderDeadline.signal, { sessionProfileScope }),
              MAINLAND_RENDER_DEADLINE,
              "Browser render deadline exceeded",
            ), (html) => (usable = isUsableRender(html)));
            if (usable) {
              recoveredHtml = rendered;
              recoveredMethod = "browser+readability+turndown";
              browserRendered = true;
              fallbacks.add(forceBrowser ? "browser_forced" : "browser_auto");
            }
          } catch (error) {
            if (abortSignal?.aborted) throw new RequestAbortedError();
            console.error("Browser rendering failed, using proxy HTML:", errorMessage(error));
          } finally {
            renderDeadline.cleanup();
          }
        }
        return {
          finalHtml: recoveredHtml,
          method: recoveredMethod,
          resolvedUrl,
          browserRendered,
          paywallDetected,
          sourceContentType,
        };
      }
      // Still a timeout, even when it fired mid retry backoff. The mainland explanation fits only a mainland host.
      throw viaMainland
        ? new ConvertError("Fetch Timeout", MAINLAND_TIMEOUT_MESSAGE, 504, undefined, false, { code: "target_timeout", publicMessage: MAINLAND_TIMEOUT_MESSAGE })
        : fetchTimeoutError();
    }
    throw asFetchConvertError(e);
  } finally {
    cleanupFetchSignal();
  }

  if (isWechat && isWechatVerificationUrl(resolvedUrl)) {
    throw new ConvertError(
      "Fetch Failed",
      "WeChat returned an environment verification page instead of the article content.",
      502,
      undefined,
      false,
      WECHAT_VERIFICATION,
    );
  }

  const staticFailed = !response.ok;

  // A Substack publication on its own domain cannot be recognised from the
  // URL, but its blocked page still carries x-served-by: Substack. The post
  // API on that domain usually answers, and the adapter retries its 429s
  // through the proxy.
  if (staticFailed && !forceBrowser && BLOCKED_STATUSES.includes(response.status)
    && response.headers.get("x-served-by") === "Substack") {
    const substackHtml = await substackAdapter.fetchDirect!(resolvedUrl, env).catch(() => null);
    if (substackHtml) {
      finalHtml = substackHtml;
      fallbacks.add("substack_api");
    }
  }

  // Medium challenges every page; its RSS feed still has recent free posts.
  // Before the paywall archives, which cost ~10s and fail for Medium.
  if (staticFailed && !forceBrowser && !finalHtml && BLOCKED_STATUSES.includes(response.status)) {
    const mediumHtml = await tryMediumFeed(resolvedUrl, env, fallbacks, abortSignal, progress, providerApiKeysAllowed)
      ?? await tryFreedium(resolvedUrl, env, fallbacks, abortSignal, progress);
    if (mediumHtml) finalHtml = mediumHtml;
  }

  if (staticFailed && !forceBrowser && !finalHtml) {
    if (getPaywallRule(resolvedUrl)) {
      paywallDetected = true;
      const waybackHtml = await trackProvider(env, "wayback", abortSignal, () => fetchWaybackSnapshot(resolvedUrl, abortSignal), (html) => Boolean(html));
      if (waybackHtml && waybackHtml.length > 1000) {
        finalHtml = waybackHtml;
        fallbacks.add("wayback_pre_fetch");
      } else {
        const archiveHtml = await trackProvider(env, "archive_today", abortSignal, () => fetchArchiveToday(resolvedUrl, abortSignal), (html) => Boolean(html));
        if (archiveHtml && archiveHtml.length > 1000) {
          finalHtml = archiveHtml;
          fallbacks.add("archive_pre_fetch");
        } else {
          throw originStatusError(response);
        }
      }
    } else {
      const blocked = BLOCKED_STATUSES.includes(response.status);
      let rescued: string | null = null;
      // Anonymous callers never have a browser allowance; their daily cap applies instead.
      const rendered = response.status === 403 && (browserAllowed || !providerApiKeysAllowed)
        ? await tryQuickRender(resolvedUrl, env, fallbacks, abortSignal, progress, !providerApiKeysAllowed)
        : null;
      if (rendered) {
        rescued = rendered.html;
        // The browser followed any redirect, so links resolve against where it ended.
        resolvedUrl = rendered.finalUrl;
      } else if (blocked && providerApiKeysAllowed) {
        rescued = await tryContextDev(resolvedUrl, env, fallbacks, abortSignal, progress);
      } else if (!providerApiKeysAllowed && ANON_PROXY_STATUSES.includes(response.status)) {
        rescued = await tryAnonymousProxy(resolvedUrl, env, fallbacks, abortSignal, progress);
      }
      if (!rescued && blocked && providerApiKeysAllowed && !selector && !isWechat && !resolvedUrl.includes("mp.weixin.qq.com")) {
        // Firecrawl reaches some blocked sites Context.dev cannot (Home Depot). Its Markdown skips our
        // parse: no selector, and no WeChat image proxying, so those requests cannot use it.
        const earlyReturn = await tryFirecrawlRescue(
          targetUrl, resolvedUrl, env, format, selector, noCache, engine, fallbacks, abortSignal,
        );
        if (earlyReturn) {
          return {
            earlyReturn,
            finalHtml: "",
            method: earlyReturn.method,
            resolvedUrl,
            browserRendered,
            paywallDetected,
            sourceContentType: earlyReturn.sourceContentType,
          };
        }
      }
      if (!rescued) {
        // Anonymous callers are told an API key opens more pages (see public-error.ts).
        throw originStatusError(response);
      }
      finalHtml = rescued;
      method = rendered ? "browser+readability+turndown" : "proxy+readability+turndown";
      // Quick renders and Context.dev use a browser; the proxy fetch does not.
      browserRendered = Boolean(rendered) || providerApiKeysAllowed;
    }
  }

  if (staticFailed && !finalHtml) {
    if (!browserAllowed) {
      throw new ConvertError(
        "Fetch Failed",
        `Could not fetch this URL with basic methods. An API key is required for browser-rendered pages. Status: ${response.status}`,
        502,
        undefined,
        false,
        { originStatus: response.status },
      );
    }
    // forceBrowser 为 true — 直接进入浏览器渲染
    throwIfAborted(abortSignal);
    await progress("browser", "Rendering with browser");
    try {
      finalHtml = await trackProvider(env, "browser", abortSignal, () => fetchWithBrowser(
        targetUrl,
        env,
        host,
        abortSignal,
        { sessionProfileScope },
      ));
      method = "browser+readability+turndown";
      browserRendered = true;
      fallbacks.add("browser_after_static_failure");
      // The browser can be denied too (Akamai answers it with its block page):
      // try Context.dev as when rendering fails. A page that stays a denial fails in convertUrl.
      const challenge = detectChallengePage(finalHtml);
      if (challenge && providerApiKeysAllowed) {
        fallbacks.add(`challenge_${challenge}`);
        const rescued = await tryContextDev(targetUrl, env, fallbacks, abortSignal, progress);
        if (rescued) {
          finalHtml = rescued;
          method = "proxy+readability+turndown";
        }
      }
    } catch (error) {
      if (abortSignal?.aborted) throw new RequestAbortedError();
      console.error("Browser fallback failed:", errorMessage(error));
      const rescued = providerApiKeysAllowed
        ? await tryContextDev(targetUrl, env, fallbacks, abortSignal, progress)
        : null;
      if (!rescued) {
        throw new ConvertError(
          "Fetch Failed",
          `Static fetch returned ${response.status} and browser rendering also failed.`,
          502,
          undefined,
          false,
          { originStatus: response.status },
        );
      }
      finalHtml = rescued;
      method = "proxy+readability+turndown";
      browserRendered = true;
    }
  } else if (!staticFailed) {
    // Only parse the response body when the fetch actually succeeded. If the
    // origin failed (e.g. 403) but an archive snapshot was recovered above,
    // finalHtml already holds that snapshot — parsing the failed response here
    // would overwrite it and return the block page as a 200 success.
    // 4. 验证内容类型
    throwIfAborted(abortSignal);
    await progress("analyze", "Analyzing content");
    const contentType = response.headers.get("Content-Type") || "";
    sourceContentType = contentType || "text/html";
    const isTextContent = contentType.includes("text/html") ||
      contentType.includes("application/xhtml") ||
      contentType.includes("text/markdown") ||
      contentType.includes("text/plain");
    if (!isTextContent && !contentType.includes("text/")) {
      const externalResult = await tryExternalMarkdownEarlyReturn(
        resolvedUrl,
        env,
        format,
        selector,
        noCache,
        engine,
        fallbacks,
        abortSignal,
        providerApiKeysAllowed,
      );
      if (externalResult) {
        return {
          earlyReturn: externalResult,
          finalHtml: "",
          method: externalResult.method,
          resolvedUrl,
          browserRendered,
          paywallDetected,
          sourceContentType: externalResult.sourceContentType,
        };
      }
      throw new ConvertError(
        "Unsupported Content",
        `This URL returned non-text content (${contentType}). Only HTML and text pages can be converted to Markdown.`,
        415,
        undefined,
        false,
        unsupportedContent(contentType),
      );
    }
    if (
      contentType.includes("text/css") ||
      contentType.includes("text/javascript") ||
      contentType.includes("text/csv")
    ) {
      throw new ConvertError(
        "Unsupported Content",
        `This URL returned ${contentType} which cannot be converted to Markdown.`,
        415,
        undefined,
        false,
        unsupportedContent(contentType),
      );
    }

    // 5. 大小检查
    const contentLength = parseInt(response.headers.get("Content-Length") || "0", 10);
    if (contentLength > MAX_RESPONSE_BYTES) {
      throw new ConvertError("Content Too Large", "The target page exceeds the 5 MB size limit.", 413, undefined, false, { code: "content_too_large" });
    }

    let body = "";
    try {
      body = await readTextWithLimit(
        response,
        MAX_RESPONSE_BYTES,
        "The target page exceeds the 5 MB size limit.",
        abortSignal,
      );
    } catch (e) {
      if (e instanceof BodyTooLargeError) {
        throw new ConvertError("Content Too Large", e.message, 413, undefined, false, { code: "content_too_large" });
      }
      throw e;
    }

    const tokenCount = response.headers.get("x-markdown-tokens") || "";
    const isMarkdown = contentType.includes("text/markdown");
    const isWechatVerification = isWechat && isWechatVerificationHtml(body);
    if (isWechatVerification && !browserAllowed) {
      throw new ConvertError(
        "Fetch Failed",
        "WeChat returned an environment verification page instead of the article content.",
        502,
        undefined,
        false,
        WECHAT_VERIFICATION,
      );
    }

    // 6. 原生 markdown
    if (isMarkdown) {
      const nativeOutput = formatOutput(body, format, resolvedUrl, "", "native");

      if (!noCache) {
        throwIfAborted(abortSignal);
        await setCache(
          env, targetUrl, format,
          { content: nativeOutput, method: "native", title: "", sourceContentType, bodyChars: markdownBodyChars(body) },
          selector, undefined, engine,
        );
      }

      return {
        earlyReturn: {
          content: nativeOutput,
          title: "",
          method: "native",
          tokenCount,
          bodyChars: markdownBodyChars(body),
          sourceContentType,
          cached: false,
          diagnostics: {
            cacheHit: false,
            browserRendered,
            paywallDetected,
            fallbacks: [...fallbacks],
          },
        },
        finalHtml: "",
        method,
        resolvedUrl,
        browserRendered,
        paywallDetected,
        sourceContentType,
      };
    }

    // 7. 检查是否需要浏览器渲染
    finalHtml = body;
    if (
      browserAllowed &&
      (forceBrowser || isWechatVerification || needsBrowserRendering(body, resolvedUrl) || detectChallengePage(body))
    ) {
      throwIfAborted(abortSignal);
      await progress("browser", "Rendering with browser");
      try {
        finalHtml = await trackProvider(env, "browser", abortSignal, () => fetchWithBrowser(
          targetUrl,
          env,
          host,
          abortSignal,
          { sessionProfileScope },
        ));
        method = "browser+readability+turndown";
        browserRendered = true;
        fallbacks.add(forceBrowser ? "browser_forced" : "browser_auto");
      } catch (e) {
        if (isWechatVerification) {
          throw new ConvertError(
            "Fetch Failed",
            "WeChat returned an environment verification page and browser rendering failed.",
            502,
            undefined,
            false,
            WECHAT_VERIFICATION,
          );
        }
        console.error("Browser rendering failed, using static HTML:", e instanceof Error ? e.message : e);
      }
    }

    // A bot wall that answered 200 (Imperva often does): retry it the way a
    // blocked status is retried. A page that stays a challenge fails below.
    const challenge = isWechat ? null : detectChallengePage(finalHtml);
    if (challenge) {
      fallbacks.add(`challenge_${challenge}`);
      // Context.dev is a browser, charged as one: only within the caller's browser allowance.
      const rescued = !providerApiKeysAllowed
        ? await tryAnonymousProxy(resolvedUrl, env, fallbacks, abortSignal, progress)
        : browserAllowed
          ? await tryContextDev(resolvedUrl, env, fallbacks, abortSignal, progress)
          : null;
      if (rescued) {
        finalHtml = rescued;
        method = "proxy+readability+turndown";
        // Context.dev renders in a browser; the proxy fetch does not.
        browserRendered = providerApiKeysAllowed;
      }
    }
  }

  return { finalHtml, method, resolvedUrl, browserRendered, paywallDetected, sourceContentType };
}

// ─── 带指标的转换包装函数 ────────────────────────────────────

export async function convertUrlWithMetrics(
  ...args: Parameters<typeof convertUrl>
): Promise<ConvertResult> {
  const startedAt = Date.now();
  try {
    return await convertUrl(...args);
  } finally {
    recordConversionLatency(Math.max(0, Date.now() - startedAt));
  }
}
