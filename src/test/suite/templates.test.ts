import * as assert from "assert"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { defaultTemplates } from "../../extension/templates/defaults"
import { expandHome, TemplateProvider } from "../../extension/templates/provider"

const builtIn = (name: string) =>
  defaultTemplates.find((template) => template.name === name)?.template as string

suite("Templates", () => {
  let dir: string
  let templates: TemplateProvider

  const write = (name: string, text: string) =>
    fs.writeFileSync(path.join(dir, `${name}.hbs`), text, "utf8")
  const remove = (name: string) => fs.rmSync(path.join(dir, `${name}.hbs`))

  setup(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "twinny-templates-")), "templates")
    templates = new TemplateProvider(dir)
    templates.init()
  })

  teardown(() => {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true })
  })

  suite("init", () => {
    test("creates the folder and writes every built-in template", () => {
      for (const { name, template } of defaultTemplates) {
        assert.strictEqual(fs.readFileSync(path.join(dir, `${name}.hbs`), "utf8"), template)
      }
    })

    test("never overwrites a template the developer edited", () => {
      write("explain", "Mine: {{{code}}}")
      templates.init()
      assert.strictEqual(fs.readFileSync(path.join(dir, "explain.hbs"), "utf8"), "Mine: {{{code}}}")
    })

    test("does nothing without a folder", () => {
      assert.doesNotThrow(() => new TemplateProvider(undefined).init())
    })
  })

  suite("readTemplate", () => {
    test("renders the developer's copy", async () => {
      write("explain", "Explain {{language}}: {{{code}}}")
      const prompt = await templates.readTemplate("explain", { code: "a < b", language: "ts" })
      assert.strictEqual(prompt, "Explain ts: a < b")
    })

    test("never HTML-escapes: prompts go to a model", async () => {
      const prompt = await templates.readTemplate("review", { title: "Fix <T> & friends", code: "" })
      assert.ok(prompt.includes("titled \"Fix <T> & friends\""), prompt)
    })

    test("uses the built-in copy without a folder", async () => {
      const prompt = await new TemplateProvider(undefined).readTemplate("commit-message", {
        code: "diff --git a/x b/x"
      })
      assert.ok(prompt.startsWith("Write a git commit message"), prompt)
      assert.ok(prompt.endsWith("diff --git a/x b/x"), prompt)
    })

    test("falls back to the built-in copy when the file is missing or blank", async () => {
      remove("refactor")
      const missing = await templates.readTemplate("refactor", { code: "x", language: "go" })
      write("refactor", "  \n")
      const blank = await templates.readTemplate("refactor", { code: "x", language: "go" })
      assert.ok(missing.startsWith("Refactor the following code"), missing)
      assert.strictEqual(blank, missing)
    })

    test("falls back to the built-in copy when the developer's will not render", async () => {
      write("explain", "{{#if code}}unclosed")
      const prompt = await templates.readTemplate("explain", { code: "x", language: "rust" })
      assert.ok(prompt.startsWith("Explain the following code"), prompt)
    })

    test("gives nothing for a broken template with no built-in", async () => {
      write("custom", "{{#each}}")
      assert.strictEqual(await templates.readTemplate("custom", {}), "")
    })

    test("gives nothing, promptly, for a template that does not exist", async () => {
      assert.strictEqual(await templates.readTemplate("no-such-template", { code: "x" }), "")
    })

    test("refuses names that reach outside the folder", async () => {
      fs.writeFileSync(path.join(path.dirname(dir), "secret.hbs"), "secret", "utf8")
      assert.strictEqual(await templates.readTemplate("../secret", {}), "")
    })

    test("still renders when system.hbs has been deleted", async () => {
      remove("system")
      write("custom", "[{{systemMessage}}] {{{code}}}")
      const prompt = await templates.readTemplate("custom", { code: "x" })
      assert.strictEqual(prompt, `[${builtIn("system")}] x`)
    })

    test("renders a template the developer added", async () => {
      write("translate", "Translate to {{target}}: {{{code}}}")
      assert.strictEqual(
        await templates.readTemplate("translate", { code: "hi", target: "French" }),
        "Translate to French: hi"
      )
    })

    test("has the eq helper, whichever provider was initialised", async () => {
      write("custom", "{{#if (eq language 'python')}}py{{else}}other{{/if}}")
      const other = new TemplateProvider(dir)
      assert.strictEqual(await other.readTemplate("custom", { language: "python" }), "py")
      assert.strictEqual(await other.readTemplate("custom", { language: "go" }), "other")
    })

    test("picks up edits between renders", async () => {
      write("custom", "one")
      assert.strictEqual(await templates.readTemplate("custom", {}), "one")
      write("custom", "two")
      assert.strictEqual(await templates.readTemplate("custom", {}), "two")
    })
  })

  suite("system messages", () => {
    test("a template's own system message beats the shared one", async () => {
      write("system", "shared")
      write("custom", "{{systemMessage}}")
      assert.strictEqual(await templates.readTemplate("custom", {}), "shared")
      write("custom-system", "own")
      assert.strictEqual(await templates.readTemplate("custom", {}), "own")
    })

    test("the caller's systemMessage wins", async () => {
      write("custom", "{{systemMessage}}")
      assert.strictEqual(
        await templates.readTemplate("custom", { systemMessage: "given" }),
        "given"
      )
    })

    test("fim-system is empty by default, not the chat system prompt", async () => {
      assert.strictEqual(await templates.readSystemMessageTemplate("fim"), "")
    })

    test("without a folder, the built-in system prompt", async () => {
      assert.strictEqual(
        await new TemplateProvider(undefined).readSystemMessageTemplate("explain"),
        builtIn("system")
      )
    })
  })

  suite("file helper", () => {
    let reads: string[]

    /** A provider whose files are `texts`; every read is counted. */
    const withFiles = (texts: Record<string, string>) =>
      new TemplateProvider(dir, async (filePath) => {
        reads.push(filePath)
        if (!(filePath in texts)) throw new Error(`ENOENT: ${filePath}`)
        return texts[filePath]
      })

    setup(() => {
      reads = []
    })

    teardown(async () => {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors")
    })

    test("puts a file's text in the prompt", async () => {
      const example = path.join(path.dirname(dir), "user_spec.rb")
      fs.writeFileSync(example, "describe User do\n  before { sign_in }\nend\n", "utf8")
      write("add-tests", `Follow this example:\n{{file "${example}"}}\nTest:\n{{{code}}}`)
      assert.strictEqual(
        await templates.readTemplate("add-tests", { code: "class User; end", language: "ruby" }),
        "Follow this example:\ndescribe User do\n  before { sign_in }\nend\n\nTest:\nclass User; end"
      )
    })

    test("reads the editor's unsaved text, and a file not saved yet", async () => {
      const example = path.join(path.dirname(dir), "conventions.md")
      fs.writeFileSync(example, "on disk", "utf8")
      const draft = path.join(path.dirname(dir), "draft.md")
      write("custom", `{{file "${example}"}} | {{file "${draft}"}}`)

      const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(example))
      await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), "unsaved, "))
      const untitled = await vscode.window.showTextDocument(
        await vscode.workspace.openTextDocument(vscode.Uri.file(draft).with({ scheme: "untitled" }))
      )
      await untitled.edit((edit) => edit.insert(new vscode.Position(0, 0), "new"))
      try {
        assert.strictEqual(await templates.readTemplate("custom", {}), "unsaved, on disk | new")
      } finally {
        await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor")
        await vscode.window.showTextDocument(editor.document)
        await vscode.commands.executeCommand("workbench.action.revertAndCloseActiveEditor")
      }
    })

    test("does not take another version of the file, such as a diff view's, for it", async () => {
      const example = path.join(path.dirname(dir), "conventions.md")
      fs.writeFileSync(example, "working copy", "utf8")
      write("custom", `{{file "${example}"}}`)
      const provider = vscode.workspace.registerTextDocumentContentProvider("twinny-test-head", {
        provideTextDocumentContent: () => "last commit"
      })
      try {
        const head = await vscode.workspace.openTextDocument(vscode.Uri.file(example).with({ scheme: "twinny-test-head" }))
        assert.strictEqual(head.uri.fsPath, vscode.Uri.file(example).fsPath)
        assert.strictEqual(await templates.readTemplate("custom", {}), "working copy")
      } finally {
        provider.dispose()
      }
    })

    test("gives nothing for a file it cannot read, and the rest still renders", async () => {
      write("custom", `[{{file "${path.join(path.dirname(dir), "missing.md")}"}}] {{{code}}}`)
      assert.strictEqual(await templates.readTemplate("custom", { code: "x" }), "[] x")
    })

    test("renders once, reading nothing, when the template names no file", async () => {
      const provider = withFiles({})
      write("custom", "{{{code}}}")
      assert.strictEqual(await provider.readTemplate("custom", { code: "x" }), "x")
      assert.deepStrictEqual(reads, [])
    })

    test("reads each file once however often it is named", async () => {
      const provider = withFiles({ "a.md": "A" })
      write("custom", "{{file \"a.md\"}}{{#each items}}{{file \"a.md\"}}{{/each}}{{file \" a.md \"}}")
      assert.strictEqual(await provider.readTemplate("custom", { items: [1, 2] }), "AAAA")
      assert.deepStrictEqual(reads, ["a.md"])
    })

    test("tests for a file with #if, and follows a branch a file opens", async () => {
      const provider = withFiles({ "a.md": "yes", "b.md": "B" })
      write("custom", "{{#if (file \"a.md\")}}{{file \"b.md\"}}{{else}}none{{/if}}")
      assert.strictEqual(await provider.readTemplate("custom", {}), "B")
      assert.deepStrictEqual(reads, ["a.md", "b.md"])

      write("custom", "{{#if (file \"gone.md\")}}{{file \"b.md\"}}{{else}}none{{/if}}")
      assert.strictEqual(await provider.readTemplate("custom", {}), "none")
    })

    test("puts a file's text in as it is, not as a template", async () => {
      const provider = withFiles({ "a.hbs": "{{{code}}} & <b>" })
      write("custom", "{{file \"a.hbs\"}}")
      assert.strictEqual(await provider.readTemplate("custom", { code: "x" }), "{{{code}}} & <b>")
    })

    test("cuts a file longer than one attached to a chat may be", async () => {
      const provider = withFiles({ "big.txt": "x".repeat(60000) + "tail" })
      write("custom", "{{file \"big.txt\"}}")
      const prompt = await provider.readTemplate("custom", {})
      assert.ok(prompt.startsWith("x".repeat(60000)), prompt.slice(0, 20))
      assert.ok(prompt.endsWith("\n[truncated: 4 more characters not shown]"), prompt.slice(-60))
    })

    test("gives nothing, and reads nothing, without a path", async () => {
      const provider = withFiles({})
      write("custom", "[{{file}}{{file 3}}{{file \"\"}}{{file \"  \"}}{{file missing}}]")
      assert.strictEqual(await provider.readTemplate("custom", {}), "[]")
      assert.deepStrictEqual(reads, [])
    })

    test("a path under ~/ is in the home folder", () => {
      const home = path.join(path.sep, "home", "dev")
      assert.strictEqual(expandHome("~/notes/style.md", home), path.join(home, "notes", "style.md"))
      assert.strictEqual(expandHome("~\\style.md", home), path.join(home, "style.md"))
      assert.strictEqual(expandHome("docs/~/style.md", home), "docs/~/style.md")
      assert.strictEqual(expandHome("~other/style.md", home), "~other/style.md")
    })
  })

  suite("listTemplates", () => {
    test("lists only what the chat can offer, sorted", () => {
      write("translate", "{{{code}}}")
      write("systemd-unit", "{{{code}}}")
      write("translate-system", "own")
      fs.writeFileSync(path.join(dir, "notes.txt"), "not a template")

      const expected = [
        ...defaultTemplates.filter((template) => template.interactive).map(({ name }) => name),
        "systemd-unit",
        "translate"
      ].sort((a, b) => a.localeCompare(b))
      assert.deepStrictEqual(templates.listTemplates(), expected)
    })

    test("leaves out the review summary", () => {
      assert.ok(!templates.listTemplates().includes("review-summary"))
    })

    test("is empty without a folder, or when it is gone", () => {
      assert.deepStrictEqual(new TemplateProvider(undefined).listTemplates(), [])
      fs.rmSync(dir, { recursive: true })
      assert.deepStrictEqual(templates.listTemplates(), [])
    })
  })
})
