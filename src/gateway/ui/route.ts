/**
 * Where the page is, kept in the address after "#" so the browser's Back
 * and Forward move through it, a reload stays put and a link can point at
 * one place: "<view>" for a page ("people", "plugin:github"), and
 * "<view>/<rest>" for a place inside it ("plugin:github/pull/1a2b3c4d/7").
 * Moving pushes a history entry; nothing is fetched, so the page's rule of
 * loading nothing from outside is untouched.
 *
 * A move the reader made (a click, Back, Forward) is one view transition
 * where the browser has them: the page before and the page after are
 * crossfaded, and what both have (the mark on the current section) slides
 * from its old place to its new one. The stylesheet says how; a browser
 * without them, or a reader who asked for less motion, gets the change at
 * once.
 */
import { useSyncExternalStore } from "react"
import { flushSync } from "react-dom"

const read = (): string => {
  try {
    return decodeURIComponent(location.hash.replace(/^#/, ""))
  } catch {
    return ""
  }
}

const listeners = new Set<() => void>()
const emit = () => listeners.forEach((listener) => listener())

interface ViewTransition {
  finished: Promise<void>
  ready: Promise<void>
  updateCallbackDone: Promise<void>
}
type Transitions = Document & { startViewTransition?: (update: () => void) => ViewTransition }

/** Whether a move is animated here: marked on the root element so the stylesheet can tell too. */
const animated = (): boolean => {
  const can = typeof (document as Transitions).startViewTransition === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches
  document.documentElement.classList.toggle("moves", can)
  return can
}

/**
 * Tells the page it moved, as one transition from what was on screen to
 * what is, scrolled to `top` when there is one: the top of a place gone
 * to, and wherever the reader had got to in a place come back to.
 * Changing tab is neither: the page does not fade and does not scroll.
 */
const move = (top?: number) => {
  const from = shown
  shown = read()
  // Between two sections of one page (its tabs) the page stays as it is, where it is, and only the mark slides.
  const section = sectionOf(from) !== undefined && sectionOf(from) === sectionOf(shown)
  const arrive = () => {
    emit()
    if (top !== undefined && !section) window.scrollTo(0, top)
  }
  if (!animated()) return arrive()
  // The stylesheet reads which kind of move this is.
  document.documentElement.dataset.move = section ? "section" : "page"
  try {
    // React must have drawn the new page by the time the callback returns: that is the "after" picture.
    const transition = (document as Transitions).startViewTransition?.(() => flushSync(arrive))
    // A second move before the first has finished skips it, which rejects these; that is not an error.
    for (const settled of [transition?.finished, transition?.ready, transition?.updateCallbackDone]) settled?.catch(() => undefined)
  } catch {
    arrive()
  }
}
/** The address the page last drew, to tell what kind of move the next one is. */
let shown = read()

/** The page an address is a section of ("plugin:github/setup" → "plugin:github"), or nothing when it is a place deeper in (an opened pull). */
const sectionOf = (route: string): string | undefined => {
  const cut = route.indexOf("/")
  if (cut < 0) return route
  return route.indexOf("/", cut + 1) < 0 ? route.slice(0, cut) : undefined
}

/** Back or Forward: the entry arrived at remembers how far down it was left. */
const returned = () => {
  let top: number | undefined
  try {
    top = (history.state as Entry | null)?.top
  } catch {
    top = undefined
  }
  move(top)
}

const subscribe = (listener: () => void) => {
  if (listeners.size === 0) {
    animated()
    try {
      // This file puts the reader back where they were; the browser doing it too would be two answers.
      history.scrollRestoration = "manual"
    } catch {
      // Then the browser's own guess stands.
    }
    window.addEventListener("popstate", returned)
    window.addEventListener("hashchange", returned)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      window.removeEventListener("popstate", returned)
      window.removeEventListener("hashchange", returned)
    }
  }
}

/** Each entry remembers where it was entered from, so "back" can tell whether the browser's Back leads there. */
interface Entry {
  from?: string
  /** How far down the page was when it was left, to come back to. */
  top?: number
}

/** Goes to `route`. A new history entry unless `replace`, which is for settling on a place the reader did not choose. */
export const navigate = (route: string, { replace = false } = {}): void => {
  const here = read()
  if (here === route) return
  try {
    if (replace) history.replaceState(history.state, "", `#${route}`)
    else {
      history.replaceState({ ...(history.state as Entry | null), top: window.scrollY } satisfies Entry, "")
      history.pushState({ from: here } satisfies Entry, "", `#${route}`)
    }
  } catch {
    return
  }
  // Settling on a place happens while the page is drawing itself: no transition, and none wanted.
  if (replace) {
    shown = route
    emit()
  } else move(0)
}

/**
 * Up to `route` from a place inside it. When this place was entered from
 * there, that is the browser's own Back, so Forward returns here and the
 * history does not grow; otherwise (a link or a reload landed here) it is
 * a step forward to it.
 */
export const backTo = (route: string): void => {
  let from: string | undefined
  try {
    from = (history.state as Entry | null)?.from
  } catch {
    from = undefined
  }
  if (from === route) history.back()
  else navigate(route)
}

/** The address after "#", followed as it changes. */
export const useRoute = (): string => useSyncExternalStore(subscribe, read)

/** "plugin:github/pull/1a2b3c4d/7" → view "plugin:github", rest "pull/1a2b3c4d/7". */
export const splitRoute = (route: string): { view: string; rest: string } => {
  const cut = route.indexOf("/")
  return cut < 0 ? { view: route, rest: "" } : { view: route.slice(0, cut), rest: route.slice(cut + 1) }
}
