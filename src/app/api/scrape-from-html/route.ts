import { NextRequest, NextResponse } from 'next/server'
import * as cheerio from 'cheerio'
import {
  PageResult,
  ScrapeCtx,
  slugFromUrl,
  safeFilename,
  processHtmlForCleanOutput,
  buildStylesCss,
  formatHtml,
  buildZip,
  zipResponse,
  downloadAssets,
} from '@/lib/scraper-shared'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 120

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Content-Length, Accept',
    'Access-Control-Max-Age': '86400',
    'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
    Vary: 'Origin',
  }
}

export async function OPTIONS() {
  return new NextResponse(null, {
    status: 200,
    headers: corsHeaders(),
  })
}

export async function POST(req: NextRequest) {
  try {
    const bodyText = await req.text()
    if (bodyText.length > 20 * 1024 * 1024) {
      return NextResponse.json(
        { error: 'HTML payload too large (max 20MB)' },
        { status: 413, headers: corsHeaders() }
      )
    }

    let body: { url?: string; html?: string; maxPages?: number | string }
    try {
      body = JSON.parse(bodyText)
    } catch {
      return NextResponse.json(
        { error: 'Invalid JSON body' },
        { status: 400, headers: corsHeaders() }
      )
    }

    const targetUrl = (body.url || '').trim()
    const rawHtml = (body.html || '').trim()

    if (!targetUrl) {
      return NextResponse.json(
        { error: 'url is required' },
        { status: 400, headers: corsHeaders() }
      )
    }
    if (!rawHtml) {
      return NextResponse.json(
        { error: 'html is required' },
        { status: 400, headers: corsHeaders() }
      )
    }

    let rootUrl: string
    try {
      rootUrl = new URL(targetUrl).toString()
    } catch {
      return NextResponse.json(
        { error: 'Invalid URL' },
        { status: 400, headers: corsHeaders() }
      )
    }

    const rootHost = new URL(rootUrl).hostname
    const siteSlug = safeFilename(rootHost.replace(/^www\./, ''))

    const ctx: ScrapeCtx = {
      seenAssets: new Map<string, string>(),
      usedNames: new Set<string>(),
      pageSlugToFilename: new Map<string, string>(),
    }

    const slug = slugFromUrl(rootUrl)
    const filename = slug === 'home' ? 'home.html' : `${slug}.html`
    ctx.pageSlugToFilename.set(slug, filename)

    const { html: cleanHtml, inlineCss } = processHtmlForCleanOutput(rawHtml, rootUrl, ctx)
    const $ = cheerio.load(cleanHtml)
    const title = ($('title').first().text() || slug).trim().slice(0, 200)
    const formattedHtml = formatHtml(cleanHtml)

    const page: PageResult = {
      url: rootUrl,
      slug,
      filename,
      title,
      html: formattedHtml,
      inlineCss,
      status: 'ok',
    }
    const pages: PageResult[] = [page]

    const assetResults = await downloadAssets(ctx, 5)
    const formattedCss = buildStylesCss(assetResults, pages, rootUrl, ctx)

    const zipBuf = await buildZip(
      siteSlug,
      rootUrl,
      'bookmarklet',
      pages,
      assetResults,
      formattedCss
    )

    const zipFilename = `${siteSlug}-clone.zip`
    const res = zipResponse(zipBuf, zipFilename)
    res.headers.set('Access-Control-Allow-Origin', '*')
    res.headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length')
    res.headers.set('Vary', 'Origin')
    return res
  } catch (err) {
    console.error('[scrape-from-html] error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Unknown error' },
      { status: 500, headers: corsHeaders() }
    )
  }
}
