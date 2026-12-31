// The website on https://codehandsai.com: the files in public/, with no code on a server.
// Written without defineConfig so that the repository does not need cf as a dependency.
export default {
  worker: {
    name: 'codehandsai-site',
    compatibilityDate: '2026-12-01',
    assets: { notFoundHandling: '404-page' },
    domains: ['codehandsai.com'],
    workersDev: true,
  },
}
