/**
 * Hosted completion endpoints that take the two sides of the hole as
 * `prompt` and `suffix`, and put in the model's markers themselves.
 *
 * A request arrives with its prompt already in some model's markers. They
 * are taken off here, rather than never put on, because a gateway's
 * extensions do not know which backend their model name leads to.
 */
import { API_PROVIDERS } from "../../../common/constants"
import { FimRequest } from "../types"

/** The markers of the templates that put the prefix first: see `fim-templates.ts`. */
const PREFIX_FIRST = [
  { open: "<｜fim▁begin｜>", hole: "<｜fim▁hole｜>", end: "<｜fim▁end｜>" },
  { open: "<PRE> ", hole: " <SUF> ", end: " <MID>" },
  { open: "<|fim_prefix|>", hole: "<|fim_suffix|>", end: "<|fim_middle|>" },
  { open: "<fim_prefix>", hole: "<fim_suffix>", end: "<fim_middle>" }
]

/** Codestral's, which puts the suffix first. */
const SUFFIX_FIRST = { open: "[SUFFIX]", hole: "[PREFIX]" }

export interface FimSides {
  prompt: string
  suffix?: string
}

export const takesSuffix = (provider: string) =>
  provider === API_PROVIDERS.Deepseek || provider === API_PROVIDERS.Mistral

/** Whether a template has already put a model's markers round the hole. */
export const hasFimMarkers = (prompt: string) =>
  (prompt.startsWith(SUFFIX_FIRST.open) && prompt.includes(SUFFIX_FIRST.hole)) ||
  PREFIX_FIRST.some(
    ({ open, hole, end }) =>
      prompt.includes(open) && prompt.includes(hole) && prompt.trimEnd().endsWith(end)
  )

/**
 * The text before the hole, with the context and header the template put
 * in front of it, and the text after. A prompt with no markers (the end of
 * a file, a probe, a custom template of another shape) goes as it is and
 * without a suffix, which it may already contain.
 */
export const splitFimPrompt = ({
  prompt,
  prefix,
  suffix,
  messages
}: Pick<FimRequest, "prompt" | "prefix" | "suffix" | "messages">): FimSides => {
  // A chat turn's answer is read differently, so its prompt must not change.
  if (messages || !suffix?.trim()) return { prompt }

  const suffixFirst = `${SUFFIX_FIRST.open}${suffix}${SUFFIX_FIRST.hole}`
  if (prompt.startsWith(suffixFirst)) {
    return { prompt: prompt.slice(suffixFirst.length), suffix }
  }
  for (const { open, hole, end } of PREFIX_FIRST) {
    const tail = `${hole}${suffix}${end}`
    if (prompt.startsWith(open) && prompt.endsWith(tail)) {
      return { prompt: prompt.slice(open.length, -tail.length), suffix }
    }
  }

  // Marked, but with more tokens before the hole (repository-level prompts,
  // context between file separators). Those mean nothing here, so only the
  // text either side of the cursor goes.
  return hasFimMarkers(prompt) && prefix !== undefined
    ? { prompt: prefix, suffix }
    : { prompt }
}
