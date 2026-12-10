// Runs the API and the web app together, on any operating system.
import concurrently from 'concurrently';

const { result } = concurrently(
  [
    // The web dev server forwards /api here and names the real host in a forwarded header, which the
    // API reads only from a proxy it trusts: this one is on the same machine.
    { name: 'api', command: 'npm run dev -w @cwyd/api', env: { TRUST_PROXY: process.env.TRUST_PROXY ?? 'loopback' } },
    { name: 'web', command: 'npm run dev -w @cwyd/web' },
  ],
  { killOthersOn: ['failure', 'success'], prefixColors: ['blue', 'green'] },
);
result.catch(() => process.exit(1));
