/** Stable error codes for the browser adapter (docs/25 F-1/F-2). */
export type BrowserErrorCode =
  | 'chromium-missing'
  | 'launch-failed'
  | 'profile-busy'
  | 'profile-invalid'
  | 'not-allowed'
  | 'navigate-failed'
  | 'action-failed'
  | 'approval'

export class BrowserError extends Error {
  readonly code: BrowserErrorCode

  constructor(code: BrowserErrorCode, message: string) {
    super(message)
    this.name = 'BrowserError'
    this.code = code
  }
}
