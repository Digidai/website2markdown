import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({ connect: vi.fn() }));

import { withBaseUrl } from "../base-url";
import { runBestFirstDeepCrawl, runBfsDeepCrawl } from "../deepcrawl/bfs";
import { htmlToMarkdown } from "../converter";
import { isLikelyChallengeHtml } from "../handlers/convert";

const PAGE = "https://example.com/docs/guide";
const links = '<p><a href="/a">root</a> <a href="b">sibling</a> <a href="//cdn.example.net/c">cdn</a> <a href="?q=1">query</a> <a href="#part">part</a> <a href="mailto:x@example.com">mail</a> <a href="https://other.example/d">full</a> <img alt="logo" src="../img/logo.png"> <img alt="dot" src="data:image/gif;base64,R0lGOD"></p>';
const prose = "<p>A long paragraph of ordinary prose, with commas, so that the article extractor keeps this part of the page.</p>".repeat(10);

describe("absolute links in Markdown", () => {
  for (const [name, html, selector] of [
    ["article extraction", `<html><head><title>T</title></head><body><article>${prose}${links}</article></body></html>`, undefined],
    ["a selector", `<html><head></head><body><div id="x">${links}</div></body></html>`, "#x"],
  ] as const) {
    it(`resolves relative addresses with ${name}`, () => {
      const { markdown, contentHtml, baseUrl } = htmlToMarkdown(html, PAGE, selector);
      expect(markdown).toContain("[root](https://example.com/a)");
      expect(markdown).toContain("[sibling](https://example.com/docs/b)");
      expect(markdown).toContain("[cdn](https://cdn.example.net/c)");
      expect(markdown).toContain("[query](https://example.com/docs/guide?q=1)");
      expect(markdown).toContain("[part](#part)");
      expect(markdown).toContain("[mail](mailto:x@example.com)");
      expect(markdown).toContain("[full](https://other.example/d)");
      expect(markdown).toContain("![logo](https://example.com/img/logo.png)");
      expect(markdown).toContain("![dot](data:image/gif;base64,R0lGOD)");
      expect(contentHtml).toContain('href="/a"');
      expect(baseUrl).toBe(PAGE);
    });
  }

  it("resolves against the page's own <base>, relative or not", () => {
    const page = (base: string) => `<html><head>${base}</head><body><div id="x"><a href="b">b</a></div></body></html>`;
    expect(htmlToMarkdown(page('<base href="/app/">'), PAGE, "#x").markdown).toContain("(https://example.com/app/b)");
    expect(htmlToMarkdown(page('<base href="https://cdn.example.net/v2/">'), PAGE, "#x").markdown).toContain("(https://cdn.example.net/v2/b)");
    expect(htmlToMarkdown(page('<base target="_blank">'), PAGE, "#x").markdown).toContain("(https://example.com/docs/b)");
    expect(htmlToMarkdown(page('<base href="javascript:0">'), PAGE, "#x").markdown).toContain("(https://example.com/docs/b)");
  });

  it("leaves links alone when the page's address is unknown or the link is not an address", () => {
    expect(htmlToMarkdown('<div><a href="/a">a</a></div>', "", "div").markdown).toContain("[a](/a)");
    expect(htmlToMarkdown('<div><a href="//">a</a></div>', PAGE, "div").markdown).toContain("[a](//)");
  });
});

describe("absolute links and page length", () => {
  it("reports the length with links as the page wrote them", () => {
    const html = `<div>Loading results ${'<a href="p">p</a> '.repeat(18)}<a href="q"><svg></svg></a><table><tr><td><a href="r">r</a></td></tr></table><pre data-lang="js"><code><a href="s">s</a></code></pre><pre><code><a href="t">t</a></code></pre><pre><a href="u">u</a></pre></div>`;
    const relative = htmlToMarkdown(html, "", "div");
    const absolute = htmlToMarkdown(html, "https://example.com/2026/12/a-long-directory/story", "div");
    expect(absolute.markdown.length).toBeGreaterThan(relative.markdown.length + 500);
    expect(absolute.sourceLength).toBe(relative.markdown.length);
  });

  it("encodes parentheses that would end a link target", () => {
    expect(htmlToMarkdown('<div><img alt="p" src="p.jpg"></div>', "https://example.com/a)/b", "div").markdown)
      .toContain("![p](https://example.com/a%29/p.jpg)");
  });
});

describe("withBaseUrl", () => {
  const page = (head: string) => `<html><head>${head}</head><body><div id="x"><a href="next">n</a></div></body></html>`;
  const link = (html: string) => htmlToMarkdown(html, PAGE, "#x").markdown;

  it("resolves links against where the page ended up", () => {
    expect(link(withBaseUrl(page(""), "https://other.example/v2/story", PAGE))).toContain("(https://other.example/v2/next)");
    expect(link(withBaseUrl(page('<base href="/app/">'), "https://other.example/v2/story", PAGE))).toContain("(https://other.example/app/next)");
    expect(link(withBaseUrl(page('<!-- <base href="/old/"> --><script>var t = \'<base href="/js/">\'</script>'), "https://other.example/v2/story", PAGE))).toContain("(https://other.example/v2/next)");
    expect(link(withBaseUrl('<div id="x"><a href="next">n</a></div>', "https://other.example/v2/?a=1&b=2", PAGE))).toContain("(https://other.example/v2/next)");
  });

  it("changes nothing without a redirect or a usable address", () => {
    for (const final of [undefined, PAGE, `${PAGE}#top`, "about:blank", "not a url"]) expect(withBaseUrl(page(""), final, PAGE)).toBe(page(""));
  });
});

describe("deep crawl links", () => {
  for (const [name, run] of [["BFS", runBfsDeepCrawl], ["best-first", runBestFirstDeepCrawl]] as const) {
    it(`${name} follows links against the page's base address`, async () => {
      const seen: string[] = [];
      await run(PAGE, async (url: string) => {
        seen.push(url);
        return { url, html: '<a href="next">n</a>', baseUrl: "https://example.com/assets/" };
      }, { maxDepth: 1, maxPages: 2 } as any);
      expect(seen).toEqual([PAGE, "https://example.com/assets/next"]);
    });
  }
});

describe("isLikelyChallengeHtml", () => {
  const article = (head: string) => `<html><head><title>Quarterly results</title>${head}</head><body><article>${prose}</article></body></html>`;

  it("keeps a page whose scripts or forms mention a captcha or login type", () => {
    for (const head of [
      '<script src="https://www.google.com/recaptcha/api.js"></script>',
      '<script>var cfg = { login_type: "sso", verify: "captcha" }</script>',
      '<script src="/qrcode_login.js"></script>',
    ]) expect(isLikelyChallengeHtml(article(head), "https://example.com/a")).toBe(false);
  });

  it("still rejects verification and login pages with little text", () => {
    for (const body of [
      "<title>百度安全验证</title><p>网络不给力，请稍后重试</p>",
      "<title>知乎</title><p>请完成安全验证后继续访问</p>",
      '<title>微博</title><script src="https://passport.weibo.com/visitor.js"></script>',
      '<title>Login</title><script>var login_type = "qr"</script><p>Scan to sign in</p>',
    ]) expect(isLikelyChallengeHtml(`<html><head>${body}</head></html>`, "https://example.com/a")).toBe(true);
  });

  it("counts only text a reader sees, and visible wording rather than a title about verification", () => {
    const url = "https://example.com/a";
    const wall = (head: string, body: string) => `<html><head>${head}</head><body>${body}</body></html>`;
    expect(isLikelyChallengeHtml(wall("", `<script src="/qrcode_login.js"></script><p>请扫码登录</p><div hidden>${"隐私条款".repeat(300)}</div>`), url)).toBe(true);
    expect(isLikelyChallengeHtml(wall("<title>Login</title>", '<form id="captcha"><p>Please solve the CAPTCHA to continue.</p><img src="/captcha.png"></form>'), url)).toBe(true);
    expect(isLikelyChallengeHtml(wall("<title>Just a moment...</title>", "<p>Checking your browser before accessing example.com.</p><footer>Performance &amp; security by Cloudflare</footer>"), url)).toBe(true);
    for (const notice of ["Please verify you are human to continue.", "Confirm that you’re not a robot", "Complete the reCAPTCHA to go on"]) {
      expect(isLikelyChallengeHtml(wall('<script src="https://www.google.com/recaptcha/api.js"></script>', `<p>${notice}</p><div class="g-recaptcha"></div>`), url)).toBe(true);
    }
    expect(isLikelyChallengeHtml(wall("<title>身份验证指南</title>", "<p>如何配置双因素认证。</p>"), url)).toBe(false);
    expect(isLikelyChallengeHtml(wall("<title>Contact</title>", "<p>Call us on weekdays. This site is protected by reCAPTCHA.</p>"), url)).toBe(false);
  });

  it("applies the WeChat rule by host, not by any mention of it", () => {
    const html = article('<script src="/captcha.js"></script>');
    expect(isLikelyChallengeHtml(html, "https://example.com/a?from=mp.weixin.qq.com")).toBe(false);
    expect(isLikelyChallengeHtml(html, "https://MP.WEIXIN.QQ.COM/s/abc")).toBe(true);
  });

  it("keeps the strict captcha rule for WeChat", () => {
    const html = article('<script src="https://t.captcha.qq.com/TCaptcha.js"></script>');
    expect(isLikelyChallengeHtml(html, "https://mp.weixin.qq.com/s/abc")).toBe(true);
  });
});
