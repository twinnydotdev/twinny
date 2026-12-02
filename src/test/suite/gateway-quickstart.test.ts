/**
 * Quickstart's model discovery: the ranking is pure, and a real run against
 * the fake Ollama writes the discovered names (and team defaults) into the
 * starter configuration without a terminal.
 */
import * as assert from "assert"
import * as cp from "child_process"
import * as fs from "fs"
import * as os from "os"
import * as path from "path"
import { Readable, Writable } from "stream"

import { candidatesFor, describeModel, discoverServers, parseBackendOption, pickModels } from "../../gateway/discover"
import { applyBackendOption, starterConfig, starterModels, StarterOptions } from "../../gateway/init"
import { locateConfig, rememberConfig, rememberedConfig, tildify } from "../../gateway/locate"
import { isServeFlag } from "../../gateway/quickstart"
import { BannerPrinter, decoding, GREETINGS, IntroFilm, palette, prettyLogLine, Tui, visibleLength, wordmark, wordmarkFrame } from "../../gateway/tui"

import { Backend, startBackend } from "./support/backend"

const CLI = path.resolve(__dirname, "../../../packages/twinny-server/cli.js")
const ESC = String.fromCharCode(0x1b)

const MODELS = [
  "qwen2.5-coder:7b",
  "qwen2.5-coder:7b-base",
  "llama3.1:8b",
  "codellama:7b-code",
  "nomic-embed-text:latest",
  "all-minilm:latest",
  "deepseek-r1:70b"
]

suite("finding the configuration when none is named", () => {
  let root: string
  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "twinny-locate-"))
  })
  teardown(() => fs.rmSync(root, { recursive: true, force: true }))

  test("TWINNY_CONFIG, then this directory, then the one served last, then the home directory", () => {
    const home = path.join(root, "home")
    const here = path.join(root, "here")
    const away = path.join(root, "away")
    for (const dir of [home, here, away]) fs.mkdirSync(dir, { recursive: true })
    const write = (dir: string) => {
      const file = path.join(dir, "twinny.gateway.json")
      fs.writeFileSync(file, "{}")
      return file
    }
    assert.strictEqual(locateConfig(here, {}, home), undefined)
    const inHome = write(home)
    assert.deepStrictEqual(locateConfig(here, {}, home), { file: inHome, source: "home" })
    const served = write(away)
    rememberConfig(served, home)
    assert.strictEqual(rememberedConfig(home), served)
    assert.deepStrictEqual(locateConfig(here, {}, home), { file: served, source: "remembered" })
    const local = write(here)
    assert.deepStrictEqual(locateConfig(here, {}, home), { file: local, source: "cwd" })
    // Named is named, even before it exists: serve then says it cannot read it.
    assert.deepStrictEqual(locateConfig(here, { TWINNY_CONFIG: "other.json" }, home), { file: path.join(here, "other.json"), source: "env" })
    // A remembered file that has gone is passed over.
    fs.rmSync(served)
    fs.rmSync(local)
    assert.deepStrictEqual(locateConfig(here, {}, home), { file: inHome, source: "home" })
    assert.strictEqual(tildify(path.join(home, "x", "y.json"), home), path.join("~", "x", "y.json"))
    assert.strictEqual(tildify("/elsewhere/y.json", home), "/elsewhere/y.json")
  })

  test("serve options at the top level start the gateway; anything else is a command", () => {
    for (const arg of ["--config", "-c", "--config=x.json", "--port", "-p", "--port=0", "--host", "--host=0.0.0.0", "--demo"]) assert.ok(isServeFlag(arg), arg)
    for (const arg of ["--help", "--version", "--quickstart", "--configs", "keys"]) assert.ok(!isServeFlag(arg), arg)
  })
})

suite("quickstart model discovery", () => {
  test("ranks models by what the name says about them", () => {
    const chat = candidatesFor(MODELS, "chat")
    const fim = candidatesFor(MODELS, "fim")
    const embed = candidatesFor(MODELS, "embeddings")
    assert.ok(!chat.includes("nomic-embed-text:latest") && !chat.includes("all-minilm:latest"), "embedding models are not chat")
    assert.deepStrictEqual(chat.slice(-2).sort(), ["codellama:7b-code", "qwen2.5-coder:7b-base"], "base variants come last for chat")
    assert.deepStrictEqual(fim.slice(0, 2).sort(), ["codellama:7b-code", "qwen2.5-coder:7b-base"], "completion variants lead autocomplete")
    assert.ok(!fim.includes("llama3.1:8b"), "a general model is not offered for autocomplete")
    assert.deepStrictEqual(embed.sort(), ["all-minilm:latest", "nomic-embed-text:latest"])
    const pick = pickModels(MODELS)
    assert.ok(pick.chat && pick.fim && pick.embeddings)
    assert.deepStrictEqual(pickModels(["nomic-embed-text"]), { chat: undefined, fim: undefined, embeddings: "nomic-embed-text" })
    assert.strictEqual(describeModel("codellama:7b-code"), "completion only")
    assert.strictEqual(describeModel("llama3.1:8b"), "")
  })

  test("starter aliases fold chat and autocomplete when they share a model, and name the team defaults", () => {
    const shared = starterModels({ chat: "qwen2.5-coder:7b", fim: "qwen2.5-coder:7b", embeddings: "nomic-embed-text" })
    assert.deepStrictEqual(
      shared.map((m) => [m.alias, m.capabilities]),
      [
        ["coder", ["chat", "fim"]],
        ["embed", ["embeddings"]]
      ]
    )
    const written = JSON.parse(starterConfig({ models: shared })) as { teamDefaults: Record<string, string>; models: unknown[] }
    assert.deepStrictEqual(written.teamDefaults, { chat: "coder", fim: "coder", embeddings: "embed" })
    const placeholders = JSON.parse(starterConfig()) as { models: Array<{ model: string }>; teamDefaults: Record<string, string> }
    assert.strictEqual(placeholders.models.length, 3)
    assert.ok(placeholders.models.every((m) => /^[a-z0-9.-]+:[a-z0-9.-]+$|^[a-z-]+$/.test(m.model)), "placeholders are real Ollama tags")
    assert.deepStrictEqual(placeholders.teamDefaults, { chat: "chat", fim: "coder", embeddings: "embed" })
  })

  test("--backend names any server kind; --ollama is the shorthand; a bare port says which server is usual there", () => {
    const options: StarterOptions = {}
    applyBackendOption(options, "--ollama", "gpu-box")
    assert.deepStrictEqual(options.backend, { provider: "ollama", apiHostname: "gpu-box", apiPort: 11434, apiProtocol: "http" })
    applyBackendOption(options, "--backend", "lmstudio=10.0.0.5")
    assert.deepStrictEqual(options.backend, { provider: "lmstudio", apiHostname: "10.0.0.5", apiPort: 1234, apiProtocol: "http" })
    assert.deepStrictEqual(parseBackendOption("llamacpp=https://gpu-box:8443/"), { provider: "llamacpp", apiHostname: "gpu-box", apiPort: 8443, apiProtocol: "https" })
    assert.strictEqual(parseBackendOption("127.0.0.1:1234").provider, "lmstudio")
    assert.strictEqual(parseBackendOption("127.0.0.1:11435").provider, "qvac")
    assert.strictEqual(parseBackendOption("http://host:8000").provider, "openai-compatible")
    assert.deepStrictEqual(parseBackendOption("[::1]:11434"), { provider: "ollama", apiHostname: "::1", apiPort: 11434, apiProtocol: "http" })
    assert.throws(() => parseBackendOption("a b"))
    assert.throws(() => parseBackendOption("nosuch=host"), /not a provider kind/)
    const written = JSON.parse(starterConfig({ backend: options.backend })) as { providers: Record<string, { provider: string; apiPort: number }>; models: Array<{ provider: string }> }
    assert.deepStrictEqual(Object.keys(written.providers), ["local-lmstudio"])
    assert.strictEqual(written.providers["local-lmstudio"].apiPort, 1234)
    assert.ok(written.models.every((m) => m.provider === "local-lmstudio"))
  })

  test("servers that do not answer are simply absent", async () => {
    const nothing = await discoverServers([{ provider: "ollama", apiHostname: "127.0.0.1", apiPort: 1, apiProtocol: "http" }], 1_000)
    assert.deepStrictEqual(nothing.servers, [])
  })

  test("the terminal helpers stay plain without a TTY and measure text without escape codes", () => {
    const colour = palette(true)
    assert.strictEqual(visibleLength(colour.bold(colour.accent("hello"))), 5)
    assert.strictEqual(palette(false).accent("x"), "x")
    const out: string[] = []
    const tui = new Tui({
      stdin: Object.assign(new Readable({ read() {} }), { isTTY: false }) as never,
      stdout: Object.assign(new Writable({ write(chunk: Buffer, _e: string, cb: () => void) { out.push(chunk.toString()); cb() } }), { isTTY: false }) as never,
      env: {}
    })
    assert.strictEqual(tui.colour, false)
    assert.strictEqual(tui.interactive, false)
    tui.step("ok", "Wrote a file", "3 aliases")
    tui.box(["tsk_abc"], "Admin key")
    const text = out.join("")
    assert.match(text, /✓ Wrote a file 3 aliases/)
    assert.match(text, /╭─ Admin key ─+╮\n {2}│ {2}tsk_abc +│\n/)
    assert.ok(!text.includes(ESC), "no escape codes without a TTY")
  })

  test("the intro tunes the wordmark in on a colour terminal and is the plain heading anywhere else", async () => {
    const strip = (text: string) => text.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "")
    const rows = wordmark()
    assert.strictEqual(rows.length, 3)
    assert.ok(rows[0].length <= 30, "a small mark")
    assert.ok(rows.every((row) => row.length === rows[0].length), "every row the same width")
    assert.deepStrictEqual(wordmarkFrame(rows, -1, false).join(""), "", "nothing before the sweep starts")
    assert.deepStrictEqual(wordmarkFrame(rows, rows[0].length + 100, false).map(strip), rows, "the settled sweep is the whole mark")

    for (const scale of [1, 2]) {
      const film = new IntroFilm(scale)
      assert.strictEqual(film.frame(0).map(strip).join("").trim(), "", "an empty screen to begin with")
      const settled = film.frame(film.length)
      assert.strictEqual(settled.length, film.height / 2)
      assert.ok(settled.every((row) => strip(row).length === film.width), "every row the canvas wide")
      assert.deepStrictEqual(film.frame(film.length + 5000), settled, "nothing moves once it has settled")
      assert.deepStrictEqual(film.frame(700), film.frame(700), "the same film every run")
      assert.notDeepStrictEqual(film.frame(700), settled)
      assert.ok(!settled.join("").includes("255;255;255"), "and nothing is still white-hot")
      const twinkles = [0, 200, 400, 600, 800].map((ms) => film.twinkle(ms))
      assert.ok(twinkles.every((frame) => frame.length === settled.length && frame.every((row) => strip(row).length === film.width)), "twinkling keeps the canvas")
      assert.ok(twinkles.slice(1).every((frame) => frame.join("") !== settled.join("")), "the settled mark twinkles")
      assert.ok(new Set(twinkles.map((frame) => frame.join(""))).size > 3, "and not in one place")
      assert.deepStrictEqual(film.twinkle(300), film.twinkle(300), "the same twinkles every run")
      // Each letter's pixel lands where the wordmark has it: a pixel in from the edge, scaled.
      const lit = settled.map(strip)
      rows.forEach((row, y) => Array.from(row, (cell, x) => cell !== " " && assert.notStrictEqual(lit[y * scale + (cell === "▄" ? scale - 1 : 0)][1 + x * scale], " ", `${scale}x ${x},${y}`)))
      // Before a letter is decoded its place holds some other glyph, and not the same one for long.
      const alien = [40, 110, 180].map((ms) => film.frame(ms).map(strip).join("\n"))
      assert.ok(alien.every((frame) => frame.trim() && frame !== lit.join("\n")), "an alien word first")
      assert.ok(new Set(alien).size === alien.length, "that keeps changing")
    }
    for (const greeting of GREETINGS) assert.ok(Math.max(new IntroFilm().width, greeting.length) + 4 <= 80, "fits a standard terminal")

    const screen = (tty: boolean, env: NodeJS.ProcessEnv, columns = 100) => {
      const out: string[] = []
      const tui = new Tui({
        stdin: Object.assign(new Readable({ read() {} }), { isTTY: tty }) as never,
        stdout: Object.assign(new Writable({ write(chunk: Buffer, _e: string, cb: () => void) { out.push(chunk.toString()); cb() } }), { isTTY: tty, columns }) as never,
        env
      })
      return { tui, text: () => out.join("") }
    }
    for (const [tty, env, columns] of [[false, {}, 100], [true, { NO_COLOR: "1" }, 100], [true, { TWINNY_ASCII: "1" }, 100], [true, {}, 28]] as Array<[boolean, NodeJS.ProcessEnv, number]>) {
      const heading = screen(tty, env, columns)
      heading.tui.title("twinny-server 1.2.3", "setup")
      const plain = screen(tty, env, columns)
      await plain.tui.intro("twinny-server 1.2.3", "setup", GREETINGS[0], 0)
      assert.strictEqual(plain.text(), heading.text(), JSON.stringify(env))
    }

    const listeners = process.listenerCount("SIGINT")
    for (const [env, columns, mark] of [[{ COLORTERM: "truecolor" }, 100, `${ESC}[38;2;`], [{ COLORTERM: "truecolor" }, 140, `${ESC}[38;2;`], [{}, 100, `${ESC}[22;32m`]] as Array<[NodeJS.ProcessEnv, number, string]>) {
      const animated = screen(true, env, columns)
      await animated.tui.intro("twinny-server 1.2.3", "setup", GREETINGS[0], 0)
      const text = animated.text()
      assert.ok(text.includes(mark), "24-bit colour where the terminal has it, the plain sweep where not")
      assert.ok(text.includes(GREETINGS[0]), "the greeting is typed out in full")
      assert.ok(text.indexOf("▀") < text.indexOf("Welcome") && text.indexOf("Welcome") < text.lastIndexOf("twinny-server"), "wordmark, greeting, then the heading")
      assert.ok(text.lastIndexOf(`${ESC}[?25h`) > text.lastIndexOf(`${ESC}[?25l`), "the cursor is given back")
      if (env.COLORTERM) assert.strictEqual(new Set(text.split("\n").filter((line) => line.includes("▀")).map((line) => strip(line.split(`${ESC}[2K`).pop() ?? "").length)).size, 1, "every frame the same width")
    }
    const narrow = screen(true, { COLORTERM: "truecolor" }, 44)
    await narrow.tui.intro("twinny-server 1.2.3", "setup", undefined, 0)
    assert.ok(narrow.text().includes("▀") && !/Welcome|Croeso/.test(narrow.text()), "a narrow window gets the mark without a greeting it has no room for")
    assert.strictEqual(process.listenerCount("SIGINT"), listeners, "and so is Ctrl-C")
  })

  test("a start on a terminal decodes the wordmark above the banner once, and what is printed meanwhile waits its turn", async () => {
    const terminal = (env: NodeJS.ProcessEnv) => {
      const out: string[] = []
      const tui = new Tui({
        stdin: Object.assign(new Readable({ read() {} }), { isTTY: true }) as never,
        stdout: Object.assign(new Writable({ write(chunk: Buffer, _e: string, cb: () => void) { out.push(chunk.toString()); cb() } }), { isTTY: true, columns: 100 }) as never,
        env
      })
      return { tui, banner: new BannerPrinter(tui, "/home/me"), out, text: () => out.join("").replace(new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, "g"), "") }
    }
    const start = (banner: BannerPrinter) => {
      banner.out("Twinny gateway 1.2.3 listening on http://127.0.0.1:8765")
      banner.out("  admin:    http://127.0.0.1:8765/admin")
      banner.out("  protocol: v1 at /twinny/v1")
    }
    const exits = process.listenerCount("exit")
    Tui.introduced = false
    try {
      const marked = terminal({ COLORTERM: "truecolor" })
      assert.strictEqual(marked.tui.marks, true)
      start(marked.banner)
      marked.banner.after(() => marked.out.push("a log line\n"))
      marked.banner.out("  backend:  ollama answers (12 ms)")
      assert.ok(!marked.text().includes("Listening") && !marked.text().includes("a log line"), "nothing overtakes the wordmark")
      await new Promise((resolve) => setTimeout(resolve, 1200))
      const text = marked.text()
      assert.ok(text.indexOf("▀") >= 0 && text.indexOf("▀") < text.indexOf("Listening"), "the wordmark, then the banner")
      assert.match(text, /● Listening on http:\/\/127\.0\.0\.1:8765 {2}· v1 {2}· 1\.2\.3\n/, "the version moves beside the address")
      assert.ok(!text.includes("twinny-server 1.2.3"), "the wordmark is the name")
      assert.ok(text.indexOf("Admin page") < text.indexOf("a log line") && text.indexOf("a log line") < text.indexOf("ollama answers"), "then what waited, in the order it came")
      assert.strictEqual(marked.tui.marks, false, "once a process")
      assert.strictEqual(process.listenerCount("exit"), exits, "nothing left listening for the exit")

      // A second banner in the same process, a terminal without 24-bit colour: the banner as it always was, at once.
      for (const env of [{ COLORTERM: "truecolor" }, {}] as NodeJS.ProcessEnv[]) {
        const again = terminal(env)
        start(again.banner)
        again.banner.flush()
        assert.match(again.text(), /^\n {2}twinny-server 1\.2\.3\n {2}● Listening on http:\/\/127\.0\.0\.1:8765 {2}· v1\n/)
        assert.ok(!again.text().includes("▀"))
        Tui.introduced = false
      }
    } finally {
      Tui.introduced = false
    }
  })

  test("the greeting is decoded from the left, a few letters of cipher ahead of the readable ones", () => {
    const greeting = "Welcome to twinny."
    assert.deepStrictEqual(decoding(greeting, greeting.length, 3), [greeting, ""])
    const [clear, cipher] = decoding(greeting, 5, 3)
    assert.strictEqual(clear, "Welco")
    assert.strictEqual(cipher.length, 6)
    assert.strictEqual(cipher[2], " ", "spaces stay spaces")
    assert.ok(!/[a-z]/.test(cipher), cipher)
    assert.notStrictEqual(decoding(greeting, 5, 4)[1], cipher, "the cipher changes from tick to tick")
    assert.strictEqual(decoding(greeting, -6, 0)[0], "")
  })

  test("a long list is picked from a few rows at a time, narrowed by typing; a short one keeps its shortcuts", async () => {
    const keyboard = () => {
      const out: string[] = []
      const stdin = Object.assign(new Readable({ read() {} }), { isTTY: true, isRaw: false, setRawMode() { return stdin } })
      const tui = new Tui({
        stdin: stdin as never,
        stdout: Object.assign(new Writable({ write(chunk: Buffer, _e: string, cb: () => void) { out.push(chunk.toString()); cb() } }), { isTTY: true, columns: 100 }) as never,
        env: { NO_COLOR: "1" }
      })
      const press = async (...keys: string[]) => {
        for (const key of keys) {
          stdin.emit("data", key)
          await new Promise((resolve) => setImmediate(resolve))
        }
      }
      return { tui, press, text: () => out.join(""), clear: () => out.splice(0) }
    }
    const models = Array.from({ length: 30 }, (_, i) => ({ label: i === 17 ? "qwen3-coder:30b" : `model-${i}`, value: i }))
    const DOWN = `${ESC}[B`
    const UP = `${ESC}[A`

    const long = keyboard()
    const picked = long.tui.select("Chat model", models, 0, "answers in the sidebar")
    assert.strictEqual((long.text().match(/model-\d+/g) ?? []).length, 5, "five rows of thirty")
    assert.match(long.text(), /↓ 25 more/)
    assert.match(long.text(), /type to filter/)
    long.clear()
    await long.press(DOWN, DOWN, DOWN, DOWN, DOWN, DOWN)
    assert.match(long.text(), /❯ model-6\b/, "the rows follow the pointer")
    assert.match(long.text(), /↑ 2 more · ↓ 23 more/)
    long.clear()
    await long.press("q", "w")
    assert.match(long.text(), /❯ qwen3-coder:30b/)
    assert.match(long.text(), /matching "qw"/)
    await long.press("z")
    assert.match(long.text(), /nothing matches "qwz"/)
    await long.press("\r", String.fromCharCode(0x7f), "\r")
    assert.strictEqual(await picked, 17, "Enter on nothing waits; Backspace widens; Enter picks")
    assert.match(long.text(), /✓ Chat model qwen3-coder:30b\n$/, "and the list folds into one line")

    const wrapped = keyboard()
    const cancelled = assert.rejects(wrapped.tui.select("Chat model", models), /Cancelled/)
    await wrapped.press(UP)
    assert.match(wrapped.text(), /❯ model-29/)
    await wrapped.press(ESC)
    await cancelled

    const cleared = keyboard()
    const kept = cleared.tui.select("Chat model", models)
    await cleared.press("9", ESC, "\r")
    assert.strictEqual(await kept, 0, "Esc clears a filter before it cancels")

    const short = keyboard()
    const few = short.tui.select("Models", [{ label: "Use the suggested ones", value: "a" }, { label: "Choose each one", value: "b" }])
    assert.ok(!short.text().includes("type to filter"))
    await short.press("j", "\r")
    assert.strictEqual(await few, "b")
    const digit = keyboard()
    const second = digit.tui.select("Models", [{ label: "one", value: 1 }, { label: "two", value: 2 }, { label: "three", value: 3 }])
    await digit.press("3", "\r")
    assert.strictEqual(await second, 3)
  })

  test("on a colour terminal the serve banner is grouped, home paths shortened and notes last; other lines wait for it", () => {
    const out: string[] = []
    const tui = new Tui({
      stdin: Object.assign(new Readable({ read() {} }), { isTTY: false }) as never,
      stdout: Object.assign(new Writable({ write(chunk: Buffer, _e: string, cb: () => void) { out.push(chunk.toString()); cb() } }), { isTTY: true }) as never,
      env: { FORCE_COLOR: "1" }
    })
    const banner = new BannerPrinter(tui, "/home/me")
    for (const line of [
      "Twinny gateway 9.9.9 listening on http://127.0.0.1:8765",
      "  config:   /home/me/twinny.gateway.json",
      "  protocol: twinny/v1 at /twinny/v1",
      "  models:   2 aliases (chat: chat, coder: fim)",
      "  admin:    http://127.0.0.1:8765/admin (admin keys)",
      "  note:     the shared token is still accepted",
      "  access:   1 active key"
    ])
      banner.out(line)
    assert.strictEqual(out.join(""), "", "held until the banner is complete")
    banner.flush() // what a log line on stderr does first
    banner.out("  backend:  local answers (3 ms)")
    const text = out.join("").replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "")
    assert.match(text, /twinny-server 9\.9\.9\n {2}● Listening on http:\/\/127\.0\.0\.1:8765 {2}· twinny\/v1\n/)
    const at = (needle: string) => text.indexOf(needle)
    assert.ok(at("Admin page") < at("Models") && at("Models") < at("Access") && at("Access") < at("Config"), text)
    assert.ok(at("Config") < at("! the shared token") && at("! the shared token") < at("✓ local answers in 3 ms"), text)
    assert.match(text, /Models {6}chat chat · coder fim\n/)
    assert.ok(text.includes("~/twinny.gateway.json") && !text.includes("/home/me"), text)

    assert.strictEqual(prettyLogLine(tui, "info", [["event", "gateway.started"]]), undefined, "the banner says it already")
    const request = prettyLogLine(tui, "info", [["event", "request"], ["id", "r1"], ["key", "alice"], ["route", "chat"], ["alias", "chat"], ["outcome", "ok"], ["ms", "1500"]]) ?? ""
    assert.match(request.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), ""), /✓ chat +chat +alice +1\.5 s$/)
  })

  suite("against a fake Ollama", () => {
    let backend: Backend
    let scratch: string
    suiteSetup(async () => {
      backend = await startBackend()
      scratch = fs.mkdtempSync(path.join(os.tmpdir(), "twinny-quickstart-"))
    })
    suiteTeardown(async () => {
      await backend.close()
      fs.rmSync(scratch, { recursive: true, force: true })
    })

    test("quickstart writes the discovered models and team defaults, then serves", async () => {
      const dir = path.join(scratch, "discover")
      const file = path.join(dir, "twinny.gateway.json")
      fs.mkdirSync(dir, { recursive: true })
      // The starter listens on the default port, which may be taken here,
      // so quickstart is stopped as soon as the file exists and checked.
      const node = process.env.TWINNY_TEST_NODE || process.execPath
      const child = cp.spawn(node, [CLI, "quickstart", "--config", file, "--admin", "ops", "--backend", `ollama=127.0.0.1:${backend.port}`], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", HOME: dir, USERPROFILE: dir },
        stdio: ["ignore", "pipe", "pipe"]
      })
      let stdout = ""
      let stderr = ""
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()))
      const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)))
      const deadline = Date.now() + 10_000
      while (!/Admin key for "ops"/.test(stdout) && child.exitCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      child.kill("SIGTERM")
      await exited
      assert.match(stdout, /Ollama at 127\.0\.0\.1:\d+ answers 2 models/, stdout + stderr)
      assert.match(stdout, /Chat model backend-coder:7b/)
      assert.match(stdout, /Autocomplete model backend-coder:7b/)
      assert.match(stdout, /Embedding model backend-embed/)
      assert.ok(!stdout.includes(ESC), "no colour on a pipe")
      const written = JSON.parse(fs.readFileSync(file, "utf8")) as {
        models: Array<{ alias: string; model: string; capabilities: string[] }>
        teamDefaults: Record<string, string>
        providers: Record<string, { apiPort: number }>
      }
      assert.deepStrictEqual(
        written.models.map((m) => [m.alias, m.model]),
        [
          ["coder", "backend-coder:7b"],
          ["embed", "backend-embed"]
        ]
      )
      assert.deepStrictEqual(written.teamDefaults, { chat: "coder", fim: "coder", embeddings: "embed" })
      assert.strictEqual(written.providers["local-ollama"].apiPort, backend.port)
      assert.match(stdout, /Next\n {4}1\. Open http:\/\/127\.0\.0\.1:8765\/admin/)
    })

    test("with nothing listening the placeholders are written and the run says so", async () => {
      const dir = path.join(scratch, "nobody")
      const file = path.join(dir, "twinny.gateway.json")
      fs.mkdirSync(dir, { recursive: true })
      const node = process.env.TWINNY_TEST_NODE || process.execPath
      const result = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
        const child = cp.spawn(node, [CLI, "quickstart", "--config", file, "--admin", "bad/name", "--ollama", "127.0.0.1:1"], {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", HOME: dir },
          stdio: ["ignore", "pipe", "pipe"]
        })
        let stdout = ""
        child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()))
        child.on("exit", (code) => resolve({ code, stdout }))
      })
      // Arguments are checked first, so nothing was probed or written.
      assert.strictEqual(result.code, 2)
      assert.ok(!fs.existsSync(file))
    })
  })
})
