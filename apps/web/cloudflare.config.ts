// The browser version on https://app.codehandsai.com: the files in dist/, with no code on a server.
// It has a Worker and an address of its own, so that people's keys are kept apart from the website.
// Written without defineConfig so that the repository does not need cf as a dependency.
export default {
  worker: {
    name: 'codehandsai-app',
    compatibilityDate: '2026-12-01',
    assets: { notFoundHandling: '404-page' },
    domains: ['app.codehandsai.com'],
    workersDev: false,
  },
}
