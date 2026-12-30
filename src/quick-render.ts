import { MAX_RESPONSE_BYTES } from "./config";
import type { Env } from "./types";
import { isSafeUrl } from "./security";
import { readBodyWithLimit } from "./handlers/convert";
import { withTimeout } from "./utils";

/**
 * One-shot page renders through Browser Run Quick Actions on the MYBROWSER
 * binding. Kitesurf is Cloudflare's light engine on Workers; Chromium is the
 * default one, billed per browser hour.
 */
export type RenderEngine = "kitesurf" | "chromium";

const ENGINES: readonly RenderEngine[] = ["kitesurf", "chromium"];
/** Navigation limit, and how much longer the call itself may take to start and answer. */
const NAVIGATION_TIMEOUT_MS = 12_000;
const CALL_OVERHEAD_MS = 2_000;
/** The page arrives JSON-escaped, so its envelope may be larger than the page limit. */
const MAX_ENVELOPE_BYTES = MAX_RESPONSE_BYTES * 2;

interface QuickActionBinding {
  quickAction(action: "content", options: Record<string, unknown>): Promise<Response>;
}

export interface QuickRenderResult {
  html: string;
  /** The page's own HTTP status, not the Quick Action's. */
  status: number;
  finalUrl: string;
}

/**
 * Engines to try, in order, from QUICK_RENDER_ENGINES ("kitesurf,chromium").
 * Unset means both; any value naming neither, such as "off", turns the step off.
 */
export function renderEngines(env: Env): RenderEngine[] {
  if (typeof (env.MYBROWSER as unknown as Partial<QuickActionBinding> | undefined)?.quickAction !== "function") return [];
  if (env.QUICK_RENDER_ENGINES === undefined) return [...ENGINES];
  const names = env.QUICK_RENDER_ENGINES.split(",").map((name) => name.trim().toLowerCase());
  return ENGINES.filter((engine) => names.includes(engine));
}

export async function fetchViaQuickRender(
  env: Env,
  targetUrl: string,
  engine: RenderEngine,
  budgetMs: number,
): Promise<QuickRenderResult> {
  const callTimeout = Math.min(NAVIGATION_TIMEOUT_MS + CALL_OVERHEAD_MS, budgetMs);
  const run = async (): Promise<QuickRenderResult> => {
    const response = await (env.MYBROWSER as unknown as QuickActionBinding).quickAction("content", {
      url: targetUrl,
      gotoOptions: { waitUntil: "networkidle2", timeout: Math.max(1_000, callTimeout - CALL_OVERHEAD_MS) },
      ...(engine === "kitesurf" ? { browser: "kitesurf" } : {}),
    });
    const text = new TextDecoder().decode(
      await readBodyWithLimit(response.body, MAX_ENVELOPE_BYTES, "Rendered page too large"),
    );
    if (!response.ok) {
      throw new Error(`${engine} render returned HTTP ${response.status}: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
    }
    const json = JSON.parse(text) as {
      success?: boolean;
      result?: unknown;
      meta?: { status?: number; finalUrl?: string };
    };
    if (json.success === false || typeof json.result !== "string") {
      throw new Error(`${engine} render returned no HTML`);
    }
    if (json.result.length > MAX_RESPONSE_BYTES) throw new Error("Rendered page too large");
    const finalUrl = json.meta?.finalUrl || targetUrl;
    if (!isSafeUrl(finalUrl)) throw new Error(`${engine} render ended on a blocked address`);
    return { html: json.result, status: json.meta?.status ?? 200, finalUrl };
  };
  return withTimeout(run(), callTimeout, `${engine} render timed out`);
}
