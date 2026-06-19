'use client'

import { useState, useCallback } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { Progress } from '@/components/ui/progress'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { toast } from 'sonner'
import {
  Globe,
  Download,
  Loader2,
  Link2,
  FileCode,
  FolderTree,
  ShieldCheck,
  Zap,
  AlertCircle,
  CheckCircle2,
  Cpu,
  Code2,
  ChevronDown,
  Cookie,
  ShieldAlert,
  Bookmark,
} from 'lucide-react'

import { Switch } from '@/components/ui/switch'
import { Label } from '@/components/ui/label'

type Stage = 'idle' | 'fetching' | 'zipping' | 'done' | 'error'

/**
 * Build the bookmarklet href. Captures the current page's HTML and POSTs it
 * to our /api/scrape-from-html endpoint, which returns a ZIP that auto-downloads.
 *
 * Uses window.location.origin at runtime so it works on any deployment URL.
 */
function buildBookmarkletHref(toolUrl: string): string {
  const js = `
(function(){
  var TOOL_URL=${JSON.stringify(toolUrl)};
  var btn=document.createElement('div');
  btn.style.cssText='position:fixed;top:10px;right:10px;background:#10b981;color:white;padding:14px 18px;border-radius:8px;font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:14px;z-index:2147483647;box-shadow:0 4px 12px rgba(0,0,0,.3);font-weight:600;max-width:340px';
  btn.textContent='⏳ SiteClone: capturing page...';
  document.body.appendChild(btn);
  try{
    var html='<!DOCTYPE html>\\n'+document.documentElement.outerHTML;
    btn.textContent='⏳ Sending '+Math.round(html.length/1024)+'KB to SiteClone...';
    fetch(TOOL_URL+'/api/scrape-from-html',{
      method:'POST',
      headers:{'Content-Type':'application/json'},
      body:JSON.stringify({url:location.href,html:html})
    }).then(function(r){
      if(!r.ok)throw new Error('HTTP '+r.status);
      return r.blob();
    }).then(function(b){
      var a=document.createElement('a');
      a.href=URL.createObjectURL(b);
      a.download=location.hostname.replace(/^www\\./,'')+'-clone.zip';
      document.body.appendChild(a);
      a.click();
      a.remove();
      btn.textContent='✅ ZIP downloaded!';
      btn.style.background='#22c55e';
      setTimeout(function(){btn.remove();},4000);
    }).catch(function(e){
      btn.textContent='❌ '+e.message;
      btn.style.background='#ef4444';
      setTimeout(function(){btn.remove();},6000);
    });
  }catch(e){
    btn.textContent='❌ '+e.message;
    btn.style.background='#ef4444';
    setTimeout(function(){btn.remove();},6000);
  }
})();`.trim()

  return 'javascript:' + encodeURIComponent(js)
}

export default function Home() {
  // Bookmarklet — uses current origin at runtime via useState (avoids SSR window access)
  const [bookmarkletHref] = useState(() => {
    if (typeof window === 'undefined') return 'javascript:void(0)'
    return buildBookmarkletHref(window.location.origin)
  })
  const [url, setUrl] = useState('')
  const [maxPages, setMaxPages] = useState(6)
  const [dynamicMode, setDynamicMode] = useState(true)
  const [cookies, setCookies] = useState('')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [stage, setStage] = useState<Stage>('idle')
  const [progress, setProgress] = useState(0)
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null)
  const [filename, setFilename] = useState<string>('')
  const [errorMsg, setErrorMsg] = useState<string>('')
  const [errorDetails, setErrorDetails] = useState<{ message: string; alternatives?: string[] } | null>(null)

  const handleSubmit = useCallback(async () => {
    if (!url.trim()) {
      toast.error('Please paste a URL first')
      return
    }
    setStage('fetching')
    setProgress(15)
    setErrorMsg('')
    setErrorDetails(null)
    setDownloadUrl(null)

    // Set up a 5-minute timeout — long enough for any site including bot challenges
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 5 * 60 * 1000)

    try {
      setProgress(35)
      const res = await fetch('/api/scrape', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: url.trim(),
          maxPages,
          dynamic: dynamicMode,
          cookies: cookies.trim() || undefined,
        }),
        signal: controller.signal,
      })
      clearTimeout(timeoutId)
      setProgress(75)

      if (!res.ok) {
        // Try to parse structured error
        let msg = `Failed (${res.status})`
        let details: { message?: string; alternatives?: string[] } | null = null
        try {
          const j = await res.json()
          msg = j.error || msg
          if (j.message) details = { message: j.message, alternatives: j.alternatives }
        } catch {}
        if (details) {
          setErrorMsg(msg)
          setErrorDetails(details)
        } else {
          // Friendly message for common status codes
          if (res.status === 502 || res.status === 504) {
            msg = `Server ${res.status}: The request timed out. This usually happens when the target site takes too long to load (bot protection or very slow server). Try again, or try with fewer max pages.`
          } else if (res.status === 500) {
            msg = `Server error (500). The tool encountered an unexpected error. Check if the URL is correct and the site is publicly accessible.`
          } else if (res.status === 413) {
            msg = `Request too large (413). The site has too much content to fit in a single response. Try reducing "Max pages" to 1.`
          }
          setErrorMsg(msg)
        }
        throw new Error(msg)
      }

      const blob = await res.blob()
      setProgress(95)
      const objectUrl = URL.createObjectURL(blob)
      const cd = res.headers.get('content-disposition') || ''
      const match = cd.match(/filename="?([^"]+)"?/i)
      setFilename(match ? match[1] : 'site-clone.zip')
      setDownloadUrl(objectUrl)
      setStage('done')
      setProgress(100)
      toast.success('Site cloned! ZIP is ready to download.')
    } catch (err) {
      clearTimeout(timeoutId)
      setStage('error')
      if (err instanceof DOMException && err.name === 'AbortError') {
        setErrorMsg('Request timed out after 5 minutes. The site may be too slow, behind heavy bot protection, or temporarily unreachable. Try again with "Max pages" set to 1.')
        setErrorDetails(null)
      } else if (!errorDetails) {
        const msg = err instanceof Error ? err.message : 'Unknown error'
        // Detect common network failures
        if (msg.includes('Failed to fetch') || msg.includes('NetworkError') || msg.includes('network')) {
          setErrorMsg('Network error — the request did not reach the server. This usually means the tool server is still loading or restarting. Please wait 10 seconds and try again.')
        } else {
          setErrorMsg(msg)
        }
      }
      toast.error('Scrape failed — see error below')
    }
  }, [url, maxPages, dynamicMode, cookies, errorDetails])

  const handleReset = () => {
    if (downloadUrl) URL.revokeObjectURL(downloadUrl)
    setStage('idle')
    setProgress(0)
    setDownloadUrl(null)
    setFilename('')
    setErrorMsg('')
    setErrorDetails(null)
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-slate-50 via-white to-emerald-50/30 flex flex-col">
      {/* Header */}
      <header className="border-b border-slate-200/60 bg-white/70 backdrop-blur-sm sticky top-0 z-10">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-sm">
              <Globe className="w-5 h-5 text-white" />
            </div>
            <div>
              <div className="font-bold text-slate-900 leading-tight">SiteClone</div>
              <div className="text-[11px] text-slate-500 leading-tight">URL → clean ZIP</div>
            </div>
          </div>
          <Badge variant="secondary" className="hidden sm:flex">
            <ShieldCheck className="w-3 h-3 mr-1" /> Local-first
          </Badge>
        </div>
      </header>

      {/* Main */}
      <main className="flex-1 max-w-5xl w-full mx-auto px-4 sm:px-6 py-10 sm:py-16">
        {/* Hero */}
        <div className="text-center mb-10">
          <Badge className="mb-4 bg-emerald-100 text-emerald-700 hover:bg-emerald-100">
            <Zap className="w-3 h-3 mr-1" /> Clean HTML + CSS export
          </Badge>
          <h1 className="text-3xl sm:text-5xl font-bold tracking-tight text-slate-900 mb-3">
            Clone any website into{' '}
            <span className="bg-gradient-to-r from-emerald-600 to-teal-600 bg-clip-text text-transparent">
              clean, readable code
            </span>
          </h1>
          <p className="text-slate-600 max-w-2xl mx-auto text-sm sm:text-base">
            Paste a URL. Get a ZIP with pretty-printed HTML files (one per page) and a single de-minified <code className="px-1 py-0.5 bg-slate-100 rounded text-xs">styles.css</code>. No scripts, no minified junk — just clean code you can read and edit.
          </p>
        </div>

        {/* Input card */}
        <Card className="border-slate-200 shadow-lg shadow-slate-200/50">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg">
              <Link2 className="w-5 h-5 text-emerald-600" />
              Website URL
            </CardTitle>
            <CardDescription>
              Enter the full URL including <code className="text-xs px-1 py-0.5 bg-slate-100 rounded">https://</code>
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex flex-col sm:flex-row gap-3">
              <Input
                type="url"
                placeholder="https://taxnerd.pk/"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && stage !== 'fetching' && stage !== 'zipping') handleSubmit()
                }}
                disabled={stage === 'fetching' || stage === 'zipping'}
                className="flex-1 h-12 text-base"
                autoFocus
              />
              <Button
                onClick={handleSubmit}
                disabled={stage === 'fetching' || stage === 'zipping' || !url.trim()}
                className="h-12 px-6 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white"
                size="lg"
              >
                {stage === 'fetching' || stage === 'zipping' ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                    Cloning...
                  </>
                ) : (
                  <>
                    <Download className="w-4 h-4 mr-2" />
                    Clone Site
                  </>
                )}
              </Button>
            </div>

            <div className="flex flex-col sm:flex-row sm:items-center gap-4 pt-1">
              <div className="flex items-center gap-3">
                <label className="text-sm text-slate-600 whitespace-nowrap">Max pages:</label>
                <div className="flex gap-2 flex-wrap">
                  {[1, 3, 6, 10, 15].map((n) => (
                    <button
                      key={n}
                      onClick={() => setMaxPages(n)}
                      disabled={stage === 'fetching' || stage === 'zipping'}
                      className={`px-3 py-1 rounded-md text-sm font-medium border transition-colors ${
                        maxPages === n
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-white text-slate-700 border-slate-200 hover:border-emerald-400 hover:text-emerald-600'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-3 sm:ml-auto">
                <div className="flex items-center gap-2 px-3 py-1.5 rounded-md border border-slate-200 bg-white">
                  {dynamicMode ? (
                    <Cpu className="w-4 h-4 text-emerald-600" />
                  ) : (
                    <Code2 className="w-4 h-4 text-slate-500" />
                  )}
                  <Label htmlFor="dynamic-mode" className="text-sm font-medium cursor-pointer">
                    {dynamicMode ? 'Dynamic (JS)' : 'Static'}
                  </Label>
                  <Switch
                    id="dynamic-mode"
                    checked={dynamicMode}
                    onCheckedChange={setDynamicMode}
                    disabled={stage === 'fetching' || stage === 'zipping'}
                  />
                </div>
              </div>
            </div>

            {dynamicMode && (
              <div className="p-3 rounded-md bg-blue-50 border border-blue-100 text-xs text-blue-700 flex gap-2">
                <Cpu className="w-4 h-4 shrink-0 mt-0.5 text-blue-500" />
                <div>
                  <strong>Dynamic mode is ON.</strong> Pages will be rendered with a headless Chromium browser (with stealth settings + bot-protection handling) so JavaScript-rendered content (React, Vue, Angular SPAs) is fully captured. Slower (~15-90s per page) but produces complete HTML.
                </div>
              </div>
            )}
            {!dynamicMode && (
              <div className="p-3 rounded-md bg-amber-50 border border-amber-100 text-xs text-amber-700 flex gap-2">
                <Code2 className="w-4 h-4 shrink-0 mt-0.5 text-amber-500" />
                <div>
                  <strong>Static mode.</strong> Only raw HTML is fetched — JavaScript-rendered content (React/Vue/Angular apps) will NOT appear. Use this for simple static sites (blogs, marketing pages built with plain HTML).
                </div>
              </div>
            )}

            {/* Advanced settings — cookies for bypassing bot protection */}
            <Collapsible open={showAdvanced} onOpenChange={setShowAdvanced}>
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex items-center gap-2 text-xs text-slate-500 hover:text-slate-700 transition-colors pt-1"
                >
                  <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} />
                  Advanced settings (cookies for bot-protected sites)
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-3">
                <div className="space-y-2">
                  <Label htmlFor="cookies" className="text-xs text-slate-600 flex items-center gap-1.5">
                    <Cookie className="w-3.5 h-3.5" />
                    Cookies (optional)
                  </Label>
                  <Textarea
                    id="cookies"
                    placeholder="cf_clearance=xxx; session_id=yyy; csrftoken=zzz"
                    value={cookies}
                    onChange={(e) => setCookies(e.target.value)}
                    disabled={stage === 'fetching' || stage === 'zipping'}
                    className="font-mono text-xs min-h-[60px] resize-y"
                  />
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    For sites with bot protection (Cloudflare "Just a moment", etc.):
                    <br />1. Open the URL in your normal browser
                    <br />2. Open DevTools → Application → Cookies → copy all cookies for that domain
                    <br />3. Paste them here as <code className="bg-slate-100 px-1 rounded">name=value; name2=value2</code>
                    <br />4. Make sure "Dynamic" mode is ON
                  </p>
                </div>
              </CollapsibleContent>
            </Collapsible>

            {/* Progress */}
            {(stage === 'fetching' || stage === 'zipping') && (
              <div className="space-y-2 pt-2">
                <div className="flex justify-between text-xs text-slate-500">
                  <span>
                    {stage === 'fetching'
                      ? dynamicMode
                        ? 'Rendering pages with headless browser & fetching assets...'
                        : 'Fetching pages & assets...'
                      : 'Building ZIP...'}
                  </span>
                  <span>{progress}%</span>
                </div>
                <Progress value={progress} className="h-2" />
                <p className="text-xs text-slate-400">
                  {dynamicMode
                    ? 'Dynamic mode: ~15-60s per page (JS execution + asset download). Stay on this tab.'
                    : 'This usually takes 10-40 seconds depending on the site size.'}
                </p>
              </div>
            )}

            {/* Error */}
            {stage === 'error' && (
              <div className="mt-3 p-4 rounded-lg bg-red-50 border border-red-200 flex gap-3">
                <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                <div className="text-sm text-red-700 flex-1">
                  <div className="font-semibold mb-1">Couldn't clone this site</div>
                  <div className="text-red-600 break-words">{errorMsg}</div>

                  {/* Special UI for bot protection */}
                  {errorDetails && errorMsg === 'BOT_PROTECTED' && (
                    <div className="mt-3 p-3 rounded-md bg-amber-50 border border-amber-200">
                      <div className="flex items-start gap-2 text-amber-800">
                        <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
                        <div>
                          <div className="font-semibold text-sm mb-1">Bot protection detected</div>
                          <div className="text-xs text-amber-700 mb-3">{errorDetails.message}</div>
                          <div className="text-xs font-semibold text-amber-800 mb-1">What you can try:</div>
                          <ol className="text-xs text-amber-700 list-decimal pl-4 space-y-1">
                            {(errorDetails.alternatives || []).map((alt, i) => (
                              <li key={i}>{alt}</li>
                            ))}
                          </ol>
                          <div className="mt-3 text-xs text-amber-600">
                            <button
                              type="button"
                              onClick={() => setShowAdvanced(true)}
                              className="underline hover:text-amber-800 font-medium"
                            >
                              ↓ Open "Advanced settings" below to paste cookies
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {!errorDetails && (
                    <div className="mt-2 text-xs text-red-500">
                      Tip: Make sure the URL starts with <code>https://</code> and the site is publicly accessible.
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Success */}
            {stage === 'done' && downloadUrl && (
              <div className="mt-3 p-5 rounded-lg bg-emerald-50 border border-emerald-200">
                <div className="flex items-start gap-3 mb-4">
                  <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold text-emerald-900">Clone ready!</div>
                    <div className="text-sm text-emerald-700">
                      Your ZIP file is built. Click below to download.
                    </div>
                  </div>
                </div>
                <div className="flex flex-col sm:flex-row gap-3">
                  <a
                    href={downloadUrl}
                    download={filename}
                    className="inline-flex items-center justify-center gap-2 h-11 px-6 bg-emerald-600 hover:bg-emerald-700 text-white rounded-md font-medium transition-colors"
                  >
                    <Download className="w-4 h-4" />
                    Download {filename}
                  </a>
                  <Button
                    variant="outline"
                    onClick={handleReset}
                    className="h-11"
                  >
                    Clone another site
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Features */}
        <div className="grid sm:grid-cols-3 gap-4 mt-10">
          <FeatureCard
            icon={<FileCode className="w-5 h-5" />}
            title="Pretty-printed HTML"
            desc="Each page is one clean .html file with proper 2-space indentation. Scripts removed, internal links rewritten to local files (e.g., /services → services.html)."
          />
          <FeatureCard
            icon={<FolderTree className="w-5 h-5" />}
            title="One de-minified CSS"
            desc="All stylesheets + inline styles merged into a single styles.css — fully formatted with line breaks and indentation. No more hunting through minified bundles."
          />
          <FeatureCard
            icon={<ShieldCheck className="w-5 h-5" />}
            title="Runs locally"
            desc="Just open any .html file or run python3 -m http.server. All asset paths are relative — images, fonts, everything works offline."
          />
        </div>

        {/* Manual Mode — bookmarklet for bot-protected sites */}
        <Card className="mt-8 border-amber-200 bg-gradient-to-br from-amber-50 to-orange-50/50">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-lg text-amber-900">
              <ShieldAlert className="w-5 h-5 text-amber-600" />
              Manual Mode — works with ANY site (even Cloudflare-protected)
            </CardTitle>
            <CardDescription className="text-amber-700">
              For sites that fail with the auto scraper (Cloudflare "Just a moment", bot protection, etc.) — use your real browser to bypass the challenge, then capture the page with a bookmarklet.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="bg-white/70 rounded-lg p-4 border border-amber-200">
              <div className="text-xs font-semibold text-amber-900 mb-2 uppercase tracking-wide">Step 1 — Add the bookmarklet to your browser</div>
              <div className="flex flex-col sm:flex-row gap-3 items-stretch">
                <button
                  onClick={() => {
                    navigator.clipboard.writeText(bookmarkletHref).then(() => {
                      toast.success('Bookmarklet code copied! See instructions below.')
                    }).catch(() => {
                      toast.error('Could not copy — please copy manually from the box below.')
                    })
                  }}
                  className="inline-flex items-center justify-center gap-2 px-5 py-3 bg-gradient-to-r from-amber-500 to-orange-500 hover:from-amber-600 hover:to-orange-600 text-white rounded-lg font-semibold shadow-md transition-colors"
                >
                  <Bookmark className="w-4 h-4" />
                  Copy bookmarklet code
                </button>
                <a
                  href={bookmarkletHref}
                  onClick={(e) => {
                    e.preventDefault()
                    toast.info('Drag this button to your bookmarks bar — don\'t click it here.')
                  }}
                  draggable
                  // Note: React blocks javascript: URLs in dev mode, but they work in production.
                  // As a fallback, users can use the "Copy bookmarklet code" button above.
                  className="inline-flex items-center justify-center gap-2 px-5 py-3 bg-white border-2 border-amber-400 text-amber-700 hover:bg-amber-50 rounded-lg font-semibold shadow-sm cursor-grab active:cursor-grabbing select-none"
                  style={{ textDecoration: 'none' }}
                >
                  <Bookmark className="w-4 h-4" />
                  Drag me to bookmarks
                </a>
              </div>
              <details className="mt-3">
                <summary className="text-xs text-amber-700 cursor-pointer hover:text-amber-900">
                  ▸ Show manual instructions (if drag doesn't work)
                </summary>
                <div className="mt-2 p-3 bg-amber-50/70 rounded text-xs text-amber-800 space-y-1.5">
                  <div><strong>1.</strong> Copy the bookmarklet code (button above)</div>
                  <div><strong>2.</strong> Show bookmarks bar: <code className="bg-white px-1 rounded">Ctrl+Shift+B</code> (Windows) or <code className="bg-white px-1 rounded">Cmd+Shift+B</code> (Mac)</div>
                  <div><strong>3.</strong> Right-click the bookmarks bar → "Add page..." or "Add bookmark"</div>
                  <div><strong>4.</strong> Name it: <code className="bg-white px-1 rounded">Clone with SiteClone</code></div>
                  <div><strong>5.</strong> URL: paste the copied code (starts with <code className="bg-white px-1 rounded">javascript:...</code>)</div>
                  <div><strong>6.</strong> Save — done!</div>
                </div>
              </details>
            </div>

            <div className="bg-white/70 rounded-lg p-4 border border-amber-200">
              <div className="text-xs font-semibold text-amber-900 mb-2 uppercase tracking-wide">Step 2 — Open the site you want to clone</div>
              <p className="text-sm text-slate-700">
                Open the target URL in your normal browser (e.g., <code className="text-xs px-1 py-0.5 bg-amber-100 rounded">https://taxationpk.com/</code>). 
                Wait for it to fully load — Cloudflare challenge will auto-clear in your real browser.
              </p>
            </div>

            <div className="bg-white/70 rounded-lg p-4 border border-amber-200">
              <div className="text-xs font-semibold text-amber-900 mb-2 uppercase tracking-wide">Step 3 — Click the bookmarklet</div>
              <p className="text-sm text-slate-700">
                While on the target page, click the <strong>"Clone with SiteClone"</strong> bookmark you just saved. 
                A green status box appears in the top-right corner. The bookmarklet captures the page's HTML and sends it to this tool.
              </p>
            </div>

            <div className="bg-white/70 rounded-lg p-4 border border-amber-200">
              <div className="text-xs font-semibold text-amber-900 mb-2 uppercase tracking-wide">Step 4 — ZIP downloads automatically</div>
              <p className="text-sm text-slate-700">
                Within 5-10 seconds, a <code className="text-xs px-1 py-0.5 bg-amber-100 rounded">sitename-clone.zip</code> file will download to your browser. 
                Same clean output as auto mode: pretty-printed HTML + de-minified CSS + all assets.
              </p>
            </div>

            <div className="bg-amber-100/60 rounded-lg p-3 border border-amber-300">
              <div className="text-xs text-amber-800 flex items-start gap-2">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <div>
                  <strong>Why this works:</strong> Your real browser has real cookies, real fingerprint, real session — Cloudflare sees a legit user, not a bot. The bookmarklet just captures what's already rendered in your browser and sends the HTML to the tool. Tool then downloads CSS/images/fonts server-side (these usually don't have Cloudflare protection, only HTML does).
                </div>
              </div>
            </div>

            <div className="text-[11px] text-amber-700 flex items-center gap-1.5">
              <span className="font-mono bg-amber-100 px-1.5 py-0.5 rounded">Tip:</span>
              For multi-page clones, open each page in your browser and click the bookmarklet on each one — they'll all be saved as separate ZIPs you can merge manually.
            </div>
          </CardContent>
        </Card>

        {/* How to use */}
        <Card className="mt-8 bg-slate-900 border-slate-800 text-slate-200">
          <CardHeader>
            <CardTitle className="text-white text-base">What you get in the ZIP</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <pre className="bg-black/40 rounded-md p-4 text-emerald-300 text-xs overflow-x-auto">{`taxnerd.pk-clone.zip
├── README.md            ← instructions
├── index.html           ← overview with links
├── home.html            ← clean HTML (pretty-printed)
├── services.html        ← clean HTML (pretty-printed)
├── about.html           ← ...one file per crawled page
├── styles.css           ← ALL CSS merged + de-minified + formatted
└── assets/
    ├── img/             ← all images (png/jpg/webp/svg)
    └── font/            ← web fonts (woff2/ttf)`}</pre>
            <div className="pt-3 text-xs text-slate-400 border-t border-slate-700/50">
              <div className="mb-2"><strong className="text-slate-200">Run locally:</strong></div>
              <pre className="bg-black/40 rounded-md p-2 text-emerald-300 text-xs overflow-x-auto">{`unzip taxnerd.pk-clone.zip
cd taxnerd.pk-clone
python3 -m http.server 8000
# open http://localhost:8000/`}</pre>
            </div>
            <div className="pt-2 text-xs text-slate-500">
              Or just double-click any <code className="text-amber-300">.html</code> file directly — every page links to <code className="text-amber-300">styles.css</code>, so styling works out of the box.
            </div>
          </CardContent>
        </Card>
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-200/60 bg-white/50 py-6 mt-auto">
        <div className="max-w-5xl mx-auto px-4 sm:px-6 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-500">
          <div>Built with Next.js · Playwright · cheerio · js-beautify</div>
          <div className="flex items-center gap-4">
            <span>Use responsibly — only clone sites you own or have permission to mirror.</span>
          </div>
        </div>
      </footer>
    </div>
  )
}

function FeatureCard({ icon, title, desc }: { icon: React.ReactNode; title: string; desc: string }) {
  return (
    <Card className="border-slate-200 hover:border-emerald-300 transition-colors">
      <CardContent className="pt-5">
        <div className="w-10 h-10 rounded-lg bg-emerald-50 text-emerald-600 flex items-center justify-center mb-3">
          {icon}
        </div>
        <h3 className="font-semibold text-slate-900 mb-1">{title}</h3>
        <p className="text-sm text-slate-600 leading-relaxed">{desc}</p>
      </CardContent>
    </Card>
  )
}
