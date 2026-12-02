/**
 * A small terminal toolkit for the CLI: colour, steps, a spinner, a boxed
 * message and two prompts (pick from a list, type a value). No dependencies,
 * so it bundles into the single-file `twinny-server`.
 *
 * Everything degrades: without a TTY (pipes, CI, tests) colour is off, the
 * spinner prints one line, and prompts are never shown, callers pick the
 * default instead. `NO_COLOR` and `TERM=dumb` turn colour off on a TTY too.
 */
import type { ReadStream, WriteStream } from "node:tty"

export interface TuiStreams {
  stdin: NodeJS.ReadStream & Partial<ReadStream>
  stdout: NodeJS.WriteStream & Partial<WriteStream>
  env: NodeJS.ProcessEnv
}

/** Built from code points so the source never holds raw control characters. */
const ESC = String.fromCharCode(0x1b)
const CTRL_C = String.fromCharCode(0x03)
const BACKSPACE = String.fromCharCode(0x7f)
const CSI = `${ESC}[`
/** Cursor up n lines; clear the line; hide and show the cursor. */
const up = (n: number) => `${CSI}${n}A`
const CLEAR = `${CSI}2K`
const HIDE = `${CSI}?25l`
const SHOW = `${CSI}?25h`
const ANSI = new RegExp(`${ESC}\\[[0-9;]*m`, "g")

const defaultStreams = (): TuiStreams => ({ stdin: process.stdin, stdout: process.stdout, env: process.env })

/** Colour on a terminal that wants it. `FORCE_COLOR` overrides, as elsewhere. */
export const wantsColour = ({ stdout, env }: Pick<TuiStreams, "stdout" | "env">): boolean => {
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "0") return true
  if (env.NO_COLOR !== undefined || env.TERM === "dumb") return false
  return !!stdout.isTTY
}

/** Prompts need a keyboard and a screen; CI and pipes get the defaults. */
export const isInteractive = ({ stdin, stdout, env }: TuiStreams): boolean =>
  !!stdin.isTTY && !!stdout.isTTY && !env.CI && env.TERM !== "dumb"

export interface Palette {
  bold(text: string): string
  dim(text: string): string
  accent(text: string): string
  good(text: string): string
  bad(text: string): string
  warn(text: string): string
  info(text: string): string
  underline(text: string): string
}

const wrap = (open: number, close: number) => (text: string) => `${CSI}${open}m${text}${CSI}${close}m`
const plain = (text: string) => text

export const palette = (colour: boolean): Palette =>
  colour
    ? {
        bold: wrap(1, 22),
        dim: wrap(2, 22),
        // twinny green, as on the admin page.
        accent: wrap(32, 39),
        good: wrap(32, 39),
        bad: wrap(31, 39),
        warn: wrap(33, 39),
        info: wrap(2, 22),
        underline: wrap(4, 24)
      }
    : { bold: plain, dim: plain, accent: plain, good: plain, bad: plain, warn: plain, info: plain, underline: plain }

/** Characters that need a terminal font; ASCII stands in on a dumb one. */
export const glyphs = (fancy: boolean) =>
  fancy
    ? { ok: "✓", bad: "✗", warn: "!", info: "•", pointer: "❯", bullet: "·", tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" }
    : { ok: "+", bad: "x", warn: "!", info: "*", pointer: ">", bullet: "-", tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|" }

/** Length on screen, ignoring escape codes. Wide glyphs are rare here. */
export const visibleLength = (text: string): number => text.replace(ANSI, "").length

/* -------------------------------------------------------------------------- */
/*  The wordmark                                                              */
/* -------------------------------------------------------------------------- */

/**
 * "twinny" as pixels, small: six rows a letter, one for what rises above
 * the line (t, the dot of i), four for the body and one for the tail of
 * y, in strokes a pixel thick. Two pixel rows make one terminal row with
 * half blocks, which keeps the pixels square, so the mark is three rows
 * of the terminal and twenty-six columns.
 */
const LETTERS: string[][] = [
  [".#.", "###", ".#.", ".#.", ".##", "..."],
  [".....", "#...#", "#.#.#", "#.#.#", ".#.#.", "....."],
  ["#", ".", "#", "#", "#", "."],
  ["....", "###.", "#..#", "#..#", "#..#", "...."],
  ["....", "###.", "#..#", "#..#", "#..#", "...."],
  ["....", "#..#", "#..#", ".###", "...#", ".##."]
]
const LETTER_GAP = 1

/** The wordmark as terminal rows of half blocks and spaces, every row the same width. */
export const wordmark = (): string[] => {
  const pixels = LETTERS[0].map((_, row) => LETTERS.map((letter) => letter[row]).join(".".repeat(LETTER_GAP)))
  const rows: string[] = []
  for (let row = 0; row < pixels.length; row += 2) {
    const top = pixels[row]
    const bottom = pixels[row + 1]
    rows.push(Array.from(top, (pixel, i) => (pixel === "#" ? (bottom[i] === "#" ? "█" : "▀") : bottom[i] === "#" ? "▄" : " ")).join(""))
  }
  return rows
}

/** twinny green, and the white the sweep leads with. */
const GREEN: [number, number, number] = [35, 209, 139]
const WHITE: [number, number, number] = [255, 255, 255]
/** How many columns behind its head the sweep is still cooling from white to green. */
const TAIL = 10

/**
 * One frame of the sweep: the wordmark drawn up to column `head`, white
 * where the sweep is and green where it has been. On a terminal with 24-bit
 * colour the tail cools through every shade between; otherwise in three
 * steps. `head` past the last column plus the tail is the settled mark.
 */
export const wordmarkFrame = (rows: string[], head: number, truecolour: boolean): string[] =>
  rows.map((row) => {
    let line = ""
    let last = ""
    for (let x = 0; x < row.length && x <= head; x++) {
      const cell = row[x]
      if (cell === " ") {
        line += cell
        continue
      }
      const heat = Math.max(0, 1 - (head - x) / TAIL)
      const code = truecolour
        ? `38;2;${GREEN.map((channel, i) => Math.round(channel + (WHITE[i] - channel) * heat * heat)).join(";")}`
        : heat > 0.7
          ? "1;97"
          : heat > 0.3
            ? "22;92"
            : "22;32"
      if (code !== last) line += `${CSI}${code}m`
      last = code
      line += cell
    }
    return last ? `${line}${CSI}0m` : line
  })

type Rgb = [number, number, number]

const mix = (from: Rgb, to: Rgb, amount: number): Rgb => [0, 1, 2].map((i) => from[i] + (to[i] - from[i]) * Math.min(1, Math.max(0, amount))) as Rgb
const easeOut = (x: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3)

/** Random-looking and the same every run: the entrance is choreographed. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/** A number from 0 to 1 for a pair of whole numbers, the same every time. */
const noise = (a: number, b: number) => seeded(a * 7919 + b * 104729)()

/** Milliseconds: the alien word before its first letter is decoded, between one letter decoding and the next, a letter's flash as it decodes, and the glint over the finished mark. */
const ALIEN = 200
const LETTER_EVERY = 95
const FLASH = 170
const GLINT = 340
/** An undecoded letter changes glyph this often. */
const FLICKER = 62
/** Once settled the mark twinkles: a new one this often, each alive this long. */
const TWINKLE_EVERY = 90
const TWINKLE = 360
/** Lit from above: the mark runs from this at its top row to plain green at its last. */
const CREST: Rgb = [176, 250, 216]
/** What the undecoded glyphs are written in: dimmer and colder than the mark. */
const RUNE: Rgb = [24, 150, 118]

/**
 * A letter of a language nobody has seen, `width` pixels wide, in the
 * same box and the same strokes as the real ones: uprights down either
 * side (and the middle of a wide one), bars across the top, middle and
 * foot, now and then a stem above the line, a tail below it or a dot.
 * Which of them a glyph has is down to `seed`.
 */
const rune = (width: number, seed: number): Array<[number, number]> => {
  const random = seeded(seed)
  const pixels: Array<[number, number]> = []
  const upright = (x: number, from: number, to: number) => {
    for (let y = from; y <= to; y++) pixels.push([x, y])
  }
  const bar = (y: number) => {
    for (let x = 0; x < width; x++) pixels.push([x, y])
  }
  const columns = width >= 5 ? [0, Math.floor(width / 2), width - 1] : width >= 3 ? [0, width - 1] : [0]
  for (const x of columns) {
    if (random() < 0.6) upright(x, 1, 2)
    if (random() < 0.6) upright(x, 3, 4)
    if (random() < 0.2) upright(x, 0, 1)
    if (random() < 0.2) upright(x, 4, 5)
  }
  if (width >= 3) for (const y of [1, random() < 0.5 ? 2 : 3, 4]) if (random() < 0.42) bar(y)
  if (random() < 0.25) pixels.push([columns[Math.floor(random() * columns.length)], 0])
  // Never an empty box: a glyph of nothing reads as a gap in the word.
  if (pixels.length < 3) upright(0, 1, 4)
  return pixels
}

/** How many glyphs the language has. */
const RUNES = 40

interface Spark {
  /** Where it belongs, in canvas pixels. */
  x: number
  y: number
  /** When its letter is decoded. */
  lock: number
  /** Its settled colour. */
  colour: Rgb
}

interface Slot {
  /** The letter's left edge and width, in bitmap pixels. */
  left: number
  width: number
  /** When it is decoded. */
  lock: number
}

/**
 * The entrance as a film: the wordmark arrives written in an alien
 * script, every letter flickering from one glyph to the next, and is
 * decoded a letter at a time from the left, each flashing as it turns
 * into itself; then a glint crosses the mark once. After that `twinkle` keeps
 * it alive for as long as it is asked to. `scale` multiplies the pixels.
 */
export class IntroFilm {
  public readonly width: number
  public readonly height: number
  /** When the last frame is the settled mark. */
  public readonly length: number
  private readonly _sparks: Spark[]
  private readonly _slots: Slot[]
  private readonly _assembled: number

  constructor(public readonly scale = 1) {
    const bitmap = LETTERS[0].map((_, row) => LETTERS.map((letter) => letter[row]).join(".".repeat(LETTER_GAP)))
    const tall = bitmap.length * scale
    // A pixel either side, for a twinkle's points; none above or below, so the mark is no taller than its letters.
    this.width = bitmap[0].length * scale + 2
    this.height = tall
    this._sparks = []
    this._slots = []
    let column = 0
    LETTERS.forEach((letter, index) => {
      const lock = ALIEN + index * LETTER_EVERY
      this._slots.push({ left: column, width: letter[0].length, lock })
      letter.forEach((line, row) =>
        Array.from(line, (pixel, across) => {
          if (pixel !== "#") return
          for (let dy = 0; dy < scale; dy++)
            for (let dx = 0; dx < scale; dx++) {
              const y = row * scale + dy
              this._sparks.push({ x: 1 + (column + across) * scale + dx, y, lock, colour: mix(CREST, GREEN, y / (tall - 1)) })
            }
        })
      )
      column += letter[0].length + LETTER_GAP
    })
    this._assembled = ALIEN + (LETTERS.length - 1) * LETTER_EVERY
    this.length = this._assembled + FLASH / 2 + GLINT
  }

  /** The entrance at `ms`; from `length` on, the settled mark. */
  public frame(ms: number): string[] {
    return this._paint(ms)
  }

  /**
   * The settled mark, `ms` into sparkling: four-pointed glints that swell
   * and fade on its pixels, a few at a time, the same ones every run.
   */
  public twinkle(ms: number): string[] {
    return this._paint(this.length, ms)
  }

  /** Terminal rows of half blocks, the upper pixel in the foreground and the lower behind it. */
  private _paint(ms: number, twinkling?: number): string[] {
    const { width, height, scale } = this
    const canvas: Array<Rgb | undefined> = new Array(width * height)
    const plot = (x: number, y: number, colour: Rgb) => {
      const column = Math.round(x)
      const row = Math.round(y)
      if (column < 0 || column >= width || row < 0 || row >= height) return
      const under = canvas[row * width + column]
      canvas[row * width + column] = under ? (under.map((channel, i) => Math.max(channel, colour[i])) as Rgb) : colour
    }
    const tick = Math.floor(ms / FLICKER)
    // The glint: a slanted band of white that crosses once the mark has cooled.
    const band = -8 * scale + (width + 16 * scale) * easeOut((ms - this._assembled - FLASH / 2) / GLINT)
    const glinting = ms > this._assembled + FLASH / 2 && ms < this.length
    // Letters not yet decoded: a glyph each, a different one every flicker, no two slots in step.
    this._slots.forEach((slot, index) => {
      if (ms <= 0 || ms >= slot.lock) return
      const glyph = rune(slot.width, 1 + Math.floor(noise(index, tick) * RUNES))
      const colour = mix([0, 0, 0], RUNE, 0.7 + 0.3 * noise(index + 50, tick))
      for (const [x, y] of glyph)
        for (let dy = 0; dy < scale; dy++)
          for (let dx = 0; dx < scale; dx++) plot(1 + (slot.left + x) * scale + dx, y * scale + dy, colour)
    })
    for (const spark of this._sparks) {
      if (ms < spark.lock) continue
      const flash = Math.pow(Math.max(0, 1 - (ms - spark.lock) / FLASH), 2)
      const offBand = (spark.x + spark.y * 0.8 - band) / (2.2 * scale)
      const glint = glinting ? Math.exp(-offBand * offBand) * 0.85 : 0
      plot(spark.x, spark.y, mix(spark.colour, WHITE, Math.max(flash, glint)))
    }
    if (twinkling !== undefined) {
      const newest = Math.floor(twinkling / TWINKLE_EVERY)
      for (let born = Math.max(0, newest - Math.ceil(TWINKLE / TWINKLE_EVERY)); born <= newest; born++) {
        const age = twinkling - born * TWINKLE_EVERY
        if (age >= TWINKLE) continue
        const random = seeded(born + 1)
        const on = this._sparks[Math.floor(random() * this._sparks.length)]
        const glow = Math.sin((age / TWINKLE) * Math.PI)
        plot(on.x, on.y, mix(on.colour, WHITE, glow))
        // The four points, reaching further at full glow.
        for (let reach = 1; reach <= Math.round(glow * 1.6 * scale); reach++) {
          const point = mix([0, 0, 0], CREST, glow * (1 - reach / (2 * scale + 1)))
          plot(on.x + reach, on.y, point)
          plot(on.x - reach, on.y, point)
          plot(on.x, on.y + reach, point)
          plot(on.x, on.y - reach, point)
        }
      }
    }
    const rows: string[] = []
    for (let y = 0; y < height; y += 2) {
      let line = ""
      let last = ""
      for (let x = 0; x < width; x++) {
        const upper = canvas[y * width + x]
        const lower = canvas[(y + 1) * width + x]
        const fg = (colour: Rgb) => `38;2;${colour.map(Math.round).join(";")}`
        const code = upper && lower ? `${fg(upper)};48;2;${lower.map(Math.round).join(";")}` : upper ? `${fg(upper)};49` : lower ? `${fg(lower)};49` : "0"
        if (code !== last) line += `${CSI}${code}m`
        last = code
        line += upper ? "▀" : lower ? "▄" : " "
      }
      rows.push(last === "0" ? line : `${line}${CSI}0m`)
    }
    return rows
  }
}

/** What a letter of the greeting is shown as before it is decoded: shapes every terminal font has. */
const CIPHER = "ΔΛΞΠΣΦΨΩλξπφψδθ<>/|=+*#"
/** How many letters ahead of the decoded ones are on screen, still in cipher. */
const AHEAD = 6

/**
 * The greeting with its first `decoded` letters readable and the next few
 * in cipher, a different one each `tick`; spaces stay spaces, so the
 * words keep their shape.
 */
export const decoding = (greeting: string, decoded: number, tick: number): [string, string] => [
  greeting.slice(0, Math.max(0, decoded)),
  Array.from(greeting.slice(Math.max(0, decoded), Math.max(0, decoded) + AHEAD), (letter, i) => (letter === " " ? " " : CIPHER[Math.floor(noise(decoded + i, tick) * CIPHER.length)])).join("")
]

/** Said under the wordmark, one of them, decoded as it is. True whatever the gateway ends up serving. */
export const GREETINGS = [
  "Welcome to twinny. I can keep a secret; it's the cloud you have to watch.",
  "Welcome to twinny. Put the kettle on, this won't take long.",
  "Welcome to twinny. Setup takes about as long as dunking a biscuit.",
  "Croeso i twinny. Tea, biscuits and a model server; you bring the first two.",
  "Welcome to twinny. No test subjects were harmed making this gateway."
]

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export class TuiCancelled extends Error {
  constructor() {
    super("Cancelled.")
    this.name = "TuiCancelled"
  }
}

/** A list longer than this (and one spare) is shown this many rows at a time. */
const SELECT_ROWS = 5
/** Keys that are text to filter by: anything typed that is not a control. */
const PRINTABLE = /^[\x20-\x7e]+$/

/** Frames for a busy line; one line, redrawn in place on a TTY. */
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

export class Tui {
  public readonly colour: boolean
  public readonly interactive: boolean
  public readonly c: Palette
  public readonly g: ReturnType<typeof glyphs>
  /** The wordmark has been on this terminal already, so nothing draws it a second time. */
  public static introduced = false
  private readonly _streams: TuiStreams

  constructor(streams: TuiStreams = defaultStreams()) {
    this._streams = streams
    this.colour = wantsColour(streams)
    this.interactive = isInteractive(streams)
    this.c = palette(this.colour)
    this.g = glyphs(streams.env.TERM !== "dumb" && !streams.env.TWINNY_ASCII)
  }

  public write(text: string): void {
    this._streams.stdout.write(text)
  }

  public line(text = ""): void {
    this.write(`${text}\n`)
  }

  /** A titled heading: `twinny-server 4.0.18 · quickstart`. */
  public title(name: string, detail: string): void {
    this.line("")
    this.line(`  ${this.c.bold(name)} ${this.c.dim(this.g.bullet)} ${this.c.dim(detail)}`)
    this.line("")
  }

  /**
   * The heading for a first meeting: the wordmark decoded out of an alien
   * script (see `IntroFilm`), a greeting decoded under it, then the same
   * heading `title` prints. Under two seconds in all. A terminal without 24-bit colour
   * gets a plainer sweep of the mark, and anywhere neither can be drawn
   * (no terminal, no colour, ASCII only, a window narrower than the mark)
   * it is `title` and nothing else, so pipes, logs and tests read what they always did.
   * `pace` is the milliseconds a frame stays up.
   */
  public async intro(name: string, detail: string, said?: string, pace = 16): Promise<void> {
    const { stdout, env } = this._streams
    const columns = stdout.columns ?? 80
    const film = new IntroFilm()
    // One of the greetings this window is wide enough for; in a very narrow one the mark goes without.
    const fitting = (said ? [said] : GREETINGS).filter((greeting) => greeting.length + 4 <= columns)
    const greeting = fitting[Math.floor(Math.random() * fitting.length)] ?? ""
    if (!this.interactive || !this.colour || env.TWINNY_ASCII || columns < film.width + 4) return this.title(name, detail)
    const truecolour = this._truecolour()
    Tui.introduced = true
    // Ctrl-C mid-flight must not leave the terminal without its cursor.
    const restore = () => {
      this.write(`${CSI}0m${SHOW}\n`)
      process.exit(130)
    }
    process.once("SIGINT", restore)
    this.write(HIDE)
    try {
      const draw = (rows: string[], first: boolean) => this._redraw(rows, first)
      /** The greeting with `decoded` of its letters readable and the next few still in cipher. */
      const say = (decoded: number, tick: number) => {
        const [clear, cipher] = decoding(greeting, decoded, tick)
        return `${this.c.dim(clear)}${this.c.accent(this.c.dim(cipher))}`
      }
      if (truecolour) {
        // One block, redrawn whole: the mark being decoded and then twinkling, and under it the
        // greeting, decoded from the moment the first letter is. It ends once both are done.
        const decodedAt = (ms: number) => Math.min(greeting.length, Math.floor((ms - ALIEN) / 8))
        const end = Math.max(film.length + 420, ALIEN + greeting.length * 8 + 250)
        this.line("")
        for (let ms = 0; ms < end; ms += 16) {
          draw([...(ms < film.length ? film.frame(ms) : film.twinkle(ms - film.length)), "", ms > 0 ? say(decodedAt(ms), Math.floor(ms / 48)) : ""], ms === 0)
          await sleep(pace)
        }
        draw([...film.frame(film.length), "", say(greeting.length, 0)], false)
      } else {
        const rows = wordmark()
        const frames = 36
        this.line("")
        // Fast in, slow to settle.
        for (let frame = 0; frame <= frames; frame++) {
          draw(wordmarkFrame(rows, Math.round(easeOut(frame / frames) * (rows[0].length + TAIL)), false), frame === 0)
          await sleep(pace)
        }
        this.line("")
        for (let decoded = -AHEAD; decoded < greeting.length; decoded += 2) {
          this.write(`\r${CLEAR}  ${say(decoded, Math.floor(decoded / 6))}`)
          await sleep(pace)
        }
        this.write(`\r${CLEAR}  ${say(greeting.length, 0)}`)
        this.line("")
      }
    } finally {
      this.write(SHOW)
      process.off("SIGINT", restore)
    }
    this.title(name, detail)
  }

  /** A block of rows, drawn over the one before it unless it is the first. */
  private _redraw(rows: string[], first: boolean): void {
    if (!first) this.write(up(rows.length))
    for (const row of rows) this.line(`${CLEAR}  ${row}`)
  }

  private _truecolour(): boolean {
    return /truecolor|24bit/i.test(this._streams.env.COLORTERM ?? "")
  }

  /** Whether `mark` has anything to play: a 24-bit colour terminal wide enough, that has not seen the wordmark yet. */
  public get marks(): boolean {
    const { stdout, env } = this._streams
    return this.interactive && this.colour && this._truecolour() && !env.TWINNY_ASCII && !Tui.introduced && (stdout.columns ?? 80) >= new IntroFilm().width + 4
  }

  /**
   * The wordmark on its own, for a start that is not a first meeting: the
   * same decoding as `intro` at twice the speed, half a second, no greeting
   * and no twinkling. Only where `marks` says so. If the process ends
   * mid-way the cursor is still given back.
   */
  public async mark(pace = 16): Promise<void> {
    if (!this.marks) return
    Tui.introduced = true
    const film = new IntroFilm()
    const show = () => this.write(`${CSI}0m${SHOW}`)
    process.once("exit", show)
    this.write(HIDE)
    try {
      this.line("")
      for (let ms = 0; ; ms += 36) {
        this._redraw(film.frame(Math.min(ms, film.length)), ms === 0)
        if (ms >= film.length) break
        await sleep(pace)
      }
    } finally {
      this.write(SHOW)
      process.off("exit", show)
    }
  }

  /** One finished step: a coloured mark and a sentence. */
  public step(status: "ok" | "bad" | "warn" | "info", text: string, detail?: string): void {
    const mark =
      status === "ok"
        ? this.c.good(this.g.ok)
        : status === "bad"
          ? this.c.bad(this.g.bad)
          : status === "warn"
            ? this.c.warn(this.g.warn)
            : this.c.info(this.g.info)
    this.line(`  ${mark} ${text}${detail ? ` ${this.c.dim(detail)}` : ""}`)
  }

  /** A framed block, for the one thing on screen that must not be missed. */
  public box(lines: string[], title?: string): void {
    const inner = Math.max(...lines.map(visibleLength), title ? visibleLength(title) + 2 : 0) + 4
    const { tl, tr, bl, br, h, v } = this.g
    const top = title ? `${h} ${this.c.bold(title)} ${h.repeat(Math.max(0, inner - visibleLength(title) - 3))}` : h.repeat(inner)
    this.line(`  ${this.c.dim(tl)}${this.c.dim(top)}${this.c.dim(tr)}`)
    for (const text of lines) {
      const pad = " ".repeat(Math.max(0, inner - visibleLength(text) - 4))
      this.line(`  ${this.c.dim(v)}  ${text}${pad}  ${this.c.dim(v)}`)
    }
    this.line(`  ${this.c.dim(bl)}${this.c.dim(h.repeat(inner))}${this.c.dim(br)}`)
  }

  /** A busy indicator; `done()` replaces it with a finished step. */
  public spinner(text: string): Spinner {
    return new Spinner(this, text)
  }

  /**
   * Pick one entry with the arrow keys, Enter to confirm, Esc or Ctrl-C to
   * cancel. A short list is shown whole and also takes j/k and a digit. A
   * long one (a server with thirty models) shows a few rows that follow
   * the pointer and narrows as you type: any part of a name, Backspace to
   * widen again, Esc to clear. Without a terminal the initial choice is
   * returned.
   */
  public async select<T>(question: string, choices: Array<Choice<T>>, initial = 0, why?: string): Promise<T> {
    if (!choices.length) throw new Error(`No choices for "${question}".`)
    const start = Math.min(Math.max(initial, 0), choices.length - 1)
    if (!this.interactive) {
      this.step("info", question, choices[start].label)
      return choices[start].value
    }
    const { stdin } = this._streams
    const long = choices.length > SELECT_ROWS + 1
    const shownRows = long ? SELECT_ROWS : choices.length
    let filter = ""
    let matching = choices
    let index = start
    let top = 0
    // The question, what it is for, the rows and (for a long list) what is out of sight; all of it folds into one line once answered.
    const height = 1 + (why ? 1 : 0) + shownRows + (long ? 1 : 0)
    const render = (first: boolean) => {
      if (!first) this.write(up(height))
      this.line(`${CLEAR}  ${this.c.accent("?")} ${this.c.bold(question)}  ${this.c.dim(long ? "↑↓ to move, type to filter, Enter to pick" : "↑↓ to move, Enter to pick")}`)
      if (why) this.line(`${CLEAR}    ${this.c.dim(why)}`)
      top = Math.min(Math.max(top, index - shownRows + 1, 0), Math.max(0, index))
      for (let row = 0; row < shownRows; row++) {
        const choice = matching[top + row]
        if (!choice) {
          this.line(`${CLEAR}${row === 0 && !matching.length ? `      ${this.c.dim(`nothing matches "${filter}"`)}` : ""}`)
          continue
        }
        const on = top + row === index
        const label = on ? this.c.accent(choice.label) : choice.label
        const hint = choice.hint ? ` ${this.c.dim(choice.hint)}` : ""
        this.line(`${CLEAR}    ${on ? this.c.accent(this.g.pointer) : " "} ${label}${hint}`)
      }
      if (long) {
        const above = top
        const below = Math.max(0, matching.length - top - shownRows)
        const out = [above ? `↑ ${above} more` : "", below ? `↓ ${below} more` : "", filter ? `matching "${filter}"` : ""].filter(Boolean).join(` ${this.g.bullet} `)
        this.line(`${CLEAR}      ${this.c.dim(out)}`)
      }
    }
    const answer = await new Promise<Choice<T>>((resolve, reject) => {
      const raw = stdin.isRaw
      stdin.setRawMode?.(true)
      stdin.resume()
      stdin.setEncoding("utf8")
      this.write(HIDE)
      render(true)
      const finish = (result: Choice<T> | Error) => {
        stdin.off("data", onData)
        stdin.setRawMode?.(raw ?? false)
        stdin.pause()
        this.write(SHOW)
        if (result instanceof Error) reject(result)
        else resolve(result)
      }
      const narrow = (next: string) => {
        filter = next
        matching = filter ? choices.filter((choice) => choice.label.toLowerCase().includes(filter.toLowerCase())) : choices
        index = 0
        top = 0
      }
      const onData = (chunk: string) => {
        for (const key of chunk.split(new RegExp(`(?=${ESC})`))) {
          if (key === CTRL_C) return finish(new TuiCancelled())
          if (key === ESC) {
            if (!filter) return finish(new TuiCancelled())
            narrow("")
          } else if (key === "\r" || key === "\n") {
            if (matching[index]) return finish(matching[index])
            continue
          } else if (key === `${CSI}A`) index = matching.length ? (index - 1 + matching.length) % matching.length : 0
          else if (key === `${CSI}B`) index = matching.length ? (index + 1) % matching.length : 0
          else if (long && (key === BACKSPACE || key === "\b")) narrow(filter.slice(0, -1))
          else if (long && PRINTABLE.test(key)) narrow(filter + key)
          else if (long) continue
          else if (key === "q") return finish(new TuiCancelled())
          else if (key === "k") index = (index - 1 + choices.length) % choices.length
          else if (key === "j") index = (index + 1) % choices.length
          else if (/^[1-9]$/.test(key) && Number(key) <= choices.length) index = Number(key) - 1
          else continue
          render(false)
        }
      }
      stdin.on("data", onData)
    })
    // Collapse the list into one settled line.
    this.write(up(height))
    for (let i = 0; i < height; i++) this.line(CLEAR)
    this.write(up(height))
    this.step("ok", question, answer.label)
    return answer.value
  }

  /** Type a value; Enter keeps the default. Without a terminal the default is used. */
  public async input(question: string, fallback: string, validate?: (value: string) => string | undefined): Promise<string> {
    if (!this.interactive) {
      this.step("info", question, fallback)
      return fallback
    }
    const readline = await import("node:readline")
    const { stdin, stdout } = this._streams
    for (;;) {
      const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true })
      const typed = await new Promise<string | undefined>((resolve) => {
        rl.on("SIGINT", () => resolve(undefined))
        rl.question(`  ${this.c.accent("?")} ${this.c.bold(question)} ${this.c.dim(`(${fallback})`)} `, (answer) => resolve(answer))
      })
      rl.close()
      if (typed === undefined) throw new TuiCancelled()
      const value = typed.trim() || fallback
      const problem = validate?.(value)
      if (problem) {
        this.step("bad", problem)
        continue
      }
      this.write(`${up(1)}${CLEAR}`)
      this.step("ok", question, value)
      return value
    }
  }
}

export interface Choice<T> {
  label: string
  hint?: string
  value: T
}

export class Spinner {
  private _timer: NodeJS.Timeout | undefined
  private _frame = 0
  private _text: string

  constructor(
    private readonly _tui: Tui,
    text: string
  ) {
    this._text = text
    if (_tui.interactive) {
      this._tui.write(`  ${this._tui.c.accent(FRAMES[0])} ${this._text}`)
      this._timer = setInterval(() => this._draw(), 80)
      this._timer.unref()
    } else {
      this._tui.line(`  ${this._tui.g.info} ${this._text}`)
    }
  }

  private _draw(): void {
    this._frame = (this._frame + 1) % FRAMES.length
    this._tui.write(`\r${CLEAR}  ${this._tui.c.accent(FRAMES[this._frame])} ${this._text}`)
  }

  public update(text: string): void {
    this._text = text
    if (this._timer) this._draw()
  }

  /** Ends the spinner and leaves a finished step in its place. */
  public done(status: "ok" | "bad" | "warn" | "info", text: string, detail?: string): void {
    if (this._timer) {
      clearInterval(this._timer)
      this._timer = undefined
      this._tui.write(`\r${CLEAR}`)
    }
    this._tui.step(status, text, detail)
  }
}

/* -------------------------------------------------------------------------- */
/*  Serve output                                                              */
/* -------------------------------------------------------------------------- */

/** `/home/me/x` → `~/x` inside a value, for showing only. */
const tildeIn = (text: string, home: string | undefined): string => {
  if (!home || home === "/") return text
  return text
    .split(home)
    .map((part, i) => (i === 0 ? part : `${/^($|[/\s),])/.test(part) ? "~" : home}${part}`))
    .join("")
}

/** The order fields are shown in on a terminal; the rest follow in arrival order. */
const PRIMARY = ["admin", "models", "access", "plan", "demo", "pooling", "recording"]
const SECONDARY = ["limits", "config", "data", "usage", "health", "protocol"]
const LABEL: Record<string, string> = { admin: "Admin page", models: "Models", access: "Access", plan: "Plan", demo: "Demo", pooling: "Pooling", recording: "Recording", limits: "Limits", config: "Config", data: "Data", usage: "Usage", health: "Health", protocol: "Protocol" }
const LABEL_WIDTH = 12

/**
 * The serve banner, laid out for a person at a terminal. The gateway prints
 * it as plain `  name: value` lines (what pipes, logs and tests read); here
 * they are held until the banner is complete, then shown grouped: the
 * address and what people need first, the plumbing dimmed below, notes
 * last. Lines that are not banner lines pass straight through, after the
 * banner. Off a colour terminal, use the lines as they are.
 */
export class BannerPrinter {
  private _held: Array<[string, string]> | undefined
  private _header: { version: string; url: string } | undefined
  private _flushTimer: NodeJS.Immediate | undefined
  /** While the wordmark plays: prints the banner and everything that arrived meanwhile. */
  private _settle: (() => void) | undefined
  private readonly _waiting: Array<() => void> = []

  constructor(
    private readonly _tui: Tui,
    private readonly _home: string | undefined = process.env.HOME
  ) {}

  /**
   * Something else for the screen (a log line on stderr): after the banner,
   * and after the wordmark when that is still playing.
   */
  public after(run: () => void): void {
    this.flush()
    if (this._settle) this._waiting.push(run)
    else run()
  }

  /** One line the gateway printed to stdout. */
  public out(line: string): void {
    if (this._settle) {
      this._waiting.push(() => this.out(line))
      return
    }
    const header = /^Twinny gateway (\S+) listening on (\S+)$/.exec(line)
    if (header) {
      this.flush()
      this._header = { version: header[1], url: header[2] }
      this._held = []
      // Everything after the header is printed in the same tick; a slow
      // caller still gets the banner on the next one.
      this._flushTimer = setImmediate(() => this.flush())
      this._flushTimer.unref?.()
      return
    }
    const field = /^ {2}([a-z]+):\s+(.*)$/.exec(line)
    if (field && this._held) {
      this._held.push([field[1], field[2]])
      return
    }
    this.flush()
    if (this._settle) {
      this._waiting.push(() => this.out(line))
      return
    }
    if (field?.[1] === "backend") {
      this._tui.line(this._backend(field[2]))
      return
    }
    if (field?.[1] === "note") {
      this._tui.line(`  ${this._tui.c.warn(this._tui.g.warn)} ${tildeIn(field[2], this._home)}`)
      return
    }
    this._tui.line(line)
  }

  /**
   * Before anything else reaches the screen, the banner goes first. On a
   * terminal that can show it, the wordmark is decoded above it: half a
   * second in which the gateway is already serving and what it prints
   * waits its turn. A process that ends in that half second still prints
   * all of it.
   */
  public flush(): void {
    if (this._flushTimer) clearImmediate(this._flushTimer)
    this._flushTimer = undefined
    const held = this._held
    const header = this._header
    this._held = undefined
    this._header = undefined
    if (!held || !header) return
    if (!this._tui.marks) return this._print(held, header, false)
    const settle = () => {
      if (this._settle !== settle) return
      process.off("exit", settle)
      this._print(held, header, true)
      this._settle = undefined
      for (const run of this._waiting.splice(0)) run()
    }
    this._settle = settle
    process.once("exit", settle)
    void this._tui.mark().then(settle, settle)
  }

  /** The banner itself; under the wordmark when `marked`, under the server's name otherwise. */
  private _print(held: Array<[string, string]>, header: { version: string; url: string }, marked: boolean): void {
    const { c, g } = this._tui
    const value = (name: string) => held.find(([n]) => n === name)?.[1]
    const row = (name: string, text: string, dim = false) => {
      const label = (LABEL[name] ?? name.charAt(0).toUpperCase() + name.slice(1)).padEnd(LABEL_WIDTH)
      this._tui.line(`  ${c.dim(label)}${dim ? c.dim(text) : text}`)
    }
    const protocol = value("protocol")?.split(" at ")[0]
    this._tui.line("")
    if (!marked) this._tui.line(`  ${c.bold("twinny-server")} ${c.dim(header.version)}`)
    const aside = [protocol, marked ? header.version : ""].filter(Boolean).map((text) => `  ${g.bullet} ${text}`).join("")
    this._tui.line(`  ${c.good("●")} ${c.bold("Listening")} on ${c.bold(c.underline(header.url))}${aside ? c.dim(aside) : ""}`)
    this._tui.line("")

    const shown = new Set<string>(["protocol", "note"])
    const notes = held.filter(([n]) => n === "note").map(([, v]) => v)
    for (const name of PRIMARY) {
      const text = value(name)
      if (text === undefined) continue
      shown.add(name)
      row(name, this._primary(name, text))
    }
    for (const [name, text] of held) {
      if (shown.has(name) || SECONDARY.includes(name)) continue
      shown.add(name)
      row(name, tildeIn(text, this._home))
    }
    const rest = SECONDARY.filter((name) => !shown.has(name) && value(name) !== undefined)
    if (rest.length) this._tui.line("")
    for (const name of rest) row(name, tildeIn(value(name) ?? "", this._home), true)
    if (notes.length) this._tui.line("")
    for (const note of notes) this._tui.line(`  ${c.warn(g.warn)} ${tildeIn(note, this._home)}`)
    this._tui.line("")
  }

  private _primary(name: string, text: string): string {
    const { c, g } = this._tui
    const sep = c.dim(` ${g.bullet} `)
    if (name === "admin") {
      const match = /^(\S+)\s*(?:\((.*)\))?$/.exec(text)
      return match ? `${c.accent(c.bold(c.underline(match[1])))}${match[2] ? c.dim(`  ${match[2]}`) : ""}` : text
    }
    if (name === "models") {
      // `3 aliases (chat: chat, coder: fim, embed: embeddings)`
      const list = /\((.*)\)$/.exec(text)?.[1]
      if (!list) return text
      return list
        .split(", ")
        .map((entry) => {
          const [alias, caps] = entry.split(": ")
          return caps ? `${alias} ${c.dim(caps)}` : alias
        })
        .join(sep)
    }
    if (name === "plan") return /expir|grace|no seat|invalid/i.test(text) ? c.warn(text) : text.split(", ").join(sep)
    if (name === "recording") return tildeIn(text, this._home).replace(/ · /g, sep)
    return tildeIn(text, this._home)
  }

  private _backend(text: string): string {
    const { c, g } = this._tui
    const answers = /^(\S+) answers \((\d+) ms\)$/.exec(text)
    if (answers) return `  ${c.good(g.ok)} ${c.bold(answers[1])} answers ${c.dim(`in ${answers[2]} ms`)}`
    const down = /^(\S+) is not answering (.*)$/.exec(text)
    if (down) return `  ${c.bad(g.bad)} ${c.bold(down[1])} is not answering ${c.dim(down[2])}`
    return `  ${c.dim(g.info)} ${text}`
  }
}

/** Events the terminal banner shows already; the machine log keeps them. */
const BANNER_EVENTS = new Set(["gateway.started", "backend.probe"])

const OUTCOME_MARK = (tui: Tui, outcome: string): string =>
  /^(ok|true)$/.test(outcome) ? tui.c.good(tui.g.ok) : outcome === "cancelled" ? tui.c.dim("○") : tui.c.bad(tui.g.bad)

const duration = (ms: string): string => {
  const n = Number(ms)
  if (!Number.isFinite(n)) return ms
  return n < 1000 ? `${n} ms` : `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)} s`
}

/**
 * A log line for people rather than log shippers: local time, then the
 * event. A request reads as one row (outcome, route, alias, who, how long);
 * anything else as the event and its fields, dimmed. Warnings and errors
 * say so in colour. Same fields as the machine format, same order, except
 * the startup events the banner shows already.
 */
export const prettyLogLine = (tui: Tui, level: string, fields: Array<[string, string]>): string | undefined => {
  const c = tui.c
  const time = c.dim(new Date().toTimeString().slice(0, 8))
  const get = (name: string) => fields.find(([n]) => n === name)?.[1]
  const event = get("event") ?? ""
  // The banner already says these, a line above.
  if (level === "info" && BANNER_EVENTS.has(event)) return undefined
  const tag = level === "error" ? `${c.bad("error")} ` : level === "warn" ? `${c.warn("warn")} ` : ""
  if (event === "request" && get("outcome")) {
    const outcome = get("outcome") ?? ""
    const route = (get("route") ?? "").padEnd(10)
    const alias = (get("alias") ?? "").padEnd(10)
    const who = (get("key") ?? "").padEnd(14)
    const took = duration(get("ms") ?? "").padStart(7)
    const skip = new Set(["event", "outcome", "route", "alias", "key", "ms", "id"])
    const extra = fields
      .filter(([name]) => !skip.has(name))
      .map(([name, value]) => (name === "kind" || name === "status") && outcome !== "ok" ? c.bad(value) : c.dim(`${name}=${value}`))
    return `  ${time}  ${tag}${OUTCOME_MARK(tui, outcome)} ${route} ${alias} ${c.dim(who)} ${took}  ${extra.join(" ")}`.trimEnd()
  }
  const rest: string[] = []
  for (const [name, value] of fields) {
    if (name === "event") continue
    if (name === "outcome" || name === "ok") {
      rest.push(`${c.dim(`${name}=`)}${/^(ok|true)$/.test(value) ? c.good(value) : value === "cancelled" ? c.dim(value) : c.bad(value)}`)
      continue
    }
    rest.push(c.dim(`${name}=${value}`))
  }
  const name = level === "info" ? c.dim(event.padEnd(18)) : c.bold(event.padEnd(18))
  return `  ${time}  ${tag}${name} ${rest.join(" ")}`.trimEnd()
}
