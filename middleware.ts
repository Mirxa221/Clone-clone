import { NextResponse } from 'next/server'
import type { NextRequest } from 'next/server'

export function middleware(request: NextRequest) {
  if (request.method === 'OPTIONS') {
    return new NextResponse(null, {
      status: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS, GET',
        'Access-Control-Allow-Headers': 'Content-Type, Content-Length, Accept, Origin',
        'Access-Control-Max-Age': '86400',
        'Access-Control-Expose-Headers': 'Content-Disposition, Content-Length',
        'Vary': 'Origin',
      },
    })
  }

  const response = NextResponse.next()
  response.headers.set('Access-Control-Allow-Origin', '*')
  response.headers.set('Access-Control-Allow-Methods', 'POST, OPTIONS, GET')
  response.headers.set('Access-Control-Allow-Headers', 'Content-Type, Content-Length, Accept, Origin')
  response.headers.set('Access-Control-Expose-Headers', 'Content-Disposition, Content-Length')
  response.headers.set('Vary', 'Origin')
  return response
}

export const config = {
  matcher: '/api/scrape-from-html',
}