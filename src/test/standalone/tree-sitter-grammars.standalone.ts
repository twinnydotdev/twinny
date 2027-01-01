/**
 * Regression test for #620: the bundled Vue grammar must load with the
 * web-tree-sitter runtime. tree-sitter-wasms 0.1.11 shipped a Vue grammar
 * built with a C++ scanner that imported libc++ symbols the runtime does
 * not provide, so Parser.Language.load threw "TypeError: _ is not a function".
 */
import * as assert from "node:assert"
import * as fs from "node:fs"
import * as path from "node:path"
import { test } from "node:test"
import Parser from "web-tree-sitter"

const repoRoot = path.resolve(__dirname, "../../..")
const grammarPath = path.join(
  repoRoot,
  "out",
  "tree-sitter-wasms",
  "tree-sitter-vue.wasm"
)

test("the bundled Vue grammar loads and parses a single-file component", async () => {
  assert.ok(
    fs.existsSync(grammarPath),
    `missing ${grammarPath}; run npm run build first`
  )
  await Parser.init()
  const language = await Parser.Language.load(grammarPath)
  const parser = new Parser()
  parser.setLanguage(language)
  const tree = parser.parse(
    "<template>\n  <div>{{ msg }}</div>\n</template>\n<script setup>\nconst msg = 'hi'\n</script>\n"
  )
  assert.ok(tree)
  assert.strictEqual(tree.rootNode.type, "component")
  tree.delete()
})
