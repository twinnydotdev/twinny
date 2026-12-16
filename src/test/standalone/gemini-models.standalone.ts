/**
 * Gemini's rolling model aliases are documented model names but are not in
 * fluency.js's bundled catalogue. They should pass the client's validation
 * before a request is built, and genuinely unknown model names should not.
 */
import { models, TokenJS } from "fluency.js"
import * as assert from "node:assert"
import { test } from "node:test"

import { TwinnyProvider } from "../../common/types"
import {
  buildStreamingRequest,
  registerGeminiRollingAliases,
  supportsStreaming
} from "../../extension/inference/adapters/fluency"
import { ChatMessage } from "../../extension/inference/types"

const gemini = (modelName: string): TwinnyProvider => ({
  id: "gemini",
  label: "Gemini",
  provider: "gemini",
  type: "chat",
  modelName
})

const messages: ChatMessage[] = [{ role: "user", content: "Hello" }]

test("Gemini rolling aliases are accepted before the request is built", () => {
  const client = new TokenJS({ apiKey: "test-key" })
  registerGeminiRollingAliases(client)
  const provider = gemini("gemini-flash-latest")
  assert.ok(client.extendedModelExist("gemini", "gemini-flash-latest"))
  assert.ok((models.gemini.models as readonly string[]).includes("gemini-flash-latest"))
  assert.ok(supportsStreaming(provider))
  assert.strictEqual(buildStreamingRequest(provider, messages).model, "gemini-flash-latest")
})

test("A bogus Gemini model is still rejected", async () => {
  const client = new TokenJS({ apiKey: "test-key" })
  registerGeminiRollingAliases(client)
  await assert.rejects(
    client.chat.completions.create({
      provider: "gemini",
      model: "gemini-nonsense-latest",
      messages,
      stream: true
    } as never),
    /Invalid 'model' field: gemini-nonsense-latest/
  )
})
