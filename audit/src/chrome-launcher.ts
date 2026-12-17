import { launch } from 'chrome-launcher';

/**
 * The single chrome-launcher entry point used by the runner, mirroring
 * `src/lighthouse.ts`. The runner imports this module lazily, so a library
 * import, `doctor` and the CLI fast paths never load chrome-launcher; it is
 * fetched in parallel with Lighthouse when an audit actually launches Chrome.
 */
export { launch };
