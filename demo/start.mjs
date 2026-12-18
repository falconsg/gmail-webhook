// Loads the TypeScript demo with Vite (already here for the tests), so there is no build step.
import { createServer } from 'vite';

const [script = 'walkthrough'] = process.argv.slice(2);
const vite = await createServer({ configFile: 'vitest.config.ts', appType: 'custom', logLevel: 'error', server: { middlewareMode: true, hmr: false, ws: false } });
try {
  const { run } = await vite.ssrLoadModule(`/demo/${script}.ts`);
  await run();
} finally {
  if (script !== 'server') await vite.close();
}
