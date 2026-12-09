import type { Request, ExecutionContext } from '@cloudflare/workers-types'
import { Env } from './config/env.mjs'
import { Config, createConfig } from './config/config.mjs'
import { Controller, createController } from './domain/Controller.mjs'
import { App as GitHubApp } from 'octokit'
import type { EmitterWebhookEventName } from '@octokit/webhooks'
import { WebhookEvent } from './domain/WebhookEvent.mjs'
import { initSentry } from './config/initSentry.mjs'
import {
  createGitHubClient,
  GitHubRequestError,
  isTransientUpstreamError,
  unwrapWebhookErrors,
} from './services/GitHub.mjs'
import { ModelProviderError } from './services/ModelProvider.mjs'

/** A failure that knows what a report and a log line may keep of it. */
const isDescribedFailure = (error: unknown): error is GitHubRequestError | ModelProviderError =>
  error instanceof GitHubRequestError || error instanceof ModelProviderError

export default {
  async fetch(request: Request, env: Env, context: ExecutionContext): Promise<Response> {
    // Config
    const config: Config = createConfig(env)
    const sentry = initSentry(config.sentry, request, context)
    const { verbose, veryVerbose } = config.app
    const report = (error: unknown) =>
      isDescribedFailure(error)
        ? sentry.captureException(error, { captureContext: error.sentryContext })
        : sentry.captureException(error)
    const loggable = (error: unknown) => (isDescribedFailure(error) ? error.logLine : error)

    try {
      // Show that service is healthy. Don't serve anything other than post
      if (request.method === 'GET') return new Response('OK', { status: 200 })
      if (request.method !== 'POST') return new Response('Invalid method', { status: 400 })

      // Event
      const id = request.headers.get('CF-Ray') || 'local'
      const signature = request.headers.get('X-Hub-Signature-256') || ''
      const eventName = request.headers.get('X-GitHub-Event') as EmitterWebhookEventName
      if (!eventName || !id || !signature) return new Response('Invalid event', { status: 400 })

      // Get request info
      const requestBody = await request.text()
      if (!requestBody) return new Response('Invalid request body', { status: 400 })

      // Log request (veryVerbose only)
      if (veryVerbose) {
        const requestHeaders = Object.fromEntries(request.headers)
        console.log('Request:', JSON.stringify(requestHeaders, null, 2), requestBody)
      }

      let requestPayload: Parameters<typeof WebhookEvent.create>[2]
      try {
        requestPayload = JSON.parse(requestBody)
      } catch {
        return new Response('Invalid request body', { status: 400 })
      }
      if (!requestPayload || typeof requestPayload !== 'object' || Array.isArray(requestPayload)) {
        return new Response('Invalid request body', { status: 400 })
      }
      const event = WebhookEvent.create(id, eventName, requestPayload)
      if (verbose) console.log(`Event: ${event.name} (${event.id})`)

      // Acknowledge every event the app does not act on; GitHub sends whatever it is subscribed to
      if (event.name !== 'pull_request') {
        const qualifiedName = [event.name, event.payload?.action].filter(Boolean).join('.')
        console.log(`Ignored ${qualifiedName} (${event.id})`)
        return new Response('OK', { status: 200 })
      }

      // GitHub App client
      const { appId, privateKey, webhooks, oauth } = config.gitHub.app
      const app = new GitHubApp({ appId, privateKey, webhooks, oauth })
      if (verbose) {
        app.webhooks.onAny((event) => console.log(`${event.name} (${event.id})`))
        app.webhooks.onError(({ name, event }) => console.error(`${name} (${event.id})`))
        console.log('App initialised')
      }

      // Verify request
      if (!(await app.webhooks.verify(requestBody, signature))) {
        console.warn(`Rejected ${event.name} (${event.id}): signature does not match`)
        return new Response('Invalid signature', { status: 401 })
      }
      if (verbose) console.log('Verified')

      // GitHub API client
      const { auth } = config.gitHub.api
      const topLevelClient = createGitHubClient({ auth })
      if (verbose) console.log('Top level API client initialised')

      // Installation ID
      const { owner, repo, repository } = WebhookEvent.getRepository(event)
      console.log(repository, owner, repo)
      let installationId = WebhookEvent.getInstallationId(event)
      if (!installationId) {
        const { data: installation } = await topLevelClient.apps.getRepoInstallation({
          owner,
          repo,
        })
        installationId = installation?.id || null
      }
      if (!installationId) return new Response(`No installation in ${repository}`, { status: 400 })
      if (verbose) console.log('Installation ID:', installationId)

      // Controller
      const controller: Controller = createController(config, installationId)
      app.webhooks.on('pull_request.synchronize', controller.onSynchronise)
      app.webhooks.on('pull_request.opened', controller.onOpened)
      app.webhooks.on('pull_request.reopened', controller.onReopened)
      app.webhooks.on('pull_request.edited', controller.onEdited)

      // Handle request
      context.waitUntil(
        app.webhooks
          // @ts-expect-error - find correct types
          .receive(event)
          .then(() => verbose && console.log('Event processed. 🎉'))
          .catch((error) => {
            if (isTransientUpstreamError(error)) {
              for (const cause of unwrapWebhookErrors(error)) {
                console.warn(
                  'Transient upstream gateway response while processing event:',
                  loggable(cause),
                )
              }
              return
            }
            for (const cause of unwrapWebhookErrors(error)) {
              console.error('Error while processing event.', loggable(cause))
              report(cause)
            }
          }),
      )

      // Respond
      if (verbose) console.log('Responding - 200')
      return new Response('{ ok: true }', { status: 200 })
    } catch (error) {
      if (isTransientUpstreamError(error)) {
        console.warn('Transient upstream gateway response:', loggable(error))
        return new Response('Upstream service unavailable', {
          status: 503,
          headers: { 'Retry-After': '5' },
        })
      }
      console.error('Error caught:', loggable(error))
      report(error)
      return new Response(`An error occurred ${error}`, { status: 500 })
    }
  },
}
