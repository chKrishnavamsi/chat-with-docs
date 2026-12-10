import type { NextConfig } from 'next';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants';

// `next dev` forwards the API to the local server. Everything else builds the static export that the
// API serves itself, where there is no Next server and so no rewrites.
export default (phase: string): NextConfig => ({
  transpilePackages: ['@cwyd/shared'],
  ...(phase === PHASE_DEVELOPMENT_SERVER
    ? {
        rewrites: async () => [{ source: '/api/:path*', destination: 'http://localhost:4000/api/:path*' }],
        // Compression would hold back the progress events of an answer, and the proxy's own timeout
        // is shorter than an answer may take.
        compress: false,
        // The proxy cuts bodies off at 10 MB; the API's own limit (MAX_BYTES) is what should apply.
        experimental: { proxyTimeout: 120_000, proxyClientMaxBodySize: '200mb' as const, agentUpgrade: false },
        // Next would otherwise write instruction files into the repository.
        agentRules: false,
      }
    : { output: 'export' as const }),
});
