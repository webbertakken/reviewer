import { GitHub } from '../services/GitHub.mjs'
import type { EmitterWebhookEvent } from '@octokit/webhooks'
import { dedent } from 'ts-dedent'
import { Config } from '../config/config.mjs'
import { Gpt } from '../services/Gpt.mjs'
import { ModelProviderError } from '../services/ModelProvider.mjs'
import { WebhookEvent } from './WebhookEvent.mjs'

type Suggestions = {
  description: string
  code: string[]
  codeReviewUnavailable: boolean
}

export type CodeReviewOutcome = { ok: true } | { ok: false; error: ModelProviderError }

export const createPullRequestActions = (
  event: EmitterWebhookEvent<'pull_request'>,
  installationId: number,
  config: Config,
) => {
  const { verbose } = config.app
  const { number } = event.payload.pull_request
  const { owner, repo, repository } = WebhookEvent.getRepository(event)

  const gh: GitHub = new GitHub(config.gitHub.api, installationId, owner, repo)
  const gpt: Gpt = new Gpt(config.gpt, config.app.mockGpt)

  console.log(
    `Responding to PR: https://github.com/${repository}/pull/${number} (${installationId})`,
  )

  const suggestions: Suggestions = {
    description: '',
    code: [],
    codeReviewUnavailable: false,
  }

  return {
    suggestions,

    async reviewTitleAndDescription() {
      const { title, body } = event.payload.pull_request
      if (title.length < 10) {
        suggestions.description = "The title isn't very descriptive."
      } else if (!body || body.length < 100) {
        suggestions.description = 'The description could be more helpful.'
      }

      console.log('reviewTitleAndDescription')
    },

    async reviewCodeChanges(): Promise<CodeReviewOutcome> {
      if (verbose) console.log('reviewCodeChanges')

      // Gather information about the PR
      if (verbose) console.log(`Fetching changed files for #${number}...`)
      const changedFiles = await gh.getPrChangedFiles(number)
      console.log(changedFiles.length + ` files were updated in ${repository}#${number}`)

      // Get input from GPT
      const diff = changedFiles
        .map((file) => `# File: ${file.filename}\n# Changes:\n${file.patch}`)
        .join('\n\n')
        .slice(0, 1000)
      const prompt = `Answer in a maximum of 3 short sentences: What are the most important things (if any) that can be improved in the following code-diff: ${diff}`

      const { model } = config.gpt
      if (verbose) {
        console.log(
          `Asking ${model} to review ${changedFiles.length} files (${prompt.length} characters)`,
        )
      }

      let gptAnswer: string
      try {
        gptAnswer = (await gpt.ask(prompt)).text
      } catch (error) {
        if (!(error instanceof ModelProviderError)) throw error
        suggestions.codeReviewUnavailable = true
        return { ok: false, error }
      }

      if (!gptAnswer) throw Error('GPT did not return any answer.')
      if (verbose) console.log(`${model} answered with ${gptAnswer.length} characters`)

      suggestions.code.push(gptAnswer)
      return { ok: true }
    },

    async placeOrUpdateComment() {
      console.log('placeOrUpdateComment')

      const feedback: string[] = []

      if (suggestions.code.length >= 1) {
        const mostImportantComments = suggestions.code.slice(0, 3)
        feedback.push(mostImportantComments.join('\n'))
      }

      if (suggestions.codeReviewUnavailable) {
        feedback.push('<p>The code changes could not be reviewed this time.</p>')
      }

      if (suggestions.description) {
        feedback.push(`<p>${suggestions.description}</p>`)
      }

      if (feedback.length === 0) {
        feedback.push(`<p>Everything looks good!</p>`)
      }
      const comment = dedent`
      ## :wave: Hi there!

      ${feedback.join('\n\n')}

      <sub><sup>
      Automatically generated with the help of ${config.gpt.model}.
      Feedback? Please don't hesitate to drop me an email at [webber@takken.io](mailto:webber@takken.io).
      </sup></sub>
      `

      // Todo - debug access, in theory the code should work, but then stopped when upgrading to pkcs8 key
      console.log('before 11')
      const prReviews = await gh.getCommentsByUser(number, config.gitHub.app.handle)
      console.log('after 11')
      if (prReviews.length === 0) {
        console.log(`Submiting review for the first time at PR #${number}.`)
        await gh.placeComment(number, comment)
        return
      }

      // TODO - check if the bot review is the most recent
      console.log(`Updating review for PR #${number}.`)
      await gh.updateComment(prReviews[0].id, comment)

      console.log('Done!')

      return comment
    },
  }
}
