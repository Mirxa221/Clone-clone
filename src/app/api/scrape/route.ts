import { NextRequest, NextResponse } from 'next/server'
import * as cheerio from 'cheerio'
import { ZipArchive } from 'archiver'
import { Writable } from 'stream'
import { chromium, type Browser } from 'playwright'
import beautify from 'js-beautify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

// ---------- Types ----------
type PageResult = {
  url: string
  slug: string
  filename: string // e.g. "home.html"
  title: string
  html: string // clean processed HTML (scripts stripped, links rewritten)
  inlineCss: string // extracted <style> blocks
  status: 'ok' | 'failed'
  error?: string
}

type ScrapeCtx = {
  seenAssets: Map<string, string> // absUrl -> localPath
  usedNames: Set<string>
  pageSlugToFilename: Map<string, string> // for rewriting internal nav links
}

// ---------- Helpers ----------

function slugFromUrl(rawUrl: string): string {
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

function safeFilename(s: string): string {
  return s.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80)
}

function isSameDomain(a: string, b: string): boolean {
  try {
    return new URL(a).hostname === new URL(b).hostname
  } catch {
    return false
  }
}

function resolveUrl(base: string, href: string): string | null {
  try {
    return new URL(href, base).toString()
  } catch {
    return null
  }
}

async function fetchBuffer(url: string, timeoutMs = 20000): Promise<{ content: Buffer; contentType: string }> {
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

function getExtFromUrl(url: string, contentTypeHint?: string): string {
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

function assetLocalPath(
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

function rewriteCssUrls(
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
 * Process the rendered HTML for clean output:
 * - Strip all <script> tags (content is already in HTML for SPA-rendered pages)
 * - Extract all <style> blocks (will be merged into shared styles.css)
 * - Remove <link rel="stylesheet"> tags (replaced with single styles.css link)
 * - Remove preconnect / dns-prefetch / modulepreload / preload tags
 * - Remove tracking pixels (noscript)
 * - Rewrite <img src>, <link rel="icon">, srcset, etc. to local asset paths
 * - Rewrite internal nav links to local HTML files
 * - Add <link rel="stylesheet" href="styles.css"> in head
 * Returns: { html, inlineCss }
 */
function processHtmlForCleanOutput(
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
    if (html.includes('facebook.com/tr') || html.includes('googletagmanager') || html.includes('google-analytics')) {
      $el.remove()
    }
  })

  // 4. Remove preconnect, dns-prefetch, modulepreload, preload, manifest links
  $('link[rel="preconnect"], link[rel="dns-prefetch"], link[rel="modulepreload"], link[rel="preload"], link[rel="manifest"]').remove()

  // 5. Remove external stylesheets but FIRST record their URLs so we can download them later
  //    (they will be merged into the shared styles.css)
  $('link[rel="stylesheet"]').each((_, el) => {
    const $el = $(el as unknown as cheerio.Element)
    const href = $el.attr('href')
    if (href) {
      const abs = resolveUrl(baseUrl, href)
      if (abs) {
        // Record in seenAssets so it gets downloaded later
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
        const parts = raw.split(',').map((s) => s.trim()).filter(Boolean)
        const newParts: string[] = []
        for (const p of parts) {
          const [u, ...rest] = p.split(/\s+/)
          const abs = resolveUrl(baseUrl, u)
          if (!abs) {
            newParts.push(p)
            continue
          }
          // Skip data: URIs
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
      // Skip data: URIs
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
  //    e.g., <a href="/services"> → <a href="services.html">
  $('a[href]').each((_, el) => {
    const $el = $(el as unknown as cheerio.Element)
    const href = $el.attr('href') || ''
    if (!href) return
    if (href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) return
    if (href.startsWith('data:')) return
    const abs = resolveUrl(baseUrl, href)
    if (!abs) return
    // Only rewrite same-domain links
    if (!isSameDomain(abs, baseUrl)) {
      // External link — keep as-is (or could add target="_blank")
      return
    }
    // Strip hash
    const noHash = abs.split('#')[0]
    const linkSlug = slugFromUrl(noHash)
    const filename = ctx.pageSlugToFilename.get(linkSlug)
    if (filename) {
      // This page is in our crawl — rewrite to local HTML file
      const hashPart = href.includes('#') ? '#' + href.split('#')[1] : ''
      $el.attr('href', `${filename}${hashPart}`)
    }
    // else: leave as-is (page not crawled)
  })

  // 9. Inject single styles.css link in <head>
  const stylesLink = '<link rel="stylesheet" href="styles.css">'
  if ($('head').length > 0) {
    $('head').prepend(stylesLink)
  } else {
    // No head — create one
    $.root().prepend(`<head>${stylesLink}</head>`)
  }

  const banner = `<!-- Mirrored from ${baseUrl} on ${new Date().toISOString()} | Generated by Site Clone Tool -->\n`
  return {
    html: banner + $.html(),
    inlineCss: inlineCssParts.join('\n\n/* ===== ===== */\n\n'),
  }
}

function extractInternalLinks(html: string, baseUrl: string, rootUrl: string): string[] {
  const $ = cheerio.load(html)
  const out = new Set<string>()
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') || ''
    if (!href || href.startsWith('#') || href.startsWith('mailto:') || href.startsWith('tel:') || href.startsWith('javascript:')) return
    const abs = resolveUrl(baseUrl, href)
    if (!abs) return
    if (!isSameDomain(abs, rootUrl)) return
    const noHash = abs.split('#')[0]
    out.add(noHash)
  })
  return Array.from(out)
}

// ---------- Static scraper ----------

async function scrapeStatic(url: string): Promise<{ html: string; contentType: string }> {
  const { content, contentType } = await fetchBuffer(url)
  if (!contentType.toLowerCase().includes('html')) {
    throw new Error(`Not an HTML page (content-type: ${contentType})`)
  }
  return { html: content.toString('utf-8'), contentType }
}

// ---------- Dynamic scraper (Playwright) ----------

// Bot-protection challenge indicators (in <title> or <body> text)
const BOT_CHALLENGE_INDICATORS = [
  'just a moment',
  'checking your browser',
  'verifying you are human',
  'security verification',
  'attention required',
  'please verify you are human',
  'cloudflare',
  'enable javascript and cookies',
  'ddos protection',
  'access denied',
  'px-captcha',
  'hcaptcha',
  'are you a robot',
]

function looksLikeBotChallenge(html: string, title: string): boolean {
  const sample = (title + ' ' + html.slice(0, 5000)).toLowerCase()
  return BOT_CHALLENGE_INDICATORS.some((ind) => sample.includes(ind))
}

async function scrapeDynamic(
  url: string,
  browser: Browser,
  opts: {
    timeoutMs?: number
    cookies?: string // raw Cookie header, e.g. "cf_clearance=xxx; session=yyy"
    onProgress?: (msg: string) => void
  } = {}
): Promise<{ html: string; botProtected: boolean; challengeCleared: boolean }> {
  const timeoutMs = opts.timeoutMs ?? 60000
  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1366, height: 768 },
    locale: 'en-US',
    timezoneId: 'America/New_York',
    extraHTTPHeaders: {
      'Accept-Language': 'en-US,en;q=0.9',
      'Sec-Ch-Ua': '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
      'Sec-Ch-Ua-Mobile': '?0',
      'Sec-Ch-Ua-Platform': '"macOS"',
      'Sec-Fetch-Dest': 'document',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Site': 'none',
      'Sec-Fetch-User': '?1',
      'Upgrade-Insecure-Requests': '1',
      ...(opts.cookies ? { Cookie: opts.cookies } : {}),
    },
  })

  // Patch navigator to look less automated
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
    Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] })
    Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] })
    // @ts-expect-error – chrome runtime patch
    window.chrome = { runtime: {} }
    const originalQuery = window.navigator.permissions.query
    // @ts-expect-error – overriding permissions API
    window.navigator.permissions.query = (parameters) =>
      parameters.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission })
        : originalQuery(parameters)
  })

  const page = await context.newPage()
  try {
    await page.route('**/*', (route) => {
      const reqUrl = route.request().url()
      if (
        reqUrl.includes('googletagmanager.com') ||
        reqUrl.includes('google-analytics.com') ||
        reqUrl.includes('connect.facebook.net') ||
        reqUrl.includes('facebook.com/tr') ||
        reqUrl.includes('doubleclick.net') ||
        reqUrl.includes('hotjar.com') ||
        reqUrl.includes('clarity.ms')
      ) {
        route.abort()
      } else {
        route.continue()
      }
    })

    opts.onProgress?.('Navigating to URL...')
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    await page.waitForTimeout(1500)

    // Check if we landed on a bot-challenge page
    let title = await page.title()
    let html = await page.content()
    let botProtected = looksLikeBotChallenge(html, title)

    if (botProtected) {
      opts.onProgress?.('Bot protection detected — waiting up to 15s for challenge to clear...')
      // Wait up to 15s, polling every 3s (5 polls)
      // Kept short so total response time stays under 20s — avoids gateway 502 timeouts
      for (let i = 0; i < 5; i++) {
        await page.waitForTimeout(3000)
        title = await page.title()
        html = await page.content()
        botProtected = looksLikeBotChallenge(html, title)
        if (!botProtected) {
          opts.onProgress?.(`Challenge cleared after ${1500 + (i + 1) * 3000}ms.`)
          break
        }
      }
    }

    if (botProtected) {
      // Still on challenge page — return what we have, flag as botProtected
      return { html, botProtected: true, challengeCleared: false }
    }

    // Scroll to trigger lazy-loaded content
    opts.onProgress?.('Loading complete — scrolling page to capture lazy content...')
    try {
      await page.evaluate(async () => {
        await new Promise<void>((resolve) => {
          let total = 0
          const step = 400
          const timer = setInterval(() => {
            window.scrollBy(0, step)
            total += step
            if (total >= document.body.scrollHeight) {
              clearInterval(timer)
              resolve()
            }
          }, 100)
          setTimeout(() => {
            clearInterval(timer)
            resolve()
          }, 3000)
        })
      })
      await page.waitForTimeout(1000)
    } catch {}

    html = await page.content()
    return { html, botProtected: false, challengeCleared: true }
  } finally {
    await context.close()
  }
}

// ---------- Main POST handler ----------

export async function POST(req: NextRequest) {
  let browser: Browser | null = null
  try {
    const body = await req.json().catch(() => ({}))
    const targetUrl = (body.url || '').trim()
    const maxPages = Math.min(Math.max(parseInt(body.maxPages || '6', 10), 1), 20)
    const renderMode: 'static' | 'dynamic' = body.dynamic === false ? 'static' : 'dynamic'
    const cookies: string = (body.cookies || '').trim()

    if (!targetUrl) {
      return NextResponse.json({ error: 'URL is required' }, { status: 400 })
    }

    let rootUrl: string
    try {
      rootUrl = new URL(targetUrl).toString()
    } catch {
      return NextResponse.json({ error: 'Invalid URL. Include https:// (e.g., https://taxnerd.pk/)' }, { status: 400 })
    }

    const rootHost = new URL(rootUrl).hostname
    const siteSlug = safeFilename(rootHost.replace(/^www\./, ''))

    if (renderMode === 'dynamic') {
      browser = await chromium.launch({
        headless: true,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-features=IsolateOrigins,site-per-process',
        ],
      })
    }

    const ctx: ScrapeCtx = {
      seenAssets: new Map<string, string>(),
      usedNames: new Set<string>(),
      pageSlugToFilename: new Map<string, string>(),
    }

    // Crawl BFS
    const visited = new Set<string>()
    const queue: { url: string; depth: number }[] = [{ url: rootUrl, depth: 0 }]
    const pages: PageResult[] = []
    let botProtectionDetected = false
    let botProtectionUrl = ''

    while (queue.length > 0 && pages.length < maxPages) {
      const { url, depth } = queue.shift()!
      if (visited.has(url)) continue
      visited.add(url)

      const slug = slugFromUrl(url)
      const filename = slug === 'home' ? 'home.html' : `${slug}.html`
      ctx.pageSlugToFilename.set(slug, filename)

      const result: PageResult = {
        url,
        slug,
        filename,
        title: '',
        html: '',
        inlineCss: '',
        status: 'ok',
      }

      try {
        let rawHtml: string
        if (renderMode === 'dynamic' && browser) {
          const r = await scrapeDynamic(url, browser, { cookies })
          rawHtml = r.html
          if (r.botProtected && !r.challengeCleared) {
            botProtectionDetected = true
            botProtectionUrl = url
            // Mark this page as failed with a clear message and stop crawling further
            result.status = 'failed'
            result.error = `BOT_PROTECTED:${url}`
            result.title = 'Bot Protection Active'
            pages.push(result)
            break
          }
        } else {
          const r = await scrapeStatic(url)
          rawHtml = r.html
        }

        const { html: cleanHtml, inlineCss } = processHtmlForCleanOutput(rawHtml, url, ctx)
        const $ = cheerio.load(cleanHtml)
        result.title = ($('title').first().text() || slug).trim().slice(0, 200)
        result.html = cleanHtml
        result.inlineCss = inlineCss
        pages.push(result)

        // Follow internal links if depth allows
        if (depth < 1) {
          const links = extractInternalLinks(cleanHtml, url, rootUrl).slice(0, 15)
          for (const l of links) {
            if (!visited.has(l)) queue.push({ url: l, depth: depth + 1 })
          }
        }
      } catch (err) {
        result.status = 'failed'
        result.error = err instanceof Error ? err.message : String(err)
        pages.push(result)
      }
    }

    // Handle bot-protection case — return a structured error so frontend can show a helpful message
    if (botProtectionDetected && pages.every((p) => p.status === 'failed')) {
      if (browser) {
        try { await browser.close() } catch {}
        browser = null
      }
      return NextResponse.json(
        {
          error: 'BOT_PROTECTED',
          url: botProtectionUrl,
          message:
            'This website uses bot protection (likely Cloudflare, Imperva, or similar) that prevents automated scraping. The challenge did not clear after 15 seconds.',
          alternatives: [
            'Try again — some sites let the challenge pass on retry.',
            'Open the URL in your real browser, copy the cf_clearance cookie (or session cookies) from DevTools → Application → Cookies, and paste them into the "Cookies" field below.',
            'Use a paid scraping API like ScrapingBee, ScraperAPI, ZenRows, or BrightData — they handle Cloudflare automatically.',
            'For sites you own, whitelist this tool\'s IP in your Cloudflare/WAF dashboard.',
          ],
        },
        { status: 403 }
      )
    }

    if (browser) {
      await browser.close()
      browser = null
    }

    // Download all assets (concurrency-limited)
    const assetUrls = Array.from(ctx.seenAssets.keys())
    const assetResults: { localPath: string; content: Buffer | null; absUrl: string; contentType: string }[] = []
    const CONCURRENCY = 5
    for (let i = 0; i < assetUrls.length; i += CONCURRENCY) {
      const batch = assetUrls.slice(i, i + CONCURRENCY)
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
      assetResults.push(...batchResults)
    }

    // ----- Build the combined, de-minified styles.css -----
    const cssParts: string[] = []
    cssParts.push(`/* ============================================`)
    cssParts.push(`   styles.css — Combined & de-minified CSS`)
    cssParts.push(`   Source: ${rootUrl}`)
    cssParts.push(`   Generated: ${new Date().toISOString()}`)
    cssParts.push(`   ============================================ */`)
    cssParts.push('')

    // External CSS files
    let externalCssCount = 0
    for (const a of assetResults) {
      if (a.localPath.startsWith('assets/css/') && a.content) {
        externalCssCount++
        cssParts.push(`/* ============================================`)
        cssParts.push(`   EXTERNAL STYLESHEET: ${a.absUrl}`)
        cssParts.push(`   ============================================ */`)
        cssParts.push('')
        let cssText = a.content.toString('utf-8')
        // Rewrite url() refs inside this CSS to point to assets/img/... etc.
        cssText = rewriteCssUrls(cssText, a.absUrl, 'home', ctx)
        cssParts.push(cssText)
        cssParts.push('')
      }
    }

    // Inline CSS extracted from each page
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

    let combinedCss = cssParts.join('\n')

    // De-minify / format the CSS
    let formattedCss: string
    try {
      formattedCss = beautify.css(combinedCss, {
        indent_size: 2,
        end_with_newline: true,
        preserve_newlines: false,
        newline_between_rules: true,
        space_around_selector: true,
      })
    } catch {
      // If beautifier fails (rare), fall back to raw combined
      formattedCss = combinedCss
    }

    // ----- Pretty-print each page's HTML -----
    const processedPages: PageResult[] = []
    for (const page of pages) {
      if (page.status !== 'ok') {
        processedPages.push(page)
        continue
      }
      let formattedHtml: string
      try {
        formattedHtml = beautify.html(page.html, {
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
        formattedHtml = page.html
      }
      processedPages.push({ ...page, html: formattedHtml })
    }

    // ----- Build ZIP -----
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
    const readme = `# ${siteSlug} — Cloned Site (Clean Output)

Source: ${rootUrl}
Generated: ${new Date().toISOString()}
Render mode: ${renderMode}
Pages: ${pages.length}
External stylesheets merged: ${externalCssCount}
Assets: ${okAssets} (of ${assetResults.length} attempted)

## 📁 What's in this ZIP

\`\`\`
${siteSlug}-clone.zip
├── README.md            (this file)
├── index.html           (overview page with links to all pages)
${processedPages.filter(p => p.status === 'ok').map(p => `├── ${p.filename.padEnd(22)} (clean HTML, links to styles.css)`).join('\n')}
├── styles.css           (ALL CSS merged + de-minified + formatted)
└── assets/
    ├── img/             (all images: png/jpg/webp/svg)
    └── font/            (web fonts: woff2/ttf/otf)
\`\`\`

## 🎯 How to use

### View locally
\`\`\`bash
unzip ${siteSlug}-clone.zip
cd ${siteSlug}-clone
python3 -m http.server 8000
# Open http://localhost:8000/ in your browser
\`\`\`

Or just double-click any \`.html\` file directly.

### Edit the design
- Open \`styles.css\` in your editor — it's fully formatted and readable.
- Open any \`.html\` file — they're all pretty-printed with proper indentation.
- All asset paths are relative (e.g., \`assets/img/logo.png\`).

## ✨ What was cleaned

1. **All JavaScript removed** — pages render purely with HTML + CSS, no scripts.
2. **All CSS merged into one file** (\`styles.css\`) — no more hunting through multiple stylesheets.
3. **CSS de-minified** — was one long line, now properly formatted with line breaks and indentation.
4. **HTML pretty-printed** — proper 2-space indentation, readable structure.
5. **Tracking scripts stripped** — no GA, FB Pixel, GTM, etc.
6. **Internal links rewritten** — \`/services\` becomes \`services.html\` so navigation works locally.
7. **Asset paths rewritten** — all images/fonts use relative paths like \`assets/img/...\`.

## 📝 Notes

- For SPA sites (React/Vue/Angular), pages were rendered with a headless browser so JavaScript-rendered content is fully captured in the HTML.
- Interactions that require JavaScript (accordions, modals, dropdowns) will not work — only visual structure and styling are preserved.
- If a page failed to fetch, you'll see a \`.FAILED.html\` file instead.

Generated by Site Clone Tool.
`
    archive.append(readme, { name: 'README.md' })

    // styles.css
    archive.append(formattedCss, { name: 'styles.css' })

    // Each page's HTML at root level
    for (const page of processedPages) {
      if (page.status === 'ok') {
        archive.append(page.html, { name: page.filename })
      } else {
        archive.append(
          `<!-- Failed to fetch ${page.url}: ${page.error} -->`,
          { name: `${page.filename}.FAILED.html` }
        )
      }
    }

    // Images and fonts (skip CSS — already merged into styles.css)
    for (const a of assetResults) {
      if (a.content && !a.localPath.startsWith('assets/css/')) {
        archive.append(a.content, { name: a.localPath })
      }
    }

    // Auto-generated index.html
    const indexHtml = generateIndexHtml(rootUrl, processedPages, okAssets, renderMode)
    archive.append(indexHtml, { name: 'index.html' })

    await archive.finalize()
    const zipBuf = Buffer.concat(chunks)

    const filename = `${siteSlug}-clone.zip`
    return new NextResponse(zipBuf as unknown as BodyInit, {
      status: 200,
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': zipBuf.length.toString(),
      },
    })
  } catch (err) {
    if (browser) {
      try { await browser.close() } catch {}
    }
    console.error('[scrape] error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500 }
    )
  }
}

function generateIndexHtml(
  rootUrl: string,
  pages: PageResult[],
  assetCount: number,
  renderMode: 'static' | 'dynamic'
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
        `      <li><a href="${p.filename}"><strong>${p.slug}</strong></a> <span class="url">${p.url}</span>${p.status === 'failed' ? ' <em style="color:#b91c1c">(failed)</em>' : ''}</li>`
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
  ${pages.filter(p => p.status === 'ok').map(p => `<a href="${p.filename}" class="file-link">Open ${p.filename}</a>`).join('\n  ')}
  <h2 style="margin-top:32px;">All pages</h2>
  <ul>
${pagesList}
  </ul>
  <p style="margin-top:32px;color:#64748b;font-size:13px;">Generated by Site Clone Tool · All JavaScript stripped · All CSS merged into styles.css</p>
</body>
</html>`
}
