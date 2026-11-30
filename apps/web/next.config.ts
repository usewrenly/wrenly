// apps/web/next.config.ts
//
// Rewrites proxy all /api/* requests to apps/api.
// Keep browser requests on the web origin while forwarding them server-side to
// the configured API origin. Cookies are scoped by host/domain/path, not by port;
// the rewrite avoids browser CORS handling and keeps request paths consistent.

import type { NextConfig } from 'next'
import { readApiOrigin } from './lib/configuration/api-origin'
import { readWebOrigin } from './lib/configuration/web-origin'
import { readDocumentationBase } from './lib/documentation-url'

readDocumentationBase(process.env.NEXT_PUBLIC_DOCS_URL, process.env.NODE_ENV)
// Public values are embedded in browser bundles; catch omissions before shipping a broken sign-in page.
readWebOrigin(process.env.NEXT_PUBLIC_WEB_URL)

const apiOrigin = readApiOrigin(process.env.NEXT_PUBLIC_API_URL)

// Both bounded transcription uploads and 45s source review can exceed Next's 30-second proxy default.
const TRANSCRIPTION_PROXY_TIMEOUT_MS = 110_000
const nextConfig: NextConfig = {
  experimental: { proxyTimeout: TRANSCRIPTION_PROXY_TIMEOUT_MS },
  async rewrites() {
    return [
      {
        source: '/api/:path*',
        destination: `${apiOrigin}/api/:path*`,
      },
    ]
  },
}

export default nextConfig
