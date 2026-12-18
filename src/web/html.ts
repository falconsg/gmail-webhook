/** Page frame and message pages. Everything dynamic is escaped; there is no script. */

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const STYLE = `
  :root{color-scheme:light dark;--bg:#f5f6f8;--card:#fff;--ink:#17212b;--soft:#5a6672;--line:#d9dee4;--go:#1b5e8c;--go-ink:#fff;
    --warn-bg:#fff6dd;--warn-line:#e0b64a;--bad:#a32920;--good:#1d6b3f}
  @media (prefers-color-scheme:dark){:root{--bg:#11171d;--card:#1a222a;--ink:#e7ecf1;--soft:#9ba8b4;--line:#313c47;--go:#5aa5d6;--go-ink:#0c1a24;
    --warn-bg:#332a12;--warn-line:#8f7326;--bad:#f0897f;--good:#79c79a}}
  *{box-sizing:border-box}
  body{font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink);margin:0}
  main{max-width:820px;margin:0 auto;padding:40px 20px 64px}
  main.narrow{max-width:520px;padding-top:12vh}
  h1{font-size:1.6rem;line-height:1.25;margin:0 0 4px} h2{font-size:1.1rem;margin:36px 0 12px} h3{font-size:1rem;margin:0;overflow-wrap:anywhere}
  p{margin:8px 0} a{color:var(--go)} .soft{color:var(--soft)} .small{font-size:.875rem}
  .card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:20px;margin:0 0 16px}
  .card>:first-child{margin-top:0} .card>:last-child{margin-bottom:0}
  .note{background:var(--warn-bg);border:1px solid var(--warn-line);border-radius:8px;padding:12px 14px;margin:12px 0}
  .note p{margin:4px 0;overflow-wrap:anywhere}
  .top{display:flex;justify-content:space-between;gap:16px;align-items:flex-start;flex-wrap:wrap} .top .actions{margin:0}
  .list{list-style:none;padding:0 20px} .list li{display:flex;justify-content:space-between;align-items:center;gap:6px 16px;padding:14px 0;border-top:1px solid var(--line);flex-wrap:wrap}
  .list li:first-child{border-top:0} .list .what{flex:1 1 320px;min-width:0;overflow-wrap:anywhere} .list p{margin:2px 0}
  .actions{display:flex;gap:10px;flex-wrap:wrap;margin:16px 0 0} .list .actions{margin:0}
  button{font:inherit;min-height:44px;padding:8px 18px;border-radius:8px;border:1px solid var(--line);background:transparent;color:var(--ink);cursor:pointer}
  button.primary{background:var(--go);border-color:var(--go);color:var(--go-ink);font-weight:600}
  button:focus-visible,a:focus-visible{outline:3px solid var(--go);outline-offset:2px}
  .done{border:1px solid var(--line);border-left:4px solid var(--go);background:var(--card);border-radius:8px;padding:8px 14px;margin:16px 0}
  .good{color:var(--good)} .bad{color:var(--bad)}`;

export function page(title: string, body: string, narrow = true): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main${narrow ? ' class="narrow"' : ''}>${body}</main></body></html>`;
}

/** Send a page that can't be framed, cached, or run scripts. */
export function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'same-origin',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      // Google is listed because "Connect Gmail" is a form that redirects there.
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com",
    },
  });
}

export function messagePage(title: string, lines: string | string[], status: number, link?: { href: string; label: string }): Response {
  const text = [lines].flat().map((line) => `<p>${escapeHtml(line)}</p>`).join('');
  const more = link ? `<p><a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>` : '';
  return htmlResponse(page(title, `<div class="card"><h1>${escapeHtml(title)}</h1>${text}${more}</div>`), status);
}
