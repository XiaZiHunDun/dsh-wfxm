/**
 * Browser adapter (docs/25 F-1/F-2) hosted inside the svcops bundle.
 *
 * It lives here rather than in its own workspace package so the headless profile
 * needs no new dependency while the lockfile is frozen: svcops is already
 * mounted in `headless`, and `apply()` only registers these tools when
 * `DSH_WFXM_BROWSER=1`. The module stays self-contained (no svcops imports).
 */
export {
  BROWSER_TOOL_PORT,
  BROWSER_TOOL_RISK,
  registerBrowserTools,
} from './tools.js'
export type { BrowserContextLike, BrowserToolsDeps } from './tools.js'
export {
  browserLockPath,
  createBrowserService,
  isBrowserLockStale,
  isPrivateHost,
} from './session.js'
export type {
  ActionInput,
  ActionResult,
  BrowserAction,
  BrowserService,
  BrowserServiceOptions,
  BrowserSession,
  SnapshotOptions,
  SnapshotResult,
} from './session.js'
export { CdpClient, findChromium, launchChromium } from './chromium.js'
export { BrowserError } from './errors.js'
export type { BrowserErrorCode } from './errors.js'
