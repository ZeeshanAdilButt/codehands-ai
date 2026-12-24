import { defineConfig } from 'vitest/config'
import { fileURLToPath } from 'node:url'

const pkgs = ['core', 'ports', 'runtime', 'adapters', 'services', 'quality', 'components', 'connectors', 'documents', 'blueprints', 'ai-providers', 'builder']
const alias: Record<string, string> = {}
for (const p of pkgs) alias[`@ap/${p}`] = fileURLToPath(new URL(`./packages/${p}/src/index.ts`, import.meta.url))
alias['@ap/console'] = fileURLToPath(new URL('./apps/console/src/index.ts', import.meta.url))
alias['@ap/control-api'] = fileURLToPath(new URL('./apps/control-api/src/index.ts', import.meta.url))

export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'tests/**/*.test.ts'],
    // does nothing unless AP_TEST_ON_POSTGRES is set
    setupFiles: [fileURLToPath(new URL('./tests/outside-db.ts', import.meta.url))],
    testTimeout: 180000,
    hookTimeout: 180000,
    pool: 'forks',
    // the server refuses to run a client's box apart from itself without this (packages/builder/src/isolation)
    execArgv: ['--disable-sigusr1'],
    // Every test file starts its own embedded Postgres (a WebAssembly build). On a 20-core machine vitest would start
    // 14 of them at once; under load one worker died at start-up with a native crash (exit code 0x80000003) and others
    // ran into the time limit. A small, fixed number of workers is both safer and, when the machine is busy, not slower.
    maxWorkers: 6,
  },
})
