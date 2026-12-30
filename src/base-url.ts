/**
 * Records where a page was read from, when that is not the address asked for,
 * as a <base> at the top of its HTML. The converter resolves links against it.
 * A <base> the page already has is itself resolved against the final address.
 */
export function withBaseUrl(html: string, finalUrl: string | undefined, requestedUrl: string): string {
  try {
    if (!finalUrl) return html;
    const final = new URL(finalUrl);
    if (!/^https?:$/.test(final.protocol) || final.href.split("#")[0] === new URL(requestedUrl).href.split("#")[0]) return html;
    let base = final.href;
    const own = /<base\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i
      .exec(html.replace(/<!--[\s\S]*?-->|<(script|template)\b[\s\S]*?<\/\1\s*>/gi, ""));
    if (own) {
      const resolved = new URL((own[1] ?? own[2] ?? own[3]).trim(), final);
      if (/^https?:$/.test(resolved.protocol)) base = resolved.href;
    }
    const tag = `<base href="${base.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}">`;
    const head = /<head\b[^>]*>/i.exec(html) ?? /<html\b[^>]*>/i.exec(html);
    const at = head ? head.index + head[0].length : 0;
    return html.slice(0, at) + tag + html.slice(at);
  } catch {
    return html;
  }
}

/** HTML without its <base>, for converting again with the base already resolved. */
export function withoutBase(html: string): string {
  return html.replace(/<base\b[^>]*>/gi, "");
}
