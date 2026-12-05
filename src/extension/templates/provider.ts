import * as fs from "fs"
import * as Handlebars from "handlebars"
import * as os from "os"
import * as path from "path"

import { SYSTEM } from "../../common/constants"
import { messageOf } from "../../common/errors"
import { logger } from "../../common/logger"
import { DEFAULT_CONTEXT_BUDGET } from "../chat/context-files"
import { readWorkspaceFile } from "../utils"

import { defaultTemplates } from "./defaults"

/**
 * twinny's own Handlebars environment, so the helpers templates rely on are
 * there however many providers exist and whichever of them was initialised.
 */
const handlebars = Handlebars.create()
handlebars.registerHelper("eq", (a, b) => a == b)

/** Where a render keeps its `TemplateFiles`, among Handlebars' `@data`. */
const FILES = "twinnyFiles"

/**
 * `{{file "spec/models/user_spec.rb"}}`: the current text of a file, for
 * an example to follow or a document of conventions. A relative path is in
 * the workspace, as in an @ mention; an absolute path or one under `~/`
 * works too. A file that cannot be read gives "", so
 * `{{#if (file "…")}}` tests for one.
 */
handlebars.registerHelper("file", (...args: unknown[]) => {
  const options = args[args.length - 1] as Handlebars.HelperOptions
  const files = options.data?.[FILES] as TemplateFiles | undefined
  const filePath = args.length > 1 ? args[0] : undefined
  if (!files || typeof filePath !== "string" || !filePath.trim()) return ""
  return files.text(filePath.trim())
})

/** Reads a file a template names; rejects with the reason it cannot. */
export type TemplateFileReader = (filePath: string) => Promise<string>

/** A path under `~/` is in the home folder. */
export const expandHome = (filePath: string, home = os.homedir()): string =>
  /^~[\\/]/.test(filePath) ? path.join(home, filePath.slice(2)) : filePath

const readTemplateFile: TemplateFileReader = (filePath) =>
  readWorkspaceFile(expandHome(filePath))

/**
 * A render asks only for the files on the branches it takes, and a branch
 * can turn on a file read the round before
 * (`{{#if (file "a")}}{{file "b"}}{{/if}}`), so filling them all in can
 * take a few rounds. A file still asked for after the last is left empty.
 */
const MAX_FILE_ROUNDS = 4

/**
 * The files one render of a template asks for with `{{file "…"}}`.
 * Helpers cannot wait, so a render takes what has been read and notes
 * what has not; the provider reads those and renders again.
 */
class TemplateFiles {
  private readonly _texts = new Map<string, string>()
  private readonly _wanted = new Set<string>()

  constructor(
    private readonly _template: string,
    private readonly _read: TemplateFileReader
  ) {}

  /** The file's text once read; until then "", and it is read before the next render. */
  public text(filePath: string): string {
    const text = this._texts.get(filePath)
    if (text === undefined) this._wanted.add(filePath)
    return text ?? ""
  }

  /** Reads what the last render asked for; false when it asked for nothing new. */
  public async load(): Promise<boolean> {
    const wanted = [...this._wanted]
    this._wanted.clear()
    if (!wanted.length) return false
    await Promise.all(
      wanted.map(async (filePath) => {
        this._texts.set(filePath, await this.read(filePath))
      })
    )
    return true
  }

  /**
   * A file's text, cut to what one file attached to a chat may hold; ""
   * when it cannot be read. A missing file is only noted: a template may
   * be testing for it.
   */
  private async read(filePath: string): Promise<string> {
    try {
      const text = await this._read(filePath)
      const limit = DEFAULT_CONTEXT_BUDGET.maxEntryChars
      if (text.length <= limit) return text
      return `${text.slice(0, limit)}\n[truncated: ${text.length - limit} more characters not shown]`
    } catch (error) {
      const message = `The template "${this._template}" could not read ${filePath}: ${messageOf(error)}`
      if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") logger.info(message)
      else logger.warn(message)
      return ""
    }
  }
}

const EXTENSION = ".hbs"

/**
 * Compiled templates by source text. Completions render the FIM template on
 * every keystroke; an edited file is simply a new key. Bounded so a long
 * session of edits cannot grow it without end.
 */
const compiled = new Map<string, HandlebarsTemplateDelegate>()
const MAX_COMPILED = 64

const compile = (source: string): HandlebarsTemplateDelegate => {
  let template = compiled.get(source)
  if (!template) {
    if (compiled.size >= MAX_COMPILED) compiled.clear()
    // Prompts go to a model, not a browser: nothing should be HTML-escaped.
    template = handlebars.compile(source, { noEscape: true })
    compiled.set(source, template)
  }
  return template
}

const builtIn = (name: string): string | undefined =>
  defaultTemplates.find((template) => template.name === name)?.template

/** A system message: "system" itself, or the per-template "<name>-system". */
const isSystemTemplate = (name: string) =>
  name === SYSTEM || name.endsWith(`-${SYSTEM}`)

/** Built-in templates the chat cannot offer as a button (see `interactive`). */
const NON_INTERACTIVE = new Set(
  defaultTemplates
    .filter((template) => !template.interactive)
    .map((template) => template.name)
)

/**
 * The prompts twinny sends, as Handlebars templates. Each one is read from
 * `<basePath>/<name>.hbs`, where the developer can edit it, and falls back
 * to the built-in copy when the file is missing, empty or will not render.
 * A template's `{{systemMessage}}` is `<name>-system.hbs` when there is
 * one, otherwise `system.hbs`, and `{{file "…"}}` is the text of the file
 * it names, read by `readFile`.
 */
export class TemplateProvider {
  private readonly _basePath: string | undefined
  private readonly _readFile: TemplateFileReader

  constructor(basePath: string | undefined, readFile: TemplateFileReader = readTemplateFile) {
    this._basePath = basePath
    this._readFile = readFile
  }

  /** Creates the template folder and writes any built-in template missing from it. */
  public init() {
    if (!this._basePath) return
    try {
      fs.mkdirSync(this._basePath, { recursive: true })
    } catch (error) {
      logger.error(`Could not create the template folder ${this._basePath}: ${error}`)
      return
    }
    for (const { name, template } of defaultTemplates) {
      try {
        // "wx" never overwrites: the developer's edits are theirs.
        fs.writeFileSync(this.fileFor(name) as string, template, { encoding: "utf8", flag: "wx" })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          logger.warn(`Could not write the default template "${name}": ${error}`)
        }
      }
    }
  }

  /** The system message for a template: its own, the shared one, or none. */
  public async readSystemMessageTemplate(templateName?: string): Promise<string> {
    const own =
      templateName && !isSystemTemplate(templateName)
        ? await this.readSource(`${templateName}-${SYSTEM}`)
        : undefined
    return own ?? (await this.readSource(SYSTEM)) ?? ""
  }

  /**
   * Renders a template with `data`, plus `systemMessage` unless the caller
   * supplied one. Never throws: an unknown or broken template gives "" and a
   * line in the log, and callers say so in their own terms.
   */
  public async readTemplate<T extends object>(
    templateName: string,
    data: T
  ): Promise<string> {
    const [source, systemMessage] = await Promise.all([
      this.readSource(templateName),
      this.readSystemMessageTemplate(templateName)
    ])
    if (source === undefined) {
      logger.warn(`No template named "${templateName}"`)
      return ""
    }

    const context: Record<string, unknown> = { ...(data as Record<string, unknown>) }
    if (context.systemMessage == null) context.systemMessage = systemMessage
    try {
      return await this.render(templateName, source, context)
    } catch (error) {
      const fallback = builtIn(templateName)
      logger.error(
        `The template "${templateName}" did not render` +
          (fallback !== undefined && fallback !== source ? "; using the built-in one" : "") +
          `: ${messageOf(error)}`
      )
      if (fallback === undefined || fallback === source) return ""
      try {
        return await this.render(templateName, fallback, context)
      } catch {
        return ""
      }
    }
  }

  /**
   * The templates the chat offers as code actions: every file in the folder
   * except system messages and the built-ins another feature fills in.
   */
  public listTemplates(): string[] {
    if (!this._basePath) return []
    let files: string[]
    try {
      files = fs.readdirSync(this._basePath, "utf8")
    } catch {
      return []
    }
    return files
      .filter((file) => file.endsWith(EXTENSION))
      .map((file) => file.slice(0, -EXTENSION.length))
      .filter((name) => !NON_INTERACTIVE.has(name) && !isSystemTemplate(name))
      .sort((a, b) => a.localeCompare(b))
  }

  /**
   * Renders until every file the template asks for has been read; a
   * template that asks for none renders once.
   */
  private async render(
    templateName: string,
    source: string,
    context: Record<string, unknown>
  ): Promise<string> {
    const template = compile(source)
    const files = new TemplateFiles(templateName, this._readFile)
    const data = { [FILES]: files }
    let text = template(context, { data })
    for (let round = 0; round < MAX_FILE_ROUNDS && (await files.load()); round++) {
      text = template(context, { data })
    }
    return text
  }

  /** Where a template lives on disk; undefined for names that are not plain file names. */
  private fileFor(name: string): string | undefined {
    if (!this._basePath || !name || path.basename(name) !== name) return undefined
    return path.join(this._basePath, `${name}${EXTENSION}`)
  }

  /**
   * A template's text: the developer's file, or the built-in copy when the
   * file is missing or blank. Undefined when neither exists.
   */
  private async readSource(name: string): Promise<string | undefined> {
    const file = this.fileFor(name)
    let text: string | undefined
    if (file) {
      try {
        text = await fs.promises.readFile(file, "utf8")
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          logger.warn(`Could not read the template ${file}: ${error}`)
        }
      }
    }
    if (text?.trim()) return text
    return builtIn(name) ?? text
  }
}
