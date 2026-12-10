// Under tsx and vitest the thread starts from TypeScript sources, which plain Node cannot resolve.
import { register } from 'tsx/esm/api';

register();
await import('./extract-thread.ts');
