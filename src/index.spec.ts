import { createHmac, generateKeyPairSync } from 'node:crypto'
import type { ExecutionContext, Request as WorkerRequest } from '@cloudflare/workers-types'
import { unstable_dev } from 'wrangler'
import type { UnstableDevWorker } from 'wrangler'
import { describe, expect, it, beforeAll, afterAll, afterEach, vi } from 'vitest'
import type { Env } from './config/env.mjs'
import { createConfig } from './config/config.mjs'
import * as initSentryModule from './config/initSentry.mjs'
import workerHandler from './index.mjs'
import {
  createFetchWithUpstreamRetry,
  createGitHubClient,
  describeGitHubRequestError,
  GitHubRequestError,
  isTransientUpstreamError,
} from './services/GitHub.mjs'

const forbiddenResponse = () =>
  new Response(JSON.stringify({ message: 'Resource not accessible by integration' }), {
    status: 403,
    headers: { 'content-type': 'application/json' },
  })

describe('Worker', () => {
  let worker: UnstableDevWorker

  beforeAll(async () => {
    worker = await unstable_dev('src/index.mts', {
      vars: process.env,
      experimental: { disableExperimentalWarning: true },
    })
  })

  afterAll(async () => {
    await worker.stop()
  })

  it('should return 200 response', async () => {
    // Arrange
    const req = new Request('https://example.com', { method: 'GET' })

    // Act
    const response = await worker.fetch(req.url)

    // Assert
    expect(await response.text()).toBe('OK')
    expect(response.status).toBe(200)
  })

  describe('upstream gateway handling', () => {
    let privateKeyPem: string
    const webhookSecret = 'test-webhook-secret'

    beforeAll(() => {
      const { privateKey } = generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
        publicKeyEncoding: { type: 'spki', format: 'pem' },
      })
      privateKeyPem = privateKey
    })

    afterEach(() => {
      vi.restoreAllMocks()
    })

    const createTestEnv = (): Env => ({
      ENVIRONMENT: 'local',
      MODE: 'development',
      MOCK_GPT: 'true',
      APP_VERBOSE: 'false',
      OPENAI_API_KEY: 'test-openai-key',
      GH_APP_CLIENT_SECRET: 'test-client-secret',
      GH_APP_SECRET_TOKEN: webhookSecret,
      GH_APP_PRIVATE_KEY: privateKeyPem,
      SENTRY_DSN: 'https://public@sentry.example.com/1',
    })

    const createSignedWebhookRequest = (
      payload: Record<string, unknown>,
      eventName = 'pull_request',
    ): WorkerRequest => {
      const body = JSON.stringify(payload)
      const signature = `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}`
      return new Request('https://hooks.code-reviewer.net/', {
        method: 'POST',
        headers: {
          'CF-Ray': 'test-ray-id',
          'X-GitHub-Event': eventName,
          'X-Hub-Signature-256': signature,
          'Content-Type': 'application/json',
        },
        body,
      }) as unknown as WorkerRequest
    }

    const createExecutionContext = (): ExecutionContext => ({
      waitUntil: vi.fn(),
      passThroughOnException: vi.fn(),
      props: {},
    })

    it('retries transient upstream gateway responses when looking up installation', async () => {
      // Arrange
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('Bad gateway', { status: 502 }))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 1337 }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
      const req = createSignedWebhookRequest({
        action: 'closed',
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      const response = await workerHandler.fetch(req, createTestEnv(), createExecutionContext())

      // Assert
      expect(response.status).toBe(200)
      expect(fetchSpy).toHaveBeenCalledTimes(2)
    })

    it('returns 503 with Retry-After when upstream gateway remains unavailable', async () => {
      // Arrange
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        return new Response('Upstream gateway unavailable', { status: 503 })
      })
      const req = createSignedWebhookRequest({
        action: 'closed',
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      const response = await workerHandler.fetch(req, createTestEnv(), createExecutionContext())

      // Assert
      expect(response.status).toBe(503)
      expect(response.headers.get('Retry-After')).toBe('5')
      expect(await response.text()).toBe('Upstream service unavailable')
    })

    it('uses installation id from webhook payload without querying repository installation', async () => {
      // Arrange
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      const req = createSignedWebhookRequest({
        action: 'closed',
        installation: { id: 1337 },
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      const response = await workerHandler.fetch(req, createTestEnv(), createExecutionContext())

      // Assert
      expect(response.status).toBe(200)
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('rejects webhooks whose signature does not match the secret', async () => {
      // Arrange
      const fetchSpy = vi.spyOn(globalThis, 'fetch')
      const context = createExecutionContext()
      const signed = createSignedWebhookRequest({
        action: 'opened',
        installation: { id: 1337 },
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })
      const headers = new Headers(signed.headers as unknown as Headers)
      headers.set('X-Hub-Signature-256', `sha256=${'0'.repeat(64)}`)
      const forged = new Request(signed.url, {
        method: 'POST',
        headers,
        body: await signed.text(),
      }) as unknown as WorkerRequest

      // Act
      const response = await workerHandler.fetch(forged, createTestEnv(), context)

      // Assert
      expect(response.status).toBe(401)
      expect(context.waitUntil).not.toHaveBeenCalled()
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('classifies upstream gateway errors including wrapped webhook errors', () => {
      const iterableWrapper = {
        *[Symbol.iterator]() {
          yield { status: 503 }
        },
      }
      expect(isTransientUpstreamError({ status: 502 })).toBe(true)
      expect(isTransientUpstreamError({ status: 503 })).toBe(true)
      expect(isTransientUpstreamError({ errors: [{ status: 504 }] })).toBe(true)
      expect(isTransientUpstreamError(iterableWrapper)).toBe(true)
      expect(isTransientUpstreamError({ status: 500 })).toBe(false)
      expect(isTransientUpstreamError({ status: 404 })).toBe(false)
      expect(isTransientUpstreamError(new Error('unexpected failure'))).toBe(false)
      expect(isTransientUpstreamError(null)).toBe(false)
    })

    const temporarilyUnavailableBody = {
      message: 'Unavailable for now',
      errors: [{ resource: 'PullRequest', field: 'files', code: 'not_available' }],
    }

    const createTemporarilyUnavailableResponse = () =>
      new Response(JSON.stringify(temporarilyUnavailableBody), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })

    it('classifies server errors that report a temporarily unavailable resource as transient', () => {
      expect(
        isTransientUpstreamError({ status: 500, response: { data: temporarilyUnavailableBody } }),
      ).toBe(true)
      expect(
        isTransientUpstreamError({
          errors: [{ status: 500, response: { data: temporarilyUnavailableBody } }],
        }),
      ).toBe(true)
      expect(
        isTransientUpstreamError({ status: 500, response: { data: { message: 'Broken' } } }),
      ).toBe(false)
      expect(
        isTransientUpstreamError({ status: 422, response: { data: temporarilyUnavailableBody } }),
      ).toBe(false)
    })

    it('retries server errors that report a temporarily unavailable resource', async () => {
      // Arrange
      const baseFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(createTemporarilyUnavailableResponse())
        .mockResolvedValueOnce(new Response('[]', { status: 200 }))
      const fetchWithRetry = createFetchWithUpstreamRetry(baseFetch, 2, 0)

      // Act
      const response = await fetchWithRetry('https://api.github.com/example')

      // Assert
      expect(response.status).toBe(200)
      expect(baseFetch).toHaveBeenCalledTimes(2)
    })

    it.each([
      ['a JSON body', JSON.stringify({ message: 'Broken' })],
      ['a plain text body', 'Broken'],
    ])('does not retry other server errors with %s', async (_, body) => {
      // Arrange
      const baseFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status: 500 }))
      const fetchWithRetry = createFetchWithUpstreamRetry(baseFetch, 2, 0)

      // Act
      const response = await fetchWithRetry('https://api.github.com/example')

      // Assert
      expect(response.status).toBe(500)
      expect(await response.text()).toBe(body)
      expect(baseFetch).toHaveBeenCalledTimes(1)
    })

    it('logs instead of reporting when changed files stay temporarily unavailable', async () => {
      // Arrange
      const captureException = vi.fn()
      vi.spyOn(initSentryModule, 'initSentry').mockReturnValue({
        captureException,
        captureMessage: vi.fn(),
      } as never)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      let changedFilesRequests = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.endsWith('/access_tokens')) {
          return new Response(
            JSON.stringify({ token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith('/pulls/9/files')) {
          changedFilesRequests++
          return createTemporarilyUnavailableResponse()
        }
        throw new Error(`Unexpected request to ${url}`)
      })
      const waitUntilPromises: Promise<unknown>[] = []
      const ctx: ExecutionContext = {
        waitUntil: (promise: Promise<unknown>) => {
          waitUntilPromises.push(promise)
        },
        passThroughOnException: vi.fn(),
        props: {},
      }
      const req = createSignedWebhookRequest({
        action: 'synchronize',
        installation: { id: 1337 },
        pull_request: { number: 9, title: 'Update the configuration', body: '' },
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      const response = await workerHandler.fetch(req, createTestEnv(), ctx)
      await Promise.all(waitUntilPromises)

      // Assert
      expect(response.status).toBe(200)
      expect(changedFilesRequests).toBe(3)
      expect(captureException).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(
        'Transient upstream gateway response while processing event:',
        'GET /repos/{owner}/{repo}/pulls/{pull_number}/files failed with 500 (request id unknown)',
      )
    })

    it('defaults chat model to gpt-4o-mini and supports GPT_MODEL override', () => {
      expect(createConfig(createTestEnv()).gpt.model).toBe('gpt-4o-mini')
      expect(createConfig({ ...createTestEnv(), GPT_MODEL: 'gpt-4o' } as Env).gpt.model).toBe(
        'gpt-4o',
      )
    })

    it('unwraps webhook handler errors before reporting to Sentry', async () => {
      // Arrange
      const captureException = vi.fn()
      vi.spyOn(initSentryModule, 'initSentry').mockReturnValue({
        captureException,
        captureMessage: vi.fn(),
      } as never)
      const rootCause = new Error('Model completion request failed')
      let openAiRequestBody = ''
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.endsWith('/access_tokens')) {
          return new Response(
            JSON.stringify({ token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith('/pulls/9/files')) {
          return new Response(
            JSON.stringify([{ filename: 'src/index.mts', patch: '+const x = 1' }]),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          )
        }
        openAiRequestBody = String(init?.body ?? '')
        throw rootCause
      })
      const waitUntilPromises: Promise<unknown>[] = []
      const ctx: ExecutionContext = {
        waitUntil: (promise: Promise<unknown>) => {
          waitUntilPromises.push(promise)
        },
        passThroughOnException: vi.fn(),
        props: {},
      }
      const req = createSignedWebhookRequest({
        action: 'opened',
        installation: { id: 1337 },
        pull_request: {
          number: 9,
          title: 'Add support for configurable model',
          body: 'This pull request updates the chat model configuration and adds tests covering webhook error handling in detail.',
        },
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      const response = await workerHandler.fetch(
        req,
        { ...createTestEnv(), MOCK_GPT: 'false' },
        ctx,
      )
      await Promise.all(waitUntilPromises)

      // Assert
      expect(response.status).toBe(200)
      expect(JSON.parse(openAiRequestBody)).toMatchObject({ model: 'gpt-4o-mini' })
      expect(captureException).toHaveBeenCalledTimes(1)
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Model completion request failed' }),
      )
    })

    it('comments and reports once when the model provider quota is exhausted', async () => {
      // Arrange
      const captureException = vi.fn()
      vi.spyOn(initSentryModule, 'initSentry').mockReturnValue({
        captureException,
        captureMessage: vi.fn(),
      } as never)
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const secretPatch = '+const reviewedSecretLine = 1'
      let providerRequests = 0
      const comments: string[] = []
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.endsWith('/access_tokens')) {
          return new Response(
            JSON.stringify({ token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith('/pulls/9/files')) {
          return new Response(JSON.stringify([{ filename: 'src/index.mts', patch: secretPatch }]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.endsWith('/chat/completions')) {
          providerRequests++
          return new Response(
            JSON.stringify({
              error: {
                message: 'No credits remain.',
                type: 'insufficient_quota',
                param: null,
                code: 'insufficient_quota',
              },
            }),
            {
              status: 429,
              headers: { 'content-type': 'application/json', 'x-request-id': 'req_quota' },
            },
          )
        }
        if (url.endsWith('/issues/9/comments') && init?.method === 'GET') {
          return new Response('[]', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.endsWith('/issues/9/comments') && init?.method === 'POST') {
          comments.push(JSON.parse(String(init.body)).body)
          return new Response(JSON.stringify({ id: 1 }), {
            status: 201,
            headers: { 'content-type': 'application/json' },
          })
        }
        throw new Error(`Unexpected request to ${url}`)
      })
      const waitUntilPromises: Promise<unknown>[] = []
      const ctx: ExecutionContext = {
        waitUntil: (promise: Promise<unknown>) => {
          waitUntilPromises.push(promise)
        },
        passThroughOnException: vi.fn(),
        props: {},
      }
      const req = createSignedWebhookRequest({
        action: 'opened',
        installation: { id: 1337 },
        pull_request: { number: 9, title: 'Add support for configurable model', body: '' },
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      const response = await workerHandler.fetch(
        req,
        { ...createTestEnv(), MOCK_GPT: 'false' },
        ctx,
      )
      await Promise.all(waitUntilPromises)

      // Assert
      expect(response.status).toBe(200)
      expect(providerRequests).toBe(1)
      expect(comments).toHaveLength(1)
      expect(comments[0]).toContain('The code changes could not be reviewed this time.')
      expect(comments[0]).toContain('The description could be more helpful.')
      expect(comments[0]).not.toContain('Everything looks good!')
      expect(captureException).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          name: 'ModelProviderError',
          message: 'gpt-4o-mini answered 429 insufficient_quota/insufficient_quota',
        }),
        {
          captureContext: {
            tags: {
              'model.name': 'gpt-4o-mini',
              'model.status': '429',
              'model.errorType': 'insufficient_quota',
            },
            extra: { 'model.errorCode': 'insufficient_quota', 'model.requestId': 'req_quota' },
            fingerprint: ['model-provider', '429', 'insufficient_quota'],
          },
        },
      )
      expect(error).toHaveBeenCalledWith(
        'Error while processing event.',
        'gpt-4o-mini answered 429 insufficient_quota/insufficient_quota (request req_quota)',
      )
      const reported = JSON.stringify([captureException.mock.calls, error.mock.calls])
      expect(reported).not.toContain('reviewedSecretLine')
      expect(reported).not.toContain('test-openai-key')
    })

    it('reports a failed GitHub request with its method, route and status', async () => {
      // Arrange
      const captureException = vi.fn()
      vi.spyOn(initSentryModule, 'initSentry').mockReturnValue({
        captureException,
        captureMessage: vi.fn(),
      } as never)
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      let commentRequests = 0
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.endsWith('/access_tokens')) {
          return new Response(
            JSON.stringify({ token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' }),
            { status: 201, headers: { 'content-type': 'application/json' } },
          )
        }
        if (url.endsWith('/issues/9/comments') && init?.method === 'GET') {
          return new Response('[]', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (url.endsWith('/issues/9/comments') && init?.method === 'POST') {
          commentRequests++
          return new Response('', {
            status: 500,
            headers: { 'content-type': 'application/json', 'x-github-request-id': 'C0DE:1234' },
          })
        }
        throw new Error(`Unexpected request to ${url}`)
      })
      const waitUntilPromises: Promise<unknown>[] = []
      const ctx: ExecutionContext = {
        waitUntil: (promise: Promise<unknown>) => {
          waitUntilPromises.push(promise)
        },
        passThroughOnException: vi.fn(),
        props: {},
      }
      const req = createSignedWebhookRequest({
        action: 'edited',
        installation: { id: 1337 },
        pull_request: { number: 9, title: 'Update the configuration', body: '' },
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      const response = await workerHandler.fetch(req, createTestEnv(), ctx)
      await Promise.all(waitUntilPromises)

      // Assert
      const expectedMessage =
        'POST /repos/{owner}/{repo}/issues/{issue_number}/comments failed with 500'
      expect(response.status).toBe(200)
      expect(commentRequests).toBe(1)
      expect(captureException).toHaveBeenCalledTimes(1)
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'GitHubRequestError', message: expectedMessage }),
        {
          captureContext: {
            tags: {
              'github.method': 'POST',
              'github.route': '/repos/{owner}/{repo}/issues/{issue_number}/comments',
              'github.status': '500',
            },
            extra: { 'github.requestId': 'C0DE:1234' },
          },
        },
      )
      expect(JSON.stringify(captureException.mock.calls)).not.toContain('ghs_test')
      expect(error).toHaveBeenCalledWith(
        'Error while processing event.',
        'POST /repos/{owner}/{repo}/issues/{issue_number}/comments failed with 500 (request C0DE:1234)',
      )
      expect(JSON.stringify(error.mock.calls)).not.toContain('ghs_test')
    })

    it('adds the reason GitHub gives to a failed request report', async () => {
      // Arrange
      const octokit = createGitHubClient({ fetch: async () => forbiddenResponse() })

      // Act
      const failure = await octokit.rest.issues
        .createComment({ owner: 'o', repo: 'r', issue_number: 1, body: 'hi' })
        .catch((error: unknown) => error)

      // Assert
      expect(failure).toBeInstanceOf(GitHubRequestError)
      expect(failure).toMatchObject({
        message:
          'POST /repos/{owner}/{repo}/issues/{issue_number}/comments failed with 403: Resource not accessible by integration',
        status: 403,
        requestId: null,
      })
      expect(isTransientUpstreamError(failure)).toBe(false)
    })

    it('reports a failed installation lookup with its route and responds 500', async () => {
      // Arrange
      const captureException = vi.fn()
      vi.spyOn(initSentryModule, 'initSentry').mockReturnValue({
        captureException,
        captureMessage: vi.fn(),
      } as never)
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => forbiddenResponse())
      const req = createSignedWebhookRequest({
        action: 'closed',
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      const response = await workerHandler.fetch(req, createTestEnv(), createExecutionContext())

      // Assert
      expect(response.status).toBe(500)
      expect(captureException).toHaveBeenCalledWith(
        expect.objectContaining({
          message:
            'GET /repos/{owner}/{repo}/installation failed with 403: Resource not accessible by integration',
        }),
        expect.objectContaining({
          captureContext: expect.objectContaining({
            tags: expect.objectContaining({ 'github.status': '403' }),
          }),
        }),
      )
    })

    it('keeps webhook payloads out of verbose logs', async () => {
      // Arrange
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const waitUntilPromises: Promise<unknown>[] = []
      const ctx: ExecutionContext = {
        waitUntil: (promise: Promise<unknown>) => {
          waitUntilPromises.push(promise)
        },
        passThroughOnException: vi.fn(),
        props: {},
      }
      const req = createSignedWebhookRequest({
        action: 'closed',
        installation: { id: 1337 },
        pull_request: { number: 9, title: 'Update the configuration', body: 'payload-only text' },
        repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
      })

      // Act
      await workerHandler.fetch(req, { ...createTestEnv(), APP_VERBOSE: 'true' }, ctx)
      await Promise.all(waitUntilPromises)

      // Assert
      expect(log).toHaveBeenCalledWith('pull_request (test-ray-id)')
      expect(JSON.stringify(log.mock.calls)).not.toContain('payload-only text')
    })

    describe('review content in logs', () => {
      const patch = '+const contentOnlyMarker = 1'
      const answer = 'Answer-only remark about the change.'

      const spyOnConsole = () =>
        (['log', 'info', 'debug', 'warn', 'error'] as const).map((method) =>
          vi.spyOn(console, method).mockImplementation(() => {}),
        )

      const stubGitHubAndProvider = () =>
        vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
          const url = typeof input === 'string' ? input : input.toString()
          const json = (body: unknown, status = 200) =>
            new Response(JSON.stringify(body), {
              status,
              headers: { 'content-type': 'application/json' },
            })
          if (url.endsWith('/access_tokens')) {
            return json({ token: 'ghs_test', expires_at: '2099-01-01T00:00:00Z' }, 201)
          }
          if (url.endsWith('/pulls/9/files')) return json([{ filename: 'src/a.mts', patch }])
          if (url.endsWith('/chat/completions')) {
            return json({
              id: 'chatcmpl-1',
              choices: [{ message: { role: 'assistant', content: answer } }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            })
          }
          if (url.endsWith('/issues/9/comments') && init?.method === 'GET') return json([])
          if (url.endsWith('/issues/9/comments')) return json({ id: 1 }, 201)
          throw new Error(`Unexpected request to ${url}`)
        })

      const reviewOpenedPullRequest = async (env: Env) => {
        const waitUntilPromises: Promise<unknown>[] = []
        const ctx: ExecutionContext = {
          waitUntil: (promise: Promise<unknown>) => {
            waitUntilPromises.push(promise)
          },
          passThroughOnException: vi.fn(),
          props: {},
        }
        const req = createSignedWebhookRequest({
          action: 'opened',
          installation: { id: 1337 },
          pull_request: { number: 9, title: 'Add support for configurable model', body: '' },
          repository: { name: 'reviewer', owner: { login: 'webbertakken' } },
        })
        await workerHandler.fetch(req, env, ctx)
        await Promise.all(waitUntilPromises)
      }

      it('logs sizes, never the prompt, diff or answer, with the provider in verbose mode', async () => {
        // Arrange
        const consoleSpies = spyOnConsole()
        stubGitHubAndProvider()
        const env = {
          ...createTestEnv(),
          MOCK_GPT: 'false',
          APP_VERBOSE: 'true',
          GPT_DEBUG: 'true',
        }

        // Act
        await reviewOpenedPullRequest(env as Env)

        // Assert
        const logged = JSON.stringify(consoleSpies.map((spy) => spy.mock.calls))
        expect(logged).not.toContain('contentOnlyMarker')
        expect(logged).not.toContain('Answer-only remark')
        expect(logged).toContain('Asking gpt-4o-mini to review 1 files')
        expect(logged).toContain(`gpt-4o-mini answered with ${answer.length} characters`)
      })

      it('logs no prompt content with the mock model', async () => {
        // Arrange
        const consoleSpies = spyOnConsole()
        stubGitHubAndProvider()

        // Act
        await reviewOpenedPullRequest({ ...createTestEnv(), APP_VERBOSE: 'true' })

        // Assert
        expect(JSON.stringify(consoleSpies.map((spy) => spy.mock.calls))).not.toContain(
          'contentOnlyMarker',
        )
      })
    })

    it('keeps the connection failure when GitHub sends no response', async () => {
      // Arrange
      const octokit = createGitHubClient({
        fetch: async () => {
          throw new Error('Network connection lost.')
        },
      })

      // Act
      const failure = await octokit.rest.pulls
        .listFiles({ owner: 'o', repo: 'r', pull_number: 1 })
        .catch((error: unknown) => error)

      // Assert
      expect(failure).toMatchObject({
        name: 'GitHubRequestError',
        message:
          'GET /repos/{owner}/{repo}/pulls/{pull_number}/files failed with 500: Network connection lost.',
        requestId: null,
      })
    })

    it('passes errors that carry no response status through unchanged', () => {
      // Arrange
      const error = new Error('Invalid private key')

      // Act
      const described = describeGitHubRequestError(error, { method: 'GET', url: '/app' })

      // Assert
      expect(described).toBe(error)
    })

    it('ignores unused webhook events without reporting exceptions', async () => {
      // Arrange
      const captureException = vi.fn()
      vi.spyOn(initSentryModule, 'initSentry').mockReturnValue({
        captureException,
        captureMessage: vi.fn(),
      } as never)
      const eventsToSkip = [
        'check_run',
        'installation',
        'issue_comment',
        'pull_request_review',
        'pull_request_review_comment',
        'pull_request_review_thread',
        'status',
      ]

      // Act & Assert
      for (const eventName of eventsToSkip) {
        const req = createSignedWebhookRequest({ action: 'created' }, eventName)
        const response = await workerHandler.fetch(req, createTestEnv(), createExecutionContext())
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('OK')
      }
      expect(captureException).not.toHaveBeenCalled()
    })

    it('acknowledges events it does not act on, including names it has never seen', async () => {
      // Arrange
      const captureException = vi.fn()
      vi.spyOn(initSentryModule, 'initSentry').mockReturnValue({
        captureException,
        captureMessage: vi.fn(),
      } as never)
      const log = vi.spyOn(console, 'log').mockImplementation(() => {})
      const eventsNotActedOn: Array<[string, Record<string, unknown>, string]> = [
        ['ping', { zen: 'Keep it logically awesome.' }, 'Ignored ping ('],
        ['fork', { forkee: {} }, 'Ignored fork ('],
        ['release', { action: 'published' }, 'Ignored release.published ('],
        ['sponsorship', { action: 'created' }, 'Ignored sponsorship.created ('],
        ['star', { action: 'created' }, 'Ignored star.created ('],
        ['a_future_event', { action: 'happened' }, 'Ignored a_future_event.happened ('],
      ]

      // Act & Assert
      for (const [eventName, payload, expectedLog] of eventsNotActedOn) {
        const req = createSignedWebhookRequest(payload, eventName)
        const response = await workerHandler.fetch(req, createTestEnv(), createExecutionContext())
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('OK')
        expect(captureException).not.toHaveBeenCalled()
        expect(log).toHaveBeenCalledWith(expect.stringContaining(expectedLog))
      }
    })

    it('returns 400 without reporting exceptions when webhook headers or JSON body are invalid', async () => {
      // Arrange
      const captureException = vi.fn()
      vi.spyOn(initSentryModule, 'initSentry').mockReturnValue({
        captureException,
        captureMessage: vi.fn(),
      } as never)

      const missingHeadersRequest = new Request('https://hooks.code-reviewer.net/', {
        method: 'POST',
        body: 'invalid-json-payload',
      }) as unknown as WorkerRequest

      const emptyBodyRequest = new Request('https://hooks.code-reviewer.net/', {
        method: 'POST',
        headers: {
          'CF-Ray': 'test-ray-id',
          'X-GitHub-Event': 'pull_request',
          'X-Hub-Signature-256': 'sha256=invalid',
        },
        body: '',
      }) as unknown as WorkerRequest

      const malformedJsonRequest = new Request('https://hooks.code-reviewer.net/', {
        method: 'POST',
        headers: {
          'CF-Ray': 'test-ray-id',
          'X-GitHub-Event': 'pull_request',
          'X-Hub-Signature-256': 'sha256=invalid',
          'Content-Type': 'application/json',
        },
        body: '{invalid-json',
      }) as unknown as WorkerRequest

      // Act
      const missingHeadersResponse = await workerHandler.fetch(
        missingHeadersRequest,
        createTestEnv(),
        createExecutionContext(),
      )
      const emptyBodyResponse = await workerHandler.fetch(
        emptyBodyRequest,
        createTestEnv(),
        createExecutionContext(),
      )
      const malformedJsonResponse = await workerHandler.fetch(
        malformedJsonRequest,
        createTestEnv(),
        createExecutionContext(),
      )

      // Assert
      expect(missingHeadersResponse.status).toBe(400)
      expect(await missingHeadersResponse.text()).toBe('Invalid event')
      expect(emptyBodyResponse.status).toBe(400)
      expect(await emptyBodyResponse.text()).toBe('Invalid request body')
      expect(malformedJsonResponse.status).toBe(400)
      expect(await malformedJsonResponse.text()).toBe('Invalid request body')
      expect(captureException).not.toHaveBeenCalled()
    })
  })
})
