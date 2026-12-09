import type { EmitterWebhookEvent } from '@octokit/webhooks'
import { createPullRequestActions } from './PullRequestActions.mjs'
import type { Config } from '../config/config.mjs'

export type Controller = ReturnType<typeof createController>

type PullRequestEvent = EmitterWebhookEvent<'pull_request'>

export const createController = (config: Config, installationId: number) => {
  /**
   * Leaves the pull request with a comment even when the code could not be reviewed, then
   * raises that failure so it is reported once.
   */
  const review = async (event: PullRequestEvent, { includeCode }: { includeCode: boolean }) => {
    const pr = createPullRequestActions(event, installationId, config)
    await pr.reviewTitleAndDescription()
    const codeReview = includeCode ? await pr.reviewCodeChanges() : { ok: true as const }
    await pr.placeOrUpdateComment()
    if (!codeReview.ok) throw codeReview.error
  }

  return {
    async onSynchronise(event: EmitterWebhookEvent<'pull_request.synchronize'>) {
      console.log('PullRequest.onSynchronise')
      await review(event, { includeCode: true })
    },

    async onOpened(event: EmitterWebhookEvent<'pull_request.opened'>) {
      console.log('PullRequest.onOpened')
      await review(event, { includeCode: true })
    },

    async onReopened(event: EmitterWebhookEvent<'pull_request.reopened'>) {
      console.log('PullRequest.onReopened')
      await review(event, { includeCode: true })
    },

    async onEdited(event: EmitterWebhookEvent<'pull_request.edited'>) {
      console.log('PullRequest.onEdited, only reviewing title and description')
      await review(event, { includeCode: false })
    },
  }
}
