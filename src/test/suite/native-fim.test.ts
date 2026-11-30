import * as assert from "assert"
import * as http from "http"
import { AddressInfo } from "net"

import { API_PROVIDERS, FIM_TEMPLATE_FORMAT } from "../../common/constants"
import { FimPromptTemplate, TwinnyProvider } from "../../common/types"
import {
  getFimPrompt,
  getFimTemplateRepositoryLevel
} from "../../extension/completion/fim-templates"
import { readText } from "../../extension/inference"
import { HttpInferenceProvider } from "../../extension/inference/adapters/http"
import { splitFimPrompt } from "../../extension/inference/adapters/native-fim"
import { FimRequest } from "../../extension/inference/types"
import { parseFimRequest } from "../../protocol"

const prefix = "Paragraph A\nSome "
const suffix = "\nParagraph B\n"

const args = (overrides: Partial<FimPromptTemplate> = {}): FimPromptTemplate => ({
  contextFiles: [{ name: "other.ts", text: "const other = 1" }],
  header: "// Path: posts.ts \n",
  prefixSuffix: { prefix, suffix },
  language: "typescript",
  fileName: "posts.ts",
  repoName: "blog",
  ...overrides
})

const MARKERS = /fim[▁_]|<PRE>|<SUF>|<MID>|\[PREFIX\]|\[SUFFIX\]|file_sep|repo_name/

suite("Native FIM endpoints", () => {
  for (const format of [
    FIM_TEMPLATE_FORMAT.deepseek,
    FIM_TEMPLATE_FORMAT.codestral,
    FIM_TEMPLATE_FORMAT.codellama
  ]) {
    test(`takes the ${format} markers off and keeps the context and header`, () => {
      const prompt = getFimPrompt("m", format, args())
      const sides = splitFimPrompt({ prompt, prefix, suffix })
      // What the same template sends at the end of a file, where it has no markers.
      const body = getFimPrompt("m", format, args({ prefixSuffix: { prefix, suffix: "" } }))
      assert.deepStrictEqual(sides, { prompt: body, suffix })
      assert.ok(sides.prompt.includes("const other = 1"))
    })
  }

  for (const format of [
    FIM_TEMPLATE_FORMAT.codeqwen,
    FIM_TEMPLATE_FORMAT.codegemma,
    FIM_TEMPLATE_FORMAT.starcoder
  ]) {
    test(`sends only the sides of the hole for ${format} with separated context`, () => {
      const prompt = getFimPrompt("m", format, args())
      assert.deepStrictEqual(splitFimPrompt({ prompt, prefix, suffix }), { prompt: prefix, suffix })
      const alone = getFimPrompt("m", format, args({ contextFiles: [] }))
      const sides = splitFimPrompt({ prompt: alone, prefix, suffix })
      assert.deepStrictEqual(sides, { prompt: `// Path: posts.ts \n${prefix}`, suffix })
      assert.ok(!MARKERS.test(sides.prompt))
    })
  }

  test("sends only the sides of the hole for a repository-level prompt", () => {
    const prompt = getFimTemplateRepositoryLevel(args(), "deepseek-flash")
    assert.deepStrictEqual(splitFimPrompt({ prompt, prefix, suffix }), { prompt: prefix, suffix })
  })

  test("falls back to the sides when the suffix in the prompt differs", () => {
    for (const format of [FIM_TEMPLATE_FORMAT.deepseek, FIM_TEMPLATE_FORMAT.codestral]) {
      const prompt = getFimPrompt("m", format, args())
      assert.deepStrictEqual(splitFimPrompt({ prompt, prefix, suffix: "\nelse" }), {
        prompt: prefix,
        suffix: "\nelse"
      })
    }
  })

  test("leaves unmarked prompts, probes, blank suffixes and chat turns alone", () => {
    const custom = `before: ${prefix} after: ${suffix}`
    assert.deepStrictEqual(splitFimPrompt({ prompt: custom, prefix, suffix }), { prompt: custom })
    assert.deepStrictEqual(splitFimPrompt({ prompt: "probe" }), { prompt: "probe" })
    assert.deepStrictEqual(splitFimPrompt({ prompt: "p", prefix: "p", suffix: " \n" }), { prompt: "p" })
    const prompt = getFimPrompt("m", FIM_TEMPLATE_FORMAT.deepseek, args())
    const messages: FimRequest["messages"] = [{ role: "user", content: prompt }]
    assert.deepStrictEqual(splitFimPrompt({ prompt, prefix, suffix, messages }), { prompt })
    // With no raw prefix there is nothing to send in its place.
    const repository = getFimTemplateRepositoryLevel(args())
    assert.deepStrictEqual(splitFimPrompt({ prompt: repository, suffix }), { prompt: repository })
  })

  suite("on the wire", () => {
    let server: http.Server
    let received: Record<string, unknown>[]

    setup(async () => {
      received = []
      server = http.createServer((request, response) => {
        let text = ""
        request.on("data", (chunk) => (text += chunk))
        request.on("end", () => {
          received.push(JSON.parse(text))
          response.writeHead(200, { "Content-Type": "text/event-stream" })
          response.end("data: {\"choices\":[{\"text\":\"fill\"}]}\n\ndata: [DONE]\n\n")
        })
      })
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    })

    teardown(() => new Promise<void>((resolve) => server.close(() => resolve())))

    const send = async (provider: string, request: FimRequest) => {
      const config: TwinnyProvider = {
        apiHostname: "127.0.0.1",
        apiPath: "/completions",
        apiPort: (server.address() as AddressInfo).port,
        apiProtocol: "http",
        id: "native",
        label: "native",
        modelName: "m",
        provider,
        type: "fim"
      }
      assert.strictEqual(await readText(new HttpInferenceProvider(config).fim(request)), "fill")
      return received[received.length - 1]
    }

    test("DeepSeek and Mistral get prompt and suffix, through a gateway's parser too", async () => {
      for (const [provider, format] of [
        [API_PROVIDERS.Deepseek, FIM_TEMPLATE_FORMAT.deepseek],
        [API_PROVIDERS.Mistral, FIM_TEMPLATE_FORMAT.codestral]
      ]) {
        const prompt = getFimPrompt("m", format, args())
        const request = { model: "m", prompt, prefix, suffix }
        for (const sent of [request, parseFimRequest(request)]) {
          const body = await send(provider, sent)
          assert.strictEqual(body.suffix, suffix)
          assert.ok(String(body.prompt).endsWith(prefix))
          assert.ok(String(body.prompt).includes("const other = 1"))
          assert.ok(!MARKERS.test(String(body.prompt)))
        }
      }
    })

    test("no suffix is sent at the end of a file", async () => {
      const body = await send(API_PROVIDERS.Deepseek, { model: "m", prompt: prefix, prefix, suffix: "" })
      assert.strictEqual(body.prompt, prefix)
      assert.strictEqual("suffix" in body, false)
    })

    test("other servers still get the marked prompt", async () => {
      const prompt = getFimPrompt("m", FIM_TEMPLATE_FORMAT.deepseek, args())
      for (const provider of [API_PROVIDERS.OpenRouter, API_PROVIDERS.OpenAICompatible, API_PROVIDERS.Ollama]) {
        const body = await send(provider, { model: "m", prompt, prefix, suffix })
        assert.strictEqual(body.prompt, prompt)
        assert.strictEqual("suffix" in body, false)
      }
    })
  })
})
