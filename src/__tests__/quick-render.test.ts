import { afterEach, describe, expect, it, vi } from "vitest";
import { createMockEnv, mockCtx } from "./test-helpers";

vi.mock("cloudflare:sockets", () => ({ connect: vi.fn() }));

import worker from "../index";
import { fetchViaQuickRender, renderEngines } from "../quick-render";
import { unhealthyPaths } from "../observability/provider-attempts";

const ARTICLE = `<html><head><title>Alkanes</title></head><body><article><h1>Alkanes</h1><p>RENDERED-BODY ${"Alkanes are saturated hydrocarbons. ".repeat(60)}</p><a href="/next">Next page</a></article></body></html>`;
const WALL = "<html><head><title>Just a moment...</title></head><body>Just a moment...</body></html>";

function answer(html: string, status = 200, finalUrl?: string): Response {
  return Response.json({ success: true, result: html, meta: { status, finalUrl } });
}

function setup(quickAction: (...args: any[]) => Promise<Response>, extra: Record<string, unknown> = {}) {
  const action = vi.fn(quickAction);
  const { env } = createMockEnv({ MYBROWSER: { quickAction: action } as unknown as Fetcher, ...extra });
  const origin = vi.fn(async (input: RequestInfo | URL) => String(input).startsWith("https://api.context.dev/")
    ? Response.json({ html: { success: true, data: ARTICLE.replace("RENDERED-BODY", "CONTEXT-DEV-BODY") } })
    : new Response("<html>blocked</html>", { status: 403, statusText: "Forbidden", headers: { "Content-Type": "text/html" } }));
  vi.stubGlobal("fetch", origin);
  const get = (url: string, headers: Record<string, string> = {}) => worker.fetch(
    new Request(`https://md.example.com/${url}?raw=true`, { headers: { Accept: "text/markdown", ...headers } }), env, mockCtx(),
  );
  const contextDevCalls = () => origin.mock.calls.filter((c) => String(c[0]).startsWith("https://api.context.dev/")).length;
  return { action, env, get, contextDevCalls };
}

const engineOf = (call: any[]) => call[1].browser ?? "chromium";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("quick render on 403", () => {
  it("serves an anonymous 403 from Kitesurf without starting Chromium", async () => {
    const { action, get } = setup(async () => answer(ARTICLE, 200, "https://shop.example.net/a"));
    const res = await get("https://www.example.com/a");
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).toContain("RENDERED-BODY");
    // Relative links resolve against the page the browser ended on.
    expect(body).not.toContain("https://www.example.com/next");
    expect(action.mock.calls.map(engineOf)).toEqual(["kitesurf"]);
  });

  it("accepts an article whose scripts load a captcha for a form", async () => {
    const page = ARTICLE.replace("</head>", '<script src="https://www.google.com/recaptcha/api.js"></script><script>var login_type = "captcha";</script></head>');
    const { action, get } = setup(async () => answer(page));
    const res = await get("https://www.example.com/captcha-form");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("RENDERED-BODY");
    expect(action).toHaveBeenCalledTimes(1);
  });

  it("falls through to Chromium when Kitesurf gets a bot wall, an error status or a loader", async () => {
    for (const [i, first] of [answer(WALL, 403), answer(ARTICLE, 403), answer("<html><body>One moment, please...</body></html>"), new Response("{}", { status: 422 })].entries()) {
      const { action, get } = setup(async (_name, options) => options.browser === "kitesurf" ? first : answer(ARTICLE));
      const res = await get(`https://www.example.com/b${i}`);
      expect(res.status).toBe(200);
      expect(action.mock.calls.map(engineOf)).toEqual(["kitesurf", "chromium"]);
    }
  });

  it("keeps the 403 error when both engines are refused, and skips that host afterwards", async () => {
    const { action, env, get } = setup(async () => answer(WALL, 403));
    const store = new Map<string, string>();
    vi.spyOn(env.CACHE_KV, "get").mockImplementation((async (key: string) => store.get(key) ?? null) as never);
    vi.spyOn(env.CACHE_KV, "put").mockImplementation((async (key: string, value: string) => { store.set(key, value); }) as never);
    expect((await get("https://www.example.com/c")).status).toBe(502);
    expect((await get("https://www.example.com/d")).status).toBe(502);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("does not remember a host for one missing page, and rejects a login redirect", async () => {
    const { action, env, get } = setup(async (_name, options) => options.url.endsWith("/gone")
      ? answer(ARTICLE, 404)
      : answer(ARTICLE, 200, "https://www.example.com/login?next=%2Fk"));
    const put = vi.spyOn(env.CACHE_KV, "put");
    expect((await get("https://www.example.com/gone")).status).toBe(502);
    expect((await get("https://www.example.com/k")).status).toBe(502);
    expect(action).toHaveBeenCalledTimes(4);
    expect(put.mock.calls.map((c) => String(c[0])).filter((key) => key.startsWith("quick-render-refused:"))).toEqual([]);
  });

  it("holds the anonymous cap when D1 is down or the day's budget is spent", async () => {
    for (const [i, first] of [async () => { throw new Error("D1 down"); }, async () => ({ count: 201, expires_at: "2099-01-01T00:00:00.000Z" })].entries()) {
      const stmt: any = { bind: () => stmt, first, run: async () => ({ meta: {} }), all: async () => ({ results: [] }) };
      const { action, get } = setup(async () => answer(ARTICLE), { AUTH_DB: { prepare: () => stmt, batch: async () => [] } });
      await get(`https://www.example.com/capped${i}`);
      expect(action).not.toHaveBeenCalled();
    }
  });

  it("does not remember a host after an engine error", async () => {
    const { action, env, get } = setup(async () => { throw new Error("binding down"); });
    const put = vi.spyOn(env.CACHE_KV, "put");
    await get("https://www.example.com/e");
    await get("https://www.example.com/f");
    expect(action).toHaveBeenCalledTimes(4);
    expect(put.mock.calls.map((c) => String(c[0])).filter((key) => key.startsWith("quick-render-refused:"))).toEqual([]);
  });

  it("saves the Context.dev call for a signed-in 403, and still uses it when rendering fails", async () => {
    const extra = { API_TOKEN: "test-token", CONTEXT_DEV_API_KEY: "ctxt_secret_test" };
    const auth = { Authorization: "Bearer test-token" };
    const saved = setup(async () => answer(ARTICLE), extra);
    expect(await (await saved.get("https://www.example.com/g", auth)).text()).toContain("RENDERED-BODY");
    expect(saved.contextDevCalls()).toBe(0);
    const refused = setup(async () => answer(WALL, 403), extra);
    expect(await (await refused.get("https://www.example.com/h", auth)).text()).toContain("CONTEXT-DEV-BODY");
    expect(refused.contextDevCalls()).toBe(1);
  });

  it("skips PDFs, and does nothing when turned off", async () => {
    const pdf = setup(async () => answer(ARTICLE));
    await pdf.get("https://www.example.com/paper.pdf");
    expect(pdf.action).not.toHaveBeenCalled();
    const off = setup(async () => answer(ARTICLE), { QUICK_RENDER_ENGINES: "off" });
    expect((await off.get("https://www.example.com/i")).status).toBe(502);
    expect(off.action).not.toHaveBeenCalled();
  });
});

describe("Zhihu", () => {
  it("never calls Context.dev for www.zhihu.com, but does for zhuanlan", async () => {
    const { get, contextDevCalls } = setup(async () => answer(WALL, 403), { CONTEXT_DEV_API_KEY: "ctxt_secret_test" });
    await get("https://www.zhihu.com/question/1/answer/2");
    expect(contextDevCalls()).toBe(0);
    await get("https://zhuanlan.zhihu.com/p/1");
    expect(contextDevCalls()).toBe(1);
  });
});

describe("quick render helpers", () => {
  it("reads the engine list, ignoring an unusable binding", () => {
    const { env } = createMockEnv();
    expect(renderEngines(env)).toEqual([]);
    const usable = (value?: string) => renderEngines({ ...env, MYBROWSER: { quickAction() {} } as any, QUICK_RENDER_ENGINES: value });
    expect(usable()).toEqual(["kitesurf", "chromium"]);
    expect(usable("chromium")).toEqual(["chromium"]);
    expect(usable("off")).toEqual([]);
    expect(usable("")).toEqual([]);
  });

  it("rejects a render that ended on a private address or ran out of time", async () => {
    const { env } = setup(async () => answer(ARTICLE, 200, "http://127.0.0.1/"));
    await expect(fetchViaQuickRender(env, "https://example.com/", "kitesurf", 14_000)).rejects.toThrow("blocked address");
    const slow = setup(() => new Promise(() => {}));
    await expect(fetchViaQuickRender(slow.env, "https://example.com/", "kitesurf", 20)).rejects.toThrow("timed out");
  });

  it("alerts on a rescue engine only when nearly every call fails", () => {
    const row = (path: string, failures: number) => ({ path, attempts: 100, failures, lastError: "", lastFailureAt: "" });
    expect(unhealthyPaths([row("kitesurf", 70), row("chromium_quick", 99), row("browser", 70)]).map((r) => r.path))
      .toEqual(["chromium_quick", "browser"]);
  });
});
