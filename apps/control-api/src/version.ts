import pkg from '../../../package.json' with { type: 'json' }

/** The one version of the product: the app, the API and the image all carry the root package.json's number. */
export const APP_VERSION: string = pkg.version
