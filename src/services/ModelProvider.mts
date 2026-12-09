const RATE_LIMITED_STATUS = 429
const QUOTA_EXHAUSTED = 'insufficient_quota'

type ModelProviderFailure = {
  readonly status: number
  readonly model: string
  readonly type: string | null
  readonly code: string | null
  readonly requestId: string | null
}

/**
 * The model provider answered a completion request with a failure, described by its status and
 * the provider's error type and code; never by the prompt, the provider's message or any key.
 */
export class ModelProviderError extends Error {
  override readonly name = 'ModelProviderError'
  readonly status: number
  readonly model: string
  readonly type: string | null
  readonly code: string | null
  readonly requestId: string | null

  constructor(failure: ModelProviderFailure) {
    const kind = [failure.type, failure.code].filter(Boolean).join('/')
    super(`${failure.model} answered ${failure.status}${kind ? ` ${kind}` : ''}`)
    this.status = failure.status
    this.model = failure.model
    this.type = failure.type
    this.code = failure.code
    this.requestId = failure.requestId
  }

  /** The account has no credits left: only topping up the account helps, never a retry. */
  get quotaExhausted(): boolean {
    return this.type === QUOTA_EXHAUSTED || this.code === QUOTA_EXHAUSTED
  }

  get logLine(): string {
    const request = this.requestId ? `request ${this.requestId}` : 'request id unknown'
    return `${this.message} (${request})`
  }

  get sentryContext() {
    const errorType = this.type ?? this.code ?? 'unknown'
    return {
      tags: {
        'model.name': this.model,
        'model.status': String(this.status),
        'model.errorType': errorType,
      },
      extra: { 'model.errorCode': this.code, 'model.requestId': this.requestId },
      fingerprint: ['model-provider', String(this.status), errorType],
    }
  }
}

const readProviderError = async (
  response: Response,
): Promise<{ type: string | null; code: string | null }> => {
  const body: unknown = await response.json().catch(() => null)
  const error =
    typeof body === 'object' && body !== null && 'error' in body && body.error
      ? (body.error as Record<string, unknown>)
      : {}
  const text = (value: unknown) => (typeof value === 'string' && value ? value : null)
  return { type: text(error.type), code: text(error.code) }
}

/**
 * How long to wait before retrying: the provider's `retry-after-ms` or `retry-after` (seconds or a
 * date) when it gives one, otherwise an exponential backoff from one second.
 */
export const retryDelayMs = (headers: Headers, attempt: number, now = Date.now()): number => {
  const milliseconds = Number(headers.get('retry-after-ms') ?? NaN)
  if (Number.isFinite(milliseconds) && milliseconds >= 0) return milliseconds

  const retryAfter = headers.get('retry-after')
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
    const date = Date.parse(retryAfter)
    if (Number.isFinite(date)) return Math.max(0, date - now)
  }

  return 1000 * 2 ** attempt
}

type ModelProviderFetchOptions = {
  model: string
  baseFetch: typeof fetch
  sleep?: (ms: number) => Promise<unknown>
  maxRetries?: number
  maxDelayMs?: number
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Fetch for the model provider: retries a rate limit while the worker can afford the wait, and
 * turns any failed answer into a ModelProviderError. An exhausted quota is never retried.
 */
export const createModelProviderFetch = ({
  model,
  baseFetch,
  sleep = wait,
  maxRetries = 2,
  maxDelayMs = 5000,
}: ModelProviderFetchOptions): typeof fetch => {
  return async (input, init) => {
    for (let attempt = 0; ; attempt++) {
      const response = await baseFetch(input, init)
      if (response.ok) return response

      const { type, code } = await readProviderError(response)
      const failure = new ModelProviderError({
        status: response.status,
        model,
        type,
        code,
        requestId: response.headers.get('x-request-id'),
      })
      const delay = retryDelayMs(response.headers, attempt)
      const retryable =
        response.status === RATE_LIMITED_STATUS && !failure.quotaExhausted && attempt < maxRetries
      if (!retryable || delay > maxDelayMs) throw failure

      await sleep(delay)
    }
  }
}
