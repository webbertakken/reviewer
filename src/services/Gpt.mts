import { ChatGPTAPI, ChatMessage, SendMessageOptions } from 'chatgpt'
import { Config } from '../config/config.mjs'
import { createFetchWithUpstreamRetry } from './GitHub.mjs'
import { createModelProviderFetch } from './ModelProvider.mjs'

export class Gpt {
  private readonly client: ChatGPTAPI
  private readonly isMock: boolean
  private options: SendMessageOptions = {}

  constructor(config: Config['gpt'], isMock = false) {
    const { apiKey, model } = config

    this.isMock = isMock

    this.client = new ChatGPTAPI({
      apiKey,
      completionParams: { model },
      fetch: createModelProviderFetch({ model, baseFetch: createFetchWithUpstreamRetry() }),
    })
  }

  async ask(prompt: string): Promise<ChatMessage> {
    if (this.isMock) {
      console.log(`Using mock GPT for a ${prompt.length}-character prompt`)
      return {
        text: 'This is a mock response',
        id: 'mock-id',
        role: 'assistant',
      }
    }
    return this.client.sendMessage(prompt, this.options)
  }
}
