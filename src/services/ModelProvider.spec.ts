import { describe, expect, it, vi } from 'vitest'
import { createModelProviderFetch, ModelProviderError, retryDelayMs } from './ModelProvider.mjs'

const providerError = (
  status: number,
  error: { type: string; code: string | null },
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify({ error: { message: 'Provider says no.', param: null, ...error } }), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })

const rateLimited = (headers: Record<string, string> = {}) =>
  providerError(429, { type: 'requests', code: 'rate_limit_exceeded' }, headers)

const quotaExhausted = () =>
  providerError(
    429,
    { type: 'insufficient_quota', code: 'insufficient_quota' },
    { 'x-request-id': 'req_quota' },
  )

const completion = () => new Response(JSON.stringify({ id: 'chatcmpl-1' }), { status: 200 })

const createFetch = (responses: Response[], options: { maxDelayMs?: number } = {}) => {
  const baseFetch = vi.fn<typeof fetch>()
  for (const response of responses) baseFetch.mockResolvedValueOnce(response)
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {})
  const providerFetch = createModelProviderFetch({
    model: 'gpt-4o-mini',
    baseFetch,
    sleep,
    ...options,
  })
  return { providerFetch, baseFetch, sleep }
}

const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => expect.unreachable('the request should fail'),
    (error: unknown) => error,
  )

describe('createModelProviderFetch', () => {
  it('passes a successful answer through untouched', async () => {
    // Arrange
    const { providerFetch, sleep } = createFetch([completion()])

    // Act
    const response = await providerFetch('https://api.openai.com/v1/chat/completions')

    // Assert
    expect(response.status).toBe(200)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('retries a rate limit after the delay the provider asks for', async () => {
    // Arrange
    const { providerFetch, baseFetch, sleep } = createFetch([
      rateLimited({ 'retry-after-ms': '750' }),
      completion(),
    ])

    // Act
    const response = await providerFetch('https://api.openai.com/v1/chat/completions')

    // Assert
    expect(response.status).toBe(200)
    expect(baseFetch).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenCalledExactlyOnceWith(750)
  })

  it('waits on a timer unless told how to sleep', async () => {
    // Arrange
    const baseFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(rateLimited({ 'retry-after-ms': '1' }))
      .mockResolvedValueOnce(completion())
    const providerFetch = createModelProviderFetch({ model: 'gpt-4o-mini', baseFetch })

    // Act
    const response = await providerFetch('https://api.openai.com/v1/chat/completions')

    // Assert
    expect(response.status).toBe(200)
  })

  it('backs off exponentially when the provider names no delay', async () => {
    // Arrange
    const { providerFetch, sleep } = createFetch([rateLimited(), rateLimited(), completion()])

    // Act
    await providerFetch('https://api.openai.com/v1/chat/completions')

    // Assert
    expect(sleep.mock.calls).toEqual([[1000], [2000]])
  })

  it('gives up on a rate limit that outlasts its retries', async () => {
    // Arrange
    const { providerFetch, baseFetch } = createFetch([rateLimited(), rateLimited(), rateLimited()])

    // Act
    const error = await rejectionOf(providerFetch('https://api.openai.com/v1/chat/completions'))

    // Assert
    expect(baseFetch).toHaveBeenCalledTimes(3)
    expect(error).toBeInstanceOf(ModelProviderError)
    expect(error).toMatchObject({ status: 429, type: 'requests', code: 'rate_limit_exceeded' })
  })

  it('gives up at once when the provider asks for a longer wait than the worker can afford', async () => {
    // Arrange
    const { providerFetch, baseFetch, sleep } = createFetch([rateLimited({ 'retry-after': '60' })])

    // Act
    const error = await rejectionOf(providerFetch('https://api.openai.com/v1/chat/completions'))

    // Assert
    expect(error).toBeInstanceOf(ModelProviderError)
    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('never retries an exhausted quota', async () => {
    // Arrange
    const { providerFetch, baseFetch, sleep } = createFetch([quotaExhausted()])

    // Act
    const error = await rejectionOf(providerFetch('https://api.openai.com/v1/chat/completions'))

    // Assert
    expect(baseFetch).toHaveBeenCalledTimes(1)
    expect(sleep).not.toHaveBeenCalled()
    expect(error).toMatchObject({
      name: 'ModelProviderError',
      status: 429,
      model: 'gpt-4o-mini',
      type: 'insufficient_quota',
      code: 'insufficient_quota',
      requestId: 'req_quota',
      quotaExhausted: true,
    })
  })

  it('describes any other failed answer without the provider body', async () => {
    // Arrange
    const { providerFetch } = createFetch([
      providerError(401, { type: 'invalid_request_error', code: 'invalid_api_key' }),
    ])

    // Act
    const error = await rejectionOf(providerFetch('https://api.openai.com/v1/chat/completions'))

    // Assert
    expect(error).toMatchObject({ status: 401, code: 'invalid_api_key', quotaExhausted: false })
    expect(String(error)).not.toContain('Provider says no.')
  })

  it('describes a failed answer whose body is not JSON', async () => {
    // Arrange
    const busy = () => new Response('<html>busy</html>', { status: 429 })
    const { providerFetch, baseFetch } = createFetch([busy(), busy(), busy()])

    // Act
    const error = await rejectionOf(providerFetch('https://api.openai.com/v1/chat/completions'))

    // Assert
    expect(baseFetch).toHaveBeenCalledTimes(3)
    expect(error).toMatchObject({ status: 429, type: null, code: null, requestId: null })
  })
})

describe('retryDelayMs', () => {
  it('prefers the millisecond hint over the seconds hint', () => {
    const headers = new Headers({ 'retry-after-ms': '20', 'retry-after': '3' })
    expect(retryDelayMs(headers, 0)).toBe(20)
  })

  it('reads a delay in seconds', () => {
    expect(retryDelayMs(new Headers({ 'retry-after': '3' }), 0)).toBe(3000)
  })

  it('reads a delay given as a date', () => {
    const now = Date.parse('2026-01-01T00:00:00Z')
    const headers = new Headers({ 'retry-after': 'Thu, 01 Jan 2026 00:00:04 GMT' })
    expect(retryDelayMs(headers, 0, now)).toBe(4000)
  })

  it('falls back to backing off when the hint cannot be read', () => {
    expect(retryDelayMs(new Headers({ 'retry-after': 'soon' }), 2)).toBe(4000)
  })
})

describe('ModelProviderError', () => {
  const error = new ModelProviderError({
    status: 429,
    model: 'gpt-4o-mini',
    type: 'insufficient_quota',
    code: 'insufficient_quota',
    requestId: 'req_quota',
  })

  it('names the model and the answer in its log line', () => {
    expect(error.logLine).toBe(
      'gpt-4o-mini answered 429 insufficient_quota/insufficient_quota (request req_quota)',
    )
  })

  it('names an answer without type, code or request id plainly', () => {
    const bare = new ModelProviderError({
      status: 429,
      model: 'gpt-4o-mini',
      type: null,
      code: null,
      requestId: null,
    })
    expect(bare.logLine).toBe('gpt-4o-mini answered 429 (request id unknown)')
    expect(bare.sentryContext.fingerprint).toEqual(['model-provider', '429', 'unknown'])
  })

  it('groups reports by status and error type', () => {
    expect(error.sentryContext).toEqual({
      tags: {
        'model.name': 'gpt-4o-mini',
        'model.status': '429',
        'model.errorType': 'insufficient_quota',
      },
      extra: { 'model.errorCode': 'insufficient_quota', 'model.requestId': 'req_quota' },
      fingerprint: ['model-provider', '429', 'insufficient_quota'],
    })
  })
})
