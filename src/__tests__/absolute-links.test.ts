import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:sockets", () => ({ connect: vi.fn() }));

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

  it("keeps the strict captcha rule for WeChat", () => {
    const html = article('<script src="https://t.captcha.qq.com/TCaptcha.js"></script>');
    expect(isLikelyChallengeHtml(html, "https://mp.weixin.qq.com/s/abc")).toBe(true);
  });
});
