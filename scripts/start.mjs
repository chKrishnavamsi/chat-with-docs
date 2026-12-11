// npm start: installs if needed, builds, fetches the embedding model, then serves the app in this
// process. Plain Node, so that it can run before anything is installed.
//   --serve   skip the install and build (the Docker image has done both)
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { providerWarning } from './provider-warning.mjs';

const self = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(self), '..');
const built = (file) => pathToFileURL(path.join(root, 'apps/api/dist', file)).href;
const modelDir = () => path.join(path.resolve(root, process.env.DATA_DIR || 'data'), 'models');

function stop(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 13)) {
  stop(`Node 22.13 or newer is needed; this is ${process.versions.node}. Install a newer Node and run npm start again.`);
}

if (process.argv.includes('--fetch-model')) {
  // Its own process, so that this copy of the model does not stay in the server's memory.
  try {
    const { localEmbedder } = await import(built('embedder.js'));
    await localEmbedder(modelDir()).embed(['ready']);
  } catch (error) {
    stop(
      `Could not get the embedding model (${error.message}).\n` +
        `It is downloaded once from huggingface.co into ${modelDir()}.\n` +
        'Check your connection and run npm start again. If it keeps failing, delete that folder first.',
    );
  }
} else {
  await start();
}

async function start() {
  // Install and build get the environment as it was, so that no package script sees the API key.
  const shell = { ...process.env };
  const envFile = path.join(root, '.env');
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  // Before anything else: a second copy must not open the database the first one is using.
  await portIsFree(Number(process.env.PORT || 4000), process.env.HOST || '127.0.0.1');

  if (!process.argv.includes('--serve')) {
    // npm writes this file last, so a broken-off install is repeated.
    if (!existsSync(path.join(root, 'node_modules/.package-lock.json'))) {
      console.log('Installing packages (first run only)...');
      // The skipped script would download GPU libraries that are not used.
      npm('install --include=dev', { ...shell, ONNXRUNTIME_NODE_INSTALL: 'skip' }, 'The install failed.');
    }
    console.log('Building...');
    npm('run build', { ...shell, NEXT_TELEMETRY_DISABLED: '1' }, 'The build failed.');
  }

  console.log('Checking the embedding model (about 35 MB is downloaded on the first run)...');
  const fetched = spawnSync(process.execPath, [self, '--fetch-model'], { stdio: 'inherit' });
  if (fetched.status !== 0) process.exit(1);

  // Last, so that the build output does not scroll it away.
  const warning = providerWarning(process.env);
  if (warning) console.warn(warning);

  try {
    await import(built('server.js'));
  } catch (error) {
    // A settings mistake needs its sentence, not a stack from the built files.
    if (error.name !== 'ConfigError') throw error;
    stop(error.message);
  }
}

function npm(command, env, failure) {
  // One string, because npm is a .cmd file on Windows and needs a shell.
  const result = spawnSync(`npm ${command}`, { cwd: root, env, stdio: 'inherit', shell: true });
  if (result.status !== 0) stop(`${failure} The messages above say why.`);
}

function portIsFree(port, host) {
  // An impossible number is left for the server to report.
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return;
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', (error) =>
      stop(
        error.code === 'EADDRINUSE'
          ? `Port ${port} is already in use. Is the app already running? Stop it, or set PORT in .env.`
          : `Cannot listen on port ${port}: ${error.message}`,
      ),
    );
    probe.listen(port, host, () => probe.close(() => resolve()));
  });
}
