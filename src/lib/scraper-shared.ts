import * as cheerio from 'cheerio'
import beautify from 'js-beautify'
import { ZipArchive } from 'archiver'
import { Writable } from 'stream'
import { NextResponse } from 'next/server'

// ---------- Types ----------
export type PageResult = {
  url: string
  slug: string
  filename: string
  title: string
  html: string
  inlineCss: string
  status: 'ok' | 'failed'
  error?: string
}

export type ScrapeCtx = {
  seenAssets: Map<string, string>
  usedNames: Set<string>
  pageSlugToFilename: Map<string, string>
}

// ---------- Helpers ----------

export function slugFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl)
    let path = u.pathname.replace(/\/+$/, '').replace(/^\/+/, '')
    if (!path) return 'home'
    path = path.replace(/\.(html?|php|aspx?)$/i, '')
    path = path
      .split('/')
      .filter(Boolean)
      .join('_')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
    return path || 'home'
  } catch {
    return 'page'
  }
}

export function safeFilename(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
}

export function isSameDomain(a: string, b: string): boolean {
  try {
    return new URL(a).hostname === new URL(b).hostname
  } catch {
    return false
  }
}

export function resolveUrl(base: string, href: string): string | null {
  try {
    return new URL(href, base).toString()
  } catch {
    return null
  }
}

export async function fetchBuffer(
  url: string,
  timeoutMs = 20000
): Promise<{ content: Buffer; contentType: string }> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
    })
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`)
    const buf = Buffer.from(await res.arrayBuffer())
    return {
      content: buf,
      contentType: res.headers.get('content-type') || 'application/octet-stream',
    }
  } finally {
    clearTimeout(timer)
  }
}

export function getExtFromUrl(url: string, contentTypeHint?: string): string {
  if (contentTypeHint) {
    const ct = contentTypeHint.toLowerCase()
    if (ct.includes('text/css')) return 'css'
    if (ct.includes('javascript')) return 'js'
    if (ct.includes('png')) return 'png'
    if (ct.includes('jpeg') || ct.includes('jpg')) return 'jpg'
    if (ct.includes('webp')) return 'webp'
    if (ct.includes('gif')) return 'gif'
    if (ct.includes('svg')) return 'svg'
    if (ct.includes('avif')) return 'avif'
    if (ct.includes('woff2')) return 'woff2'
    if (ct.includes('woff')) return 'woff'
    if (ct.includes('ttf')) return 'ttf'
    if (ct.includes('otf')) return 'otf'
    if (ct.includes('json')) return 'json'
    if (ct.includes('ico')) return 'ico'
  }
  const u = url.split('?')[0]
  const ext = u.slice(u.lastIndexOf('.') + 1).toLowerCase()
  return ext && ext.length <= 5 && /^[a-z0-9]+$/.test(ext) ? ext : ''
}

export function assetLocalPath(
  absUrl: string,
  pageSlug: string,
  kind: 'css' | 'js' | 'img' | 'font' | 'other',
  ctx: ScrapeCtx
): string {
  const cached = ctx.seenAssets.get(absUrl)
  if (cached) return cached

  const u = new URL(absUrl)
  const isGoogleFontsCss = u.hostname.includes('fonts.googleapis.com') && u.pathname.startsWith('/css')
  let ext = getExtFromUrl(absUrl)
  if (!ext) {
    if (isGoogleFontsCss) ext = 'css'
    else ext = kind === 'other' ? 'bin' : kind === 'img' ? 'img' : kind
  }
  const baseName = u.pathname.split('/').filter(Boolean).pop() || `${pageSlug}_${kind}`
  let base = safeFilename(baseName)
  if (isGoogleFontsCss) base = 'google-fonts'

  const baseHasExt = /\.[a-z0-9]{1,5}$/i.test(base)
  let nameWithExt = baseHasExt ? base : `${base}.${ext}`
  let counter = 1
  while (ctx.usedNames.has(`assets/${kind}/${nameWithExt}`)) {
    counter++
    nameWithExt = baseHasExt
      ? `${base.replace(/(\.[a-z0-9]{1,5})$/i, `_${counter}$1`)}`
      : `${base}_${counter}.${ext}`
  }
  const path = `assets/${kind}/${nameWithExt}`
  ctx.usedNames.add(path)
  ctx.seenAssets.set(absUrl, path)
  return path
}

export function rewriteCssUrls(
  css: string,
  baseUrl: string,
  pageSlug: string,
  ctx: ScrapeCtx
): string {
  return css.replace(
    /url\(\s*(['"]?)([^'")]+)\1\s*\)|@import\s+(['"])([^'"]+)\3/g,
    (match, _q1, u1, _q2, u2) => {
      const rawUrl = u1 || u2
      if (!rawUrl) return match
      if (rawUrl.startsWith('data:') || rawUrl.startsWith('#')) return match
      const abs = resolveUrl(baseUrl, rawUrl)
      if (!abs) return match
      const kind: 'css' | 'js' | 'img' | 'font' | 'other' = abs.toLowerCase().endsWith('.css')
        ? 'css'
        : /\.(png|jpe?g|webp|gif|svg|avif|ico)$/.test(abs.toLowerCase())
        ? 'img'
        : /\.(woff2?|ttf|otf|eot)$/.test(abs.toLowerCase())
        ? 'font'
        : 'other'
      const localPath = assetLocalPath(abs, pageSlug, kind, ctx)
      return `url(${localPath})`
    }
  )
}

/**
 * Process raw HTML for clean output:
 * - Strip all <script> tags
 * - Extract all <style> blocks (returned as inlineCss)
 * - Remove preconnect / dns-prefetch / modulepreload / preload / manifest / stylesheet links
 * - Remove tracking pixels (noscript)
 * - Rewrite <img src>, <link rel="icon">, srcset, etc. to local asset paths
 * - Rewrite internal nav links to local HTML files (if slug in ctx.pageSlugToFilename)
 * - Inject <link rel="stylesheet" href="styles.css"> in head
 */
export function processHtmlForCleanOutput(
  rawHtml: string,
  baseUrl: string,
  ctx: ScrapeCtx
): { html: string; inlineCss: string } {
  const slug = slugFromUrl(baseUrl)
  const $ = cheerio.load(rawHtml)

  // 1. Collect all inline CSS from <style> tags
  const inlineCssParts: string[] = []
  $('style').each((_, el) => {
    const $el = $(el as unknown as cheerio.Element)
    const css = $el.text() || ''
    if (css.trim()) {
      const rewritten = rewriteCssUrls(css, baseUrl, slug, ctx)
      inlineCssParts.push(rewritten)
    }
    $el.remove()
  })

  // 2. Remove all <script> tags (clean mode — no JS in output)
  $('script').remove()

  // 3. Remove noscript tracking pixels
  $('noscript').each((_, el) => {
    const $el = $(el as unknown as cheerio.Element)
    const html = $el.html() || ''
    if (
      html.includes('facebook.com/tr') ||
      html.includes('googletagmanager') ||
      html.includes('google-analytics')
    ) {
      $el.remove()
    }
  })

  // 4. Remove preconnect, dns-prefetch, modulepreload, preload, manifest links
  $(
    'link[rel="preconnect"], link[rel="dns-prefetch"], link[rel="modulepreload"], link[rel="preload"], link[rel="manifest"]'
  ).remove()

  // 5. Remove external stylesheets but FIRST record their URLs so we can download them later
  $('link[rel="stylesheet"]').each((_, el) => {
    const $el = $(el as unknown as cheerio.Element)
    const href = $el.attr('href')
    if (href) {
      const abs = resolveUrl(baseUrl, href)
      if (abs) {
        assetLocalPath(abs, slug, 'css', ctx)
      }
    }
    $el.remove()
  })

  // 6. Rewrite <img src>, <link rel="icon">, <source srcset>, etc. to local paths
  const imgSelectors: { selector: string; attr: string }[] = [
    { selector: 'img[src]', attr: 'src' },
    { selector: 'source[srcset]', attr: 'srcset' },
    { selector: 'link[rel="icon"]', attr: 'href' },
    { selector: 'link[rel="apple-touch-icon"]', attr: 'href' },
    { selector: 'link[rel="shortcut icon"]', attr: 'href' },
    { selector: 'link[rel="image_src"]', attr: 'href' },
  ]
  for (const t of imgSelectors) {
    $(t.selector).each((_, el) => {
      const $el = $(el as unknown as cheerio.Element)
      const raw = $el.attr(t.attr)
      if (!raw) return
      if (t.attr === 'srcset') {
        const parts = raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
        const newParts: string[] = []
        for (const p of parts) {
          const [u, ...rest] = p.split(/\s+/)
          const abs = resolveUrl(baseUrl, u)
          if (!abs) {
            newParts.push(p)
            continue
          }
          if (u.startsWith('data:')) {
            newParts.push(p)
            continue
          }
          const localPath = assetLocalPath(abs, slug, 'img', ctx)
          newParts.push([localPath, ...rest].join(' '))
        }
        $el.attr(t.attr, newParts.join(', '))
        return
      }
      if (raw.startsWith('data:')) return
      const abs = resolveUrl(baseUrl, raw)
      if (!abs) return
      const localPath = assetLocalPath(abs, slug, 'img', ctx)
      $el.attr(t.attr, localPath)
    })
  }

  // 7. Rewrite inline style="..." attributes containing url(...)
  $('[style*="url("]').each((_, el) => {
    const $el = $(el as unknown as cheerio.Element)
    const style = $el.attr('style') || ''
    const rewritten = rewriteCssUrls(style, baseUrl, slug, ctx)
    if (rewritten !== style) $el.attr('style', rewritten)
  })

  // 8. Rewrite internal nav links to local HTML files
  $('a[href]').each((_, el) => {
    const $el = $(el as unknown as cheerio.Element)
    const href = $el.attr('href') || ''
    if (!href) return
    if (
      href.startsWith('#') ||
      href.startsWith('mailto:') ||
      href.startsWith('tel:') ||
      href.startsWith('javascript:') ||
      href.startsWith('data:')
    )
      return
    const abs = resolveUrl(baseUrl, href)
    if (!abs) return
    if (!isSameDomain(abs, baseUrl)) return
    const noHash = abs.split('#')[0]
    const linkSlug = slugFromUrl(noHash)
    const filename = ctx.pageSlugToFilename.get(linkSlug)
    if (filename) {
      const hashPart = href.includes('#') ? '#' + href.split('#')[1] : ''
      $el.attr('href', `${filename}${hashPart}`)
    }
  })

  // 9. Inject single styles.css link in <head>
  const stylesLink = '<link rel="stylesheet" href="styles.css">'
  if ($('head').length > 0) {
    $('head').prepend(stylesLink)
  } else {
    $.root().prepend(`<head>${stylesLink}</head>`)
  }

  const banner = `<!-- Mirrored from ${baseUrl} on ${new Date().toISOString()} | Generated by Site Clone Tool -->\n`
  return {
    html: banner + $.html(),
    inlineCss: inlineCssParts.join('\n\n/* ===== ===== */\n\n'),
  }
}

export function extractInternalLinks(
  html: string,
  baseUrl: string,
  rootUrl: string
): string[] {
  const $ = cheerio.load(html)
  const out = new Set<string>()
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || ''
    if (
      !href ||
      href.startsWith('#') ||
      href.startsWith('mailto:') ||
      href.startsWith('tel:') ||
      href.startsWith('javascript:')
    )
      return
    const abs = resolveUrl(baseUrl, href)
    if (!abs) return
    if (!isSameDomain(abs, rootUrl)) return
    const noHash = abs.split('#')[0]
    out.add(noHash)
  })
  return Array.from(out)
}

/**
 * Build the merged, de-minified styles.css from external stylesheets + inline CSS.
 * Returns the formatted CSS string.
 */
export function buildStylesCss(
  assetResults: { localPath: string; content: Buffer | null; absUrl: string }[],
  pages: PageResult[],
  rootUrl: string,
  ctx: ScrapeCtx
): string {
  const cssParts: string[] = []
  cssParts.push(`/* ============================================`)
  cssParts.push(`   styles.css — Combined & de-minified CSS`)
  cssParts.push(`   Source: ${rootUrl}`)
  cssParts.push(`   Generated: ${new Date().toISOString()}`)
  cssParts.push(`   ============================================ */`)
  cssParts.push('')

  let externalCssCount = 0
  for (const a of assetResults) {
    if (a.localPath.startsWith('assets/css/') && a.content) {
      externalCssCount++
      cssParts.push(`/* ============================================`)
      cssParts.push(`   EXTERNAL STYLESHEET: ${a.absUrl}`)
      cssParts.push(`   ============================================ */`)
      cssParts.push('')
      let cssText = a.content.toString('utf-8')
      cssText = rewriteCssUrls(cssText, a.absUrl, 'home', ctx)
      cssParts.push(cssText)
      cssParts.push('')
    }
  }

  for (const page of pages) {
    if (page.inlineCss && page.inlineCss.trim()) {
      cssParts.push(`/* ============================================`)
      cssParts.push(`   INLINE STYLES from ${page.url} (${page.filename})`)
      cssParts.push(`   ============================================ */`)
      cssParts.push('')
      cssParts.push(page.inlineCss)
      cssParts.push('')
    }
  }

  const combinedCss = cssParts.join('\n')
  try {
    return beautify.css(combinedCss, {
      indent_size: 2,
      end_with_newline: true,
      preserve_newlines: false,
      newline_between_rules: true,
      space_around_selector: true,
    })
  } catch {
    return combinedCss
  }
}

/**
 * Pretty-print HTML with 2-space indentation.
 */
export function formatHtml(html: string): string {
  try {
    return beautify.html(html, {
      indent_size: 2,
      wrap_line_length: 0,
      preserve_newlines: true,
      max_preserve_newlines: 2,
      unformatted: ['pre', 'code', 'textarea', 'script', 'style'],
      content_unformatted: ['pre', 'textarea'],
      indent_inner_html: true,
      end_with_newline: true,
    })
  } catch {
    return html
  }
}

/**
 * Build the final ZIP buffer from pages, assets, and styles.css.
 */
export async function buildZip(
  siteSlug: string,
  rootUrl: string,
  renderMode: string,
  pages: PageResult[],
  assetResults: { localPath: string; content: Buffer | null; absUrl: string }[],
  formattedCss: string
): Promise<Buffer> {
  const archive = new ZipArchive({ zlib: { level: 6 } })
  const chunks: Buffer[] = []
  const writable = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(chunk)
      cb()
    },
  })
  archive.pipe(writable)

  const okAssets = assetResults.filter((a) => a.content).length
  const externalCssCount = assetResults.filter(
    (a) => a.localPath.startsWith('assets/css/') && a.content
  ).length

  const readme = `# ${siteSlug} — Cloned Site (Clean Output)

Source: ${rootUrl}
Generated: ${new Date().toISOString()}
Render mode: ${renderMode}
Pages: ${pages.length}
External stylesheets merged: ${externalCssCount}
Assets: ${okAssets} (of ${assetResults.length} attempted)

## What's in this ZIP

\`\`\`
${siteSlug}-clone.zip
├── README.md            (this file)
├── index.html           (overview page with links to all pages)
${pages
  .filter((p) => p.status === 'ok')
  .map((p) => `├── ${p.filename.padEnd(22)} (clean HTML, links to styles.css)`)
  .join('\n')}
├── styles.css           (ALL CSS merged + de-minified + formatted)
└── assets/
    ├── img/             (all images: png/jpg/webp/svg)
    └── font/            (web fonts: woff2/ttf/otf)
\`\`\`

## How to use

\`\`\`bash
unzip ${siteSlug}-clone.zip
cd ${siteSlug}-clone
python3 -m http.server 8000
# Open http://localhost:8000/
\`\`\`

Generated by Site Clone Tool.
`
  archive.append(readme, { name: 'README.md' })
  archive.append(formattedCss, { name: 'styles.css' })

  for (const page of pages) {
    if (page.status === 'ok') {
      archive.append(page.html, { name: page.filename })
    } else {
      archive.append(
        `<!-- Failed to fetch ${page.url}: ${page.error} -->`,
        { name: `${page.filename}.FAILED.html` }
      )
    }
  }

  for (const a of assetResults) {
    if (a.content && !a.localPath.startsWith('assets/css/')) {
      archive.append(a.content, { name: a.localPath })
    }
  }

  const indexHtml = generateIndexHtml(rootUrl, pages, okAssets, renderMode)
  archive.append(indexHtml, { name: 'index.html' })

  await archive.finalize()
  return Buffer.concat(chunks)
}

export function generateIndexHtml(
  rootUrl: string,
  pages: PageResult[],
  assetCount: number,
  renderMode: string
): string {
  const host = (() => {
    try {
      return new URL(rootUrl).hostname
    } catch {
      return rootUrl
    }
  })()
  const pagesList = pages
    .map(
      (p) =>
        `      <li><a href="${p.filename}"><strong>${p.slug}</strong></a> <span class="url">${p.url}</span>${
          p.status === 'failed' ? ' <em style="color:#b91c1c">(failed)</em>' : ''
        }</li>`
    )
    .join('\n')
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${host} — Cloned Site</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:#0f172a; color:#e2e8f0; max-width:900px; margin:0 auto; padding:48px 24px; line-height:1.6; }
  h1 { color:#22d3ee; margin-bottom:8px; }
  .meta { color:#94a3b8; font-size:14px; margin-bottom:24px; }
  .stats { display:flex; gap:16px; margin:24px 0; flex-wrap:wrap; }
  .stat { background:#1e293b; padding:16px 20px; border-radius:8px; flex:1; min-width:120px; }
  .stat b { display:block; font-size:24px; color:#22d3ee; }
  ul { list-style:none; padding:0; }
  li { padding:10px 12px; background:#1e293b; margin:6px 0; border-radius:6px; }
  li a { color:#22d3ee; text-decoration:none; font-weight:600; }
  li a:hover { text-decoration:underline; }
  .url { color:#64748b; font-size:13px; margin-left:12px; word-break:break-all; }
  code { background:#1e293b; padding:2px 8px; border-radius:4px; color:#fbbf24; }
  .badge { display:inline-block; padding:4px 10px; border-radius:999px; background:rgba(34,211,238,.15); color:#22d3ee; font-size:12px; margin-left:8px; }
  .file-link { display:inline-block; padding:8px 16px; background:#22d3ee; color:#0f172a; border-radius:6px; text-decoration:none; font-weight:600; margin:8px 4px 0 0; }
  .file-link:hover { background:#06b6d4; }
</style>
</head>
<body>
  <h1>${host} <span class="badge">${renderMode}</span></h1>
  <div class="meta">Cloned from <code>${rootUrl}</code> · Generated ${new Date().toISOString()}</div>
  <div class="stats">
    <div class="stat"><b>${pages.length}</b> Pages</div>
    <div class="stat"><b>${assetCount}</b> Assets</div>
    <div class="stat"><b>1</b> CSS file</div>
  </div>
  <p style="color:#94a3b8;margin:24px 0 8px;font-size:14px;">Quick links:</p>
  <a href="styles.css" class="file-link">View styles.css</a>
  ${pages
    .filter((p) => p.status === 'ok')
    .map((p) => `<a href="${p.filename}" class="file-link">Open ${p.filename}</a>`)
    .join('\n  ')}
  <h2 style="margin-top:32px;">All pages</h2>
  <ul>
${pagesList}
  </ul>
  <p style="margin-top:32px;color:#64748b;font-size:13px;">Generated by Site Clone Tool · All JavaScript stripped · All CSS merged into styles.css</p>
</body>
</html>`
}

/**
 * Helper to download all assets with concurrency limit.
 */
export async function downloadAssets(
  ctx: ScrapeCtx,
  concurrency = 5
): Promise<{ localPath: string; content: Buffer | null; absUrl: string; contentType: string }[]> {
  const assetUrls = Array.from(ctx.seenAssets.keys())
  const results: { localPath: string; content: Buffer | null; absUrl: string; contentType: string }[] = []
  for (let i = 0; i < assetUrls.length; i += concurrency) {
    const batch = assetUrls.slice(i, i + concurrency)
    const batchResults = await Promise.all(
      batch.map(async (absUrl) => {
        const localPath = ctx.seenAssets.get(absUrl)!
        try {
          const { content, contentType } = await fetchBuffer(absUrl, 15000)
          return { localPath, content, absUrl, contentType }
        } catch {
          return { localPath, content: null, absUrl, contentType: '' }
        }
      })
    )
    results.push(...batchResults)
  }
  return results
}

/**
 * Return a NextResponse that streams a ZIP download to the client.
 */
export function zipResponse(zipBuf: Buffer, filename: string): NextResponse {
  return new NextResponse(zipBuf as unknown as BodyInit, {
    status: 200,
    headers: {
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': zipBuf.length.toString(),
    },
  })
}
