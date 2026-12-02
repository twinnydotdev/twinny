/**
 * The page of a pull-request plugin (GitHub, GitLab): the watched
 * repositories with their sync state, the open pulls across them with
 * checks, mergeability and review state, and one pull opened with its
 * description and diffs. Talks only to the plugin's own routes.
 */
import React, { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react"

import { messageOf } from "../../common/errors"
import type { PullPage, PullSummary, RepoView, TokenView } from "../plugins/forge"
import type { GitHubStatus } from "../plugins/github"
import type { ReviewBrief, ReviewQuote, ReviewRecord, ReviewTurn } from "../plugins/reviews"
import type { TriageBrief, TriagePriority, TriageRecord } from "../plugins/triage"

import { api, ApiError } from "./api"
import { fmt, plural, timeAgo } from "./format"
import { forgetHostName, hostNameHint, isGitHubDotCom } from "./host-names"
import { ExternalLink, httpUrl } from "./links"
import { Age, AGE_OPTIONS, cap, distinct, FilterSelect, Sort, SortHeader, SortPicker, sortRows, toggleSort, useStoredState, withinAge } from "./listing"
import { DiffBlock, ImageLoader, MarkdownView } from "./markdown"
import { PageSkeleton, PluginIcon } from "./plugins"
import { backTo, navigate, splitRoute, useRoute } from "./route"

export type PullsHost = "github" | "gitlab" | "gitea" | "bitbucket"

const HOST_NAMES: Record<PullsHost, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  gitea: "Gitea / Forgejo",
  bitbucket: "Bitbucket"
}

interface HostWords {
  noun: string
  nouns: string
  /** The `#12` / `!12` prefix the host uses. */
  hash: string
  repoNoun: string
  tokenHint: string
  fullNameHint: string
}

const WORDS: Record<PullsHost, HostWords> = {
  github: {
    noun: "pull request",
    nouns: "pull requests",
    hash: "#",
    repoNoun: "repository",
    tokenHint: "A classic token with repo scope reads every repository you can; a fine-grained one (Pull requests, Contents, Checks and Commit statuses: read) only those it was given.",
    fullNameHint: "owner/name"
  },
  gitlab: {
    noun: "merge request",
    nouns: "merge requests",
    hash: "!",
    repoNoun: "project",
    tokenHint: "A project, group or personal access token with the read_api scope.",
    fullNameHint: "group/project"
  },
  gitea: {
    noun: "pull request",
    nouns: "pull requests",
    hash: "#",
    repoNoun: "repository",
    tokenHint: "An access token from Settings → Applications with read access to repositories. Set your instance's URL below; codeberg.org is the default.",
    fullNameHint: "owner/name"
  },
  bitbucket: {
    noun: "pull request",
    nouns: "pull requests",
    hash: "#",
    repoNoun: "repository",
    tokenHint: "An app password as user:app-password (Repositories and Pull requests: read), or an API token.",
    fullNameHint: "workspace/repo-slug"
  }
}

interface ReviewSetup {
  available: boolean
  aliases: string[]
  alias?: string
  busy: boolean
}

interface Overview {
  repos: RepoView[]
  /** Saved tokens; empty for a developer. */
  tokens: TokenView[]
  /** Whether the host can list what a token reads. */
  canListRepos: boolean
  appAuth: boolean
  host: { baseUrl: string } & Partial<GitHubStatus>
  /** Who the operator is on the host: set by hand, or what a token said. */
  me: { name?: string; detected?: string }
  review: ReviewSetup
}

/** The page's sections; an opened pull replaces them all. */
type PageTab = "pulls" | "issues" | "setup"

/**
 * Where in a host's page the address points: its section, and the pull
 * or issue opened there. `home` is the page's own view ("plugin:github");
 * an address for some other view, or one that names nothing known, is
 * the pulls list.
 */
const placeIn = (route: string, home: string): { tab: PageTab; pull?: { repoId: string; number: number }; issue?: { repoId: string; number: number } } => {
  const { view, rest } = splitRoute(route)
  if (view !== home) return { tab: "pulls" }
  if (rest === "setup" || rest === "issues") return { tab: rest }
  const item = /^(pull|issue)\/([0-9a-f]{8})\/([1-9][0-9]{0,8})$/.exec(rest)
  if (!item) return { tab: "pulls" }
  const at = { repoId: item[2], number: Number(item[3]) }
  return item[1] === "pull" ? { tab: "pulls", pull: at } : { tab: "issues", issue: at }
}

/** The one-click views of the pulls table. */
type Quick = "all" | "mine" | "ready" | "failing" | "conflicts" | "review" | "approved" | "drafts" | "unreviewed"

const QUICK_LABEL: Record<Quick, string> = {
  all: "all",
  mine: "waiting for me",
  ready: "ready to merge",
  failing: "failing",
  conflicts: "conflicts",
  review: "needs review",
  approved: "approved",
  drafts: "drafts",
  unreviewed: "no model review"
}
const QUICK_TITLE: Partial<Record<Quick, string>> = {
  mine: "Not yours, not a draft, and without your approval",
  ready: "Not a draft, checks green or absent, no conflicts, approved or needing no review",
  review: "Waiting for a reviewer, or with changes requested",
  unreviewed: "Never reviewed by a model, or the review is for an earlier commit or failed"
}
const QUICKS = Object.keys(QUICK_LABEL) as Quick[]

type PullSortKey = "updated" | "created" | "title" | "author" | "checks" | "merge" | "review" | "approvals" | "size" | "number"

const PULL_SORTS: Array<{
  key: PullSortKey
  label: string
  natural: "asc" | "desc"
}> = [
  { key: "updated", label: "last updated", natural: "desc" },
  { key: "created", label: "opened", natural: "desc" },
  { key: "number", label: "number", natural: "desc" },
  { key: "title", label: "title", natural: "asc" },
  { key: "author", label: "author", natural: "asc" },
  { key: "size", label: "size of change", natural: "desc" },
  { key: "checks", label: "checks", natural: "asc" },
  { key: "merge", label: "merge state", natural: "asc" },
  { key: "review", label: "review state", natural: "asc" },
  { key: "approvals", label: "approvals", natural: "desc" }
]
const naturalOf = <K extends string>(sorts: Array<{ key: K; natural: "asc" | "desc" }>, key: K): "asc" | "desc" => sorts.find((sort) => sort.key === key)?.natural ?? "asc"

/** Worst first, so an ascending sort surfaces what needs a hand. */
const CHECK_RANK: Record<PullSummary["checks"], number> = {
  failure: 0,
  pending: 1,
  none: 2,
  success: 3
}
const MERGE_RANK: Record<PullSummary["mergeable"], number> = {
  conflicting: 0,
  blocked: 1,
  unknown: 2,
  mergeable: 3
}
const REVIEW_RANK: Record<PullSummary["review"], number> = {
  "changes-requested": 0,
  "review-required": 1,
  none: 2,
  approved: 3
}

interface PullFilters {
  quick: Quick
  repo: string
  author: string
  label: string
  base: string
  age: Age
  /** Drafts stay out of the list until switched on; the "drafts" view shows them regardless. */
  drafts: boolean
  sort: Sort<PullSortKey>
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string")

const DEFAULT_PULL_FILTERS: PullFilters = {
  quick: "all",
  repo: "",
  author: "",
  label: "",
  base: "",
  age: "",
  drafts: false,
  sort: { key: "updated", dir: "desc" }
}

const isPullFilters = (value: unknown): value is PullFilters => {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  const sort = v.sort as Record<string, unknown> | undefined
  return (
    QUICKS.includes(v.quick as Quick) &&
    ["repo", "author", "label", "base", "age"].every((field) => typeof v[field] === "string") &&
    typeof v.drafts === "boolean" &&
    sort !== undefined &&
    PULL_SORTS.some((entry) => entry.key === sort.key) &&
    (sort.dir === "asc" || sort.dir === "desc")
  )
}

const CHECK_TONE: Record<PullSummary["checks"], string> = {
  success: "ok",
  failure: "bad",
  pending: "warn",
  none: ""
}
const MERGE_LABEL: Record<PullSummary["mergeable"], string> = {
  mergeable: "mergeable",
  conflicting: "conflicts",
  blocked: "blocked",
  unknown: "merge state unknown"
}
const MERGE_TONE: Record<PullSummary["mergeable"], string> = {
  mergeable: "ok",
  conflicting: "bad",
  blocked: "warn",
  unknown: ""
}
const REVIEW_LABEL: Record<PullSummary["review"], string> = {
  approved: "approved",
  "changes-requested": "changes requested",
  "review-required": "needs review",
  none: "no review"
}
const REVIEW_TONE: Record<PullSummary["review"], string> = {
  approved: "ok",
  "changes-requested": "bad",
  "review-required": "warn",
  none: ""
}

type MyStance = "yours" | "approved" | "changes" | "asked" | "not-reviewed"

/** Where you stand on a pull, once the page knows who you are and the host said who reviewed. */
const myStance = (pull: PullSummary, me: string | undefined): MyStance | undefined => {
  if (me === undefined || !pull.approvals) return undefined
  const isMe = (name: string) => name.toLowerCase() === me.toLowerCase()
  if (isMe(pull.author)) return "yours"
  if (pull.approvals.approved.some(isMe)) return "approved"
  if (pull.approvals.changes.some(isMe)) return "changes"
  if (pull.approvals.pending.some(isMe)) return "asked"
  return "not-reviewed"
}

const STANCE_LABEL: Record<MyStance, string> = {
  yours: "yours",
  approved: "you approved",
  changes: "you asked for changes",
  asked: "your review asked",
  "not-reviewed": "not reviewed by you"
}
const STANCE_CLASS: Record<MyStance, string> = {
  yours: "",
  approved: "reviewed",
  changes: "failed",
  asked: "stale",
  "not-reviewed": "stale"
}

const MyReviewTag = ({ pull, me }: { pull: PullSummary; me?: string }) => {
  const stance = myStance(pull, me)
  return stance ? (
    <span className={`tag stance ${STANCE_CLASS[stance]}`} title={`You are ${me}`}>
      {STANCE_LABEL[stance]}
    </span>
  ) : null
}

/** Someone else's open pull that you have not approved, by the host's account of reviews. */
const waitingForMe = (pull: PullSummary, me: string | undefined): boolean =>
  me !== undefined && !pull.draft && pull.author.toLowerCase() !== me.toLowerCase() && pull.approvals !== undefined && !pull.approvals.approved.some((name) => name.toLowerCase() === me.toLowerCase())

const matches = (pull: PullSummary, quick: Quick, brief: ReviewBrief | undefined, me: string | undefined): boolean => {
  switch (quick) {
    case "all":
      return true
    case "mine":
      return waitingForMe(pull, me)
    case "ready":
      return !pull.draft && pull.checks !== "failure" && pull.checks !== "pending" && pull.mergeable === "mergeable" && (pull.review === "approved" || pull.review === "none") && !shortOfApprovals(pull)
    case "failing":
      return pull.checks === "failure"
    case "conflicts":
      return pull.mergeable === "conflicting"
    case "review":
      return pull.review === "review-required" || pull.review === "changes-requested" || shortOfApprovals(pull) || (pull.approvals?.pending.length ?? 0) > 0
    case "approved":
      return pull.review === "approved"
    case "drafts":
      return pull.draft
    case "unreviewed":
      return !brief || brief.stale || brief.status === "failed"
  }
}

/** The base branch wants more approvals than it has. */
const shortOfApprovals = (pull: PullSummary): boolean => pull.approvals?.required !== undefined && pull.approvals.approved.length < pull.approvals.required

const pullSortValue = (pull: PullSummary, key: PullSortKey): string | number | undefined => {
  switch (key) {
    case "updated":
      return Date.parse(pull.updatedAt)
    case "created":
      return Date.parse(pull.createdAt)
    case "title":
      return pull.title
    case "author":
      return pull.author
    case "checks":
      return CHECK_RANK[pull.checks]
    case "merge":
      return MERGE_RANK[pull.mergeable]
    case "review":
      return REVIEW_RANK[pull.review]
    case "approvals":
      return pull.approvals ? pull.approvals.approved.length - (pull.approvals.required ?? 0) / 1000 : undefined
    case "size":
      return pull.additions === undefined && pull.deletions === undefined ? undefined : (pull.additions ?? 0) + (pull.deletions ?? 0)
    case "number":
      return pull.number
  }
}

const names = (list: string[]): string => (list.length ? list.join(", ") : "nobody")

/* -------------------------------------------------------------------------- */
/*  Signals: what a pull's state looks like at a glance                       */
/* -------------------------------------------------------------------------- */

const ICONS = {
  check: "M3.5 8.5l3 3 6-7",
  cross: "M4 4l8 8M12 4l-8 8",
  clock: "M8 4.5V8l2.2 1.6M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0z",
  dash: "M4 8h8",
  merge: "M5 4.2v7.6M5 5.5c0 3 2.5 4 6 4M5 2.5a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2zM5 10.3a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2zM11 7.9a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2z",
  pull: "M4.5 5.6v4.8M11.5 10.4V7.2a2 2 0 0 0-2-2H8M9.4 3.6L7.8 5.2l1.6 1.6M4.5 2.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2zM4.5 10.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2zM11.5 10.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 0 0 0-3.2z",
  alert: "M8 2.6l5.8 10.2H2.2L8 2.6zM8 6.6v3M8 11.4v.2",
  lock: "M4.5 7.2h7v5.6h-7zM6 7.2V5.4a2 2 0 0 1 4 0v1.8",
  out: "M6 3.5h6.5V10M12.2 3.8L4 12",
  search: "M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zM10.7 10.7L14 14",
  back: "M9.5 3.5L5 8l4.5 4.5",
  send: "M8 13V3.5M3.8 7.6L8 3.4l4.2 4.2",
  show: "M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6z",
  hide: "M1.8 8s2.3-4.2 6.2-4.2S14.2 8 14.2 8s-2.3 4.2-6.2 4.2S1.8 8 1.8 8zM8 6.2a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zM2.5 2.5l11 11",
  spark: "M8 2v3M8 11v3M2 8h3M11 8h3M3.8 3.8l2 2M10.2 10.2l2 2M12.2 3.8l-2 2M5.8 10.2l-2 2"
} as const

const Icon = ({ name, size = 14 }: { name: keyof typeof ICONS; size?: number }) => (
  <svg className="icon" width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={ICONS[name]} />
  </svg>
)

/** A stable hue per name, so the same person is the same colour everywhere. */
const hueOf = (name: string): number => {
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  return hash % 360
}

/** A person as a coloured initial; `state` rings it with where they stand on a pull. */
const Avatar = ({ name, state, size = 20 }: { name: string; state?: "approved" | "changes" | "pending"; size?: number }) => (
  <span
    className={`avatar ${state ?? ""}`}
    style={
      {
        "--h": hueOf(name.toLowerCase()),
        width: size,
        height: size,
        fontSize: Math.round(size * 0.5)
      } as React.CSSProperties
    }
    title={state ? `${name}: ${state === "approved" ? "approved" : state === "changes" ? "asked for changes" : "asked, not answered"}` : name}
  >
    {(name.replace(/[^\p{L}\p{N}]/gu, "")[0] ?? "?").toUpperCase()}
  </span>
)

/** The one thing a pull most needs, worst first. Every pull is in exactly one. */
type Health = "failing" | "conflicts" | "ready" | "draft" | "waiting"
const healthOf = (pull: PullSummary): Health => (pull.draft ? "draft" : pull.checks === "failure" ? "failing" : pull.mergeable === "conflicting" ? "conflicts" : matches(pull, "ready", undefined, undefined) ? "ready" : "waiting")
const HEALTH_ORDER: Health[] = ["ready", "waiting", "failing", "conflicts", "draft"]
const HEALTH_LABEL: Record<Health, string> = {
  ready: "ready to merge",
  waiting: "waiting on review or checks",
  failing: "failing checks",
  conflicts: "conflicts",
  draft: "draft"
}
const HEALTH_ICON: Record<Health, keyof typeof ICONS> = {
  ready: "check",
  waiting: "pull",
  failing: "cross",
  conflicts: "alert",
  draft: "pull"
}
const HEALTH_QUICK: Record<Health, Quick> = {
  ready: "ready",
  waiting: "review",
  failing: "failing",
  conflicts: "conflicts",
  draft: "drafts"
}

const CHECK_ICON: Record<PullSummary["checks"], keyof typeof ICONS> = {
  success: "check",
  failure: "cross",
  pending: "clock",
  none: "dash"
}
const MERGE_ICON: Record<PullSummary["mergeable"], keyof typeof ICONS> = {
  mergeable: "merge",
  conflicting: "alert",
  blocked: "lock",
  unknown: "dash"
}

/** Checks as a strip of segments, one per run, then "2/3". */
const ChecksSignal = ({ pull }: { pull: PullSummary }) => {
  if (pull.checks === "none") return <span className="signal quiet">no checks</span>
  const passed = pull.checkRuns.filter((check) => check.state === "success").length
  const shown = pull.checkRuns.slice(0, 10)
  return (
    <span className={`signal ${CHECK_TONE[pull.checks]}`} title={pull.checkRuns.map((check) => `${check.name}: ${check.state}`).join("\n")}>
      <span className="segments" aria-hidden="true">
        {shown.map((check, i) => (
          <i key={i} className={CHECK_TONE[check.state]} />
        ))}
      </span>
      {fmt(passed)}/{fmt(pull.checkRuns.length)}
    </span>
  )
}

const MergeSignal = ({ pull }: { pull: PullSummary }) => (
  <span className={`signal ${pull.mergeable === "mergeable" ? "calm" : MERGE_TONE[pull.mergeable] || "quiet"}`}>
    <Icon name={MERGE_ICON[pull.mergeable]} />
    {pull.mergeable === "unknown" ? "unknown" : MERGE_LABEL[pull.mergeable]}
  </span>
)

/** Who reviewed, as faces, then how far the pull is from what its branch wants. */
const ReviewSignal = ({ pull, compact }: { pull: PullSummary; compact?: boolean }) => {
  const a = pull.approvals
  const faces = a ? [...a.approved.map((name) => ({ name, state: "approved" as const })), ...a.changes.map((name) => ({ name, state: "changes" as const })), ...a.pending.map((name) => ({ name, state: "pending" as const }))] : []
  const detail = a ? `${REVIEW_LABEL[pull.review]}\napproved by ${names(a.approved)}${a.required !== undefined ? ` (${a.required} needed)` : ""}\nchanges requested by ${names(a.changes)}\nwaiting for ${names(a.pending)}` : undefined
  return (
    <span className={`signal ${REVIEW_TONE[pull.review] || "quiet"}`} title={detail}>
      {faces.length > 0 && (
        <span className="faces">
          {faces.slice(0, 4).map((face) => (
            <Avatar key={`${face.state}:${face.name}`} name={face.name} state={face.state} size={18} />
          ))}
          {faces.length > 4 && <span className="more">+{faces.length - 4}</span>}
        </span>
      )}
      {a?.required !== undefined ? `${fmt(a.approved.length)}/${fmt(a.required)} ` : ""}
      {/* In a row the faces and the count say it; the colour and the tooltip carry the word. */}
      {compact && faces.length > 0 && a?.required !== undefined ? null : REVIEW_LABEL[pull.review]}
    </span>
  )
}

/** Five blocks split by how much was added and removed, as hosts draw it. */
const DiffStat = ({ additions = 0, deletions = 0 }: { additions?: number; deletions?: number }) => {
  const total = additions + deletions
  const added = total === 0 ? 0 : Math.max(additions ? 1 : 0, Math.min(deletions ? 4 : 5, Math.round((additions / total) * 5)))
  return (
    <span className="diffstat" aria-hidden="true">
      {[0, 1, 2, 3, 4].map((i) => (
        <i key={i} className={total === 0 ? "" : i < added ? "add" : "del"} />
      ))}
    </span>
  )
}

/* -------------------------------------------------------------------------- */
/*  Repositories                                                              */
/* -------------------------------------------------------------------------- */

/** How a saved token is named on the page: its label, else whose it is. */
/** "3 repositories", "1 project". */
const countOf = (n: number, words: HostWords): string => plural(n, words.repoNoun, words.repoNoun === "project" ? "projects" : "repositories")

const tokenName = (token: TokenView): string => token.label || (token.login ? `${token.login}'s token` : `token ${token.id.slice(0, 4)}`)

/** Where the add form's token choice points: a saved token, a new one, or the app. */
const NEW_TOKEN = "new"
const APP = "app"

/** The token most repositories already share, which a new repository most likely wants too. */
const likeliestToken = (tokens: TokenView[]): string =>
  tokens.length ? [...tokens].sort((a, b) => b.repos - a.repos)[0].id : NEW_TOKEN

interface ReposPanelProps {
  host: PullsHost
  words: HostWords
  overview: Overview
  base: string
  apiKey: string
  onChanged: () => Promise<void>
}

const ReposPanel = ({ host, words, overview, base, apiKey, onChanged }: ReposPanelProps) => {
  const [fullName, setFullName] = useState("")
  const [token, setToken] = useState("")
  const [readsWith, setReadsWith] = useState<string>(() => (overview.tokens.length ? likeliestToken(overview.tokens) : overview.appAuth ? APP : NEW_TOKEN))
  // A token saved or removed elsewhere on the page: never post a dead id, and offer a fresh one.
  useEffect(() => {
    const known = readsWith === APP ? overview.appAuth : readsWith === NEW_TOKEN || overview.tokens.some((entry) => entry.id === readsWith)
    if (!known || (readsWith === NEW_TOKEN && overview.tokens.length > 0 && !token)) setReadsWith(overview.tokens.length ? likeliestToken(overview.tokens) : overview.appAuth ? APP : NEW_TOKEN)
  }, [overview.tokens, overview.appAuth])
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | undefined>()
  const [confirm, setConfirm] = useState<string | null>(null)
  const [picker, setPicker] = useState<Array<{
    fullName: string
    account: string
  }> | null>(null)

  const run = async (what: string, action: () => Promise<unknown>) => {
    setBusy(what)
    setError(undefined)
    try {
      await action()
      await onChanged()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(null)
    }
  }

  const add = (e: FormEvent) => {
    e.preventDefault()
    const name = fullName.trim()
    if (!name) return
    void run("add", async () => {
      const body = readsWith === NEW_TOKEN ? { token: token.trim() } : readsWith === APP ? {} : { tokenId: readsWith }
      const answer = await api<{ repo: RepoView }>(`${base}/repos`, apiKey, {
        method: "POST",
        body: { fullName: name, ...body }
      })
      setFullName("")
      setToken("")
      // A token pasted here is saved now: the next repository can pick it.
      if (readsWith === NEW_TOKEN && answer.repo.tokenId) setReadsWith(answer.repo.tokenId)
    })
  }

  const addFromApp = (name: string) =>
    run(`add:${name}`, async () => {
      await api(`${base}/repos`, apiKey, {
        method: "POST",
        body: { fullName: name }
      })
      setPicker((list) => list && list.filter((entry) => entry.fullName !== name))
    })

  const loadPicker = () =>
    run("picker", async () => {
      const answer = await api<{
        repositories: Array<{ fullName: string; account: string }>
      }>(`${base}/app/repositories`, apiKey)
      const watched = new Set(overview.repos.map((repo) => repo.fullName.toLowerCase()))
      setPicker(answer.repositories.filter((entry) => !watched.has(entry.fullName.toLowerCase())))
    })

  return (
    <section className="panel">
      <div className="section-heading">
        <h2>
          {words.repoNoun === "project" ? "Projects" : "Repositories"}
          <span className="count">{fmt(overview.repos.length)}</span>
        </h2>
        <span className="muted">{overview.host.baseUrl}</span>
      </div>
      {error && <div className="error">{error}</div>}
      {overview.repos.length === 0 ? (
        <div className="empty">Nothing watched yet. Add a {words.repoNoun} below.</div>
      ) : (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>{words.repoNoun}</th>
                <th>reads with</th>
                <th>open</th>
                <th>failing</th>
                <th>synced</th>
                <th title="Review new and updated pulls in the background while the models are idle">auto-review</th>
                <th title="Triage new issues in the background; replies and labels still wait for a click">auto-triage</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {overview.repos.map((repo) => {
                const failing = repo.pulls.filter((pull) => pull.checks === "failure").length
                return (
                  <tr key={repo.id} className={repo.error ? "repo-error" : ""}>
                    <td>
                      <ExternalLink href={repo.url} className="entity-name">
                        {repo.fullName}
                      </ExternalLink>
                      {repo.error && <div className="repo-problem">{repo.error}</div>}
                    </td>
                    <td>
                      <select
                        className="mini"
                        value={repo.tokenId ?? APP}
                        disabled={busy !== null}
                        aria-label={`What ${repo.fullName} reads with`}
                        onChange={(e) =>
                          void run(`token:${repo.id}`, () =>
                            api(`${base}/repos/${repo.id}`, apiKey, {
                              method: "PUT",
                              body: {
                                tokenId: e.target.value === APP ? null : e.target.value
                              }
                            })
                          )
                        }
                      >
                        {overview.tokens.map((token) => (
                          <option key={token.id} value={token.id}>
                            {tokenName(token)}
                          </option>
                        ))}
                        {(overview.appAuth || repo.auth === "app") && <option value={APP}>GitHub App</option>}
                      </select>
                      {repo.tokenRefused && <div className="repo-problem">refused: replace the token below</div>}
                    </td>
                    <td>{fmt(repo.pulls.length)}</td>
                    <td className={failing ? "bad-text" : "muted"}>{fmt(failing)}</td>
                    <td className="muted" title={repo.syncedAt}>
                      {repo.syncing ? "syncing…" : repo.syncedAt ? timeAgo(repo.syncedAt) : repo.error ? "never" : "pending"}
                    </td>
                    <td className="auto">
                      <input
                        type="checkbox"
                        checked={repo.autoReview}
                        disabled={busy !== null || !overview.review.available}
                        aria-label={`Auto-review ${repo.fullName}`}
                        title={overview.review.available ? undefined : "Reviews are unavailable on this gateway"}
                        onChange={(e) =>
                          void run(`auto:${repo.id}`, () =>
                            api(`${base}/repos/${repo.id}`, apiKey, {
                              method: "PUT",
                              body: { autoReview: e.target.checked }
                            })
                          )
                        }
                      />
                    </td>
                    <td className="auto">
                      <input
                        type="checkbox"
                        checked={repo.autoTriage}
                        disabled={busy !== null || !repo.issuesSupported || !overview.review.available}
                        aria-label={`Auto-triage ${repo.fullName}`}
                        title={repo.issuesSupported ? undefined : "This host has no issue tracker the plugin reads"}
                        onChange={(e) =>
                          void run(`triage:${repo.id}`, () =>
                            api(`${base}/repos/${repo.id}`, apiKey, {
                              method: "PUT",
                              body: { autoTriage: e.target.checked }
                            })
                          )
                        }
                      />
                    </td>
                    <td className="actions">
                      <button
                        type="button"
                        className="ghost mini"
                        disabled={busy !== null}
                        onClick={() =>
                          void run(`sync:${repo.id}`, () =>
                            api(`${base}/repos/${repo.id}/sync`, apiKey, {
                              method: "POST"
                            })
                          )
                        }
                      >
                        {busy === `sync:${repo.id}` ? "…" : "sync"}
                      </button>{" "}
                      {confirm === repo.id ? (
                        <>
                          <button
                            type="button"
                            className="danger mini"
                            disabled={busy !== null}
                            onClick={() =>
                              void run(`remove:${repo.id}`, () =>
                                api(`${base}/repos/${repo.id}`, apiKey, {
                                  method: "DELETE"
                                }).then(() => setConfirm(null))
                              )
                            }
                          >
                            remove
                          </button>{" "}
                          <button type="button" className="ghost mini" onClick={() => setConfirm(null)}>
                            keep
                          </button>
                        </>
                      ) : (
                        <button type="button" className="ghost mini" disabled={busy !== null} onClick={() => setConfirm(repo.id)}>
                          remove
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <form className="newkey create" onSubmit={add}>
        <input placeholder={words.fullNameHint} value={fullName} onChange={(e) => setFullName(e.target.value)} aria-label={`${words.repoNoun} name`} disabled={busy !== null} spellCheck={false} />
        {(overview.tokens.length > 0 || overview.appAuth) && (
          <select value={readsWith} onChange={(e) => setReadsWith(e.target.value)} aria-label="Reads with" disabled={busy !== null}>
            {overview.tokens.map((saved) => (
              <option key={saved.id} value={saved.id}>
                {tokenName(saved)}
                {saved.repos ? ` · ${countOf(saved.repos, words)}` : ""}
              </option>
            ))}
            {overview.appAuth && <option value={APP}>GitHub App</option>}
            <option value={NEW_TOKEN}>paste a new token…</option>
          </select>
        )}
        {readsWith === NEW_TOKEN && (
          <input type="password" placeholder="access token" value={token} onChange={(e) => setToken(e.target.value)} aria-label="Access token" disabled={busy !== null} autoComplete="off" />
        )}
        <button type="submit" className="primary" disabled={busy !== null || !fullName.trim() || (readsWith === NEW_TOKEN && !token.trim())}>
          {busy === "add" ? "…" : `watch ${words.repoNoun}`}
        </button>
        {host === "github" && overview.appAuth && (
          <button type="button" className="ghost" disabled={busy !== null} onClick={() => void loadPicker()}>
            {busy === "picker" ? "…" : "pick from the App"}
          </button>
        )}
        {readsWith === NEW_TOKEN && <span className="muted">{words.tokenHint} Saved once, it is offered for the next {words.repoNoun} too.</span>}
      </form>
      {picker && (
        <div className="picker">
          {picker.length === 0 ? (
            <div className="empty">The App sees no other repositories. Install it on more at GitHub.</div>
          ) : (
            picker.map((entry) => (
              <div key={entry.fullName} className="picker-row">
                <span className="entity-name">{entry.fullName}</span>
                <span className="muted">{entry.account}</span>
                <button type="button" className="mini" disabled={busy !== null} onClick={() => void addFromApp(entry.fullName)}>
                  {busy === `add:${entry.fullName}` ? "…" : "watch"}
                </button>
              </div>
            ))
          )}
          <button type="button" className="ghost mini" onClick={() => setPicker(null)}>
            close
          </button>
        </div>
      )}
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/*  Tokens: saved once, shared by any number of repositories                  */
/* -------------------------------------------------------------------------- */

interface TokenPickerState {
  tokenId: string
  repositories: Array<{ fullName: string; watched: boolean }>
  chosen: string[]
  /** Per name: what went wrong adding it. */
  failed: Record<string, string>
  filter: string
}

const TokensPanel = ({ host, words, overview, base, apiKey, onChanged }: ReposPanelProps) => {
  const [label, setLabel] = useState("")
  const [token, setToken] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  /** The token whose value is being replaced, or relabelled. */
  const [replacing, setReplacing] = useState<{
    id: string
    value: string
  } | null>(null)
  const [renaming, setRenaming] = useState<{
    id: string
    value: string
  } | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [picker, setPicker] = useState<TokenPickerState | null>(null)

  const run = async (what: string, action: () => Promise<string | void>) => {
    setBusy(what)
    setError(undefined)
    setNotice(undefined)
    try {
      const said = await action()
      if (said) setNotice(said)
      await onChanged()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(null)
    }
  }

  const openPicker = (tokenId: string) =>
    run(`pick:${tokenId}`, async () => {
      const answer = await api<{
        repositories: Array<{ fullName: string; watched: boolean }>
      }>(`${base}/tokens/${tokenId}/repos`, apiKey)
      setPicker({
        tokenId,
        repositories: answer.repositories,
        chosen: [],
        failed: {},
        filter: ""
      })
    })

  const save = (e: FormEvent) => {
    e.preventDefault()
    if (!token.trim()) return
    void run("save", async () => {
      const answer = await api<{ token: TokenView; existed: boolean }>(`${base}/tokens`, apiKey, {
        method: "POST",
        body: {
          token: token.trim(),
          ...(label.trim() ? { label: label.trim() } : {})
        }
      })
      setToken("")
      setLabel("")
      if (overview.canListRepos) {
        const listed = await api<{
          repositories: Array<{ fullName: string; watched: boolean }>
        }>(`${base}/tokens/${answer.token.id}/repos`, apiKey)
        setPicker({
          tokenId: answer.token.id,
          repositories: listed.repositories,
          chosen: [],
          failed: {},
          filter: ""
        })
      }
      return answer.existed ? `That token was already saved as ${tokenName(answer.token)}.` : `Saved${answer.token.login ? `: it is ${answer.token.login}` : ""}.`
    })
  }

  const replace = (id: string, value: string) =>
    run(`replace:${id}`, async () => {
      const answer = await api<{ token: TokenView }>(`${base}/tokens/${id}`, apiKey, { method: "PUT", body: { token: value.trim() } })
      setReplacing(null)
      return `Replaced${answer.token.login ? `; it is ${answer.token.login}` : ""}. ${answer.token.repos ? `${countOf(answer.token.repos, words)} sync with it now.` : ""}`
    })

  const watchChosen = (state: TokenPickerState) =>
    run("watch", async () => {
      const failed: Record<string, string> = {}
      let added = 0
      for (const fullName of state.chosen) {
        try {
          await api(`${base}/repos`, apiKey, {
            method: "POST",
            body: { fullName, tokenId: state.tokenId }
          })
          added++
        } catch (e) {
          failed[fullName] = messageOf(e)
        }
      }
      const watched = new Set(state.chosen.filter((name) => !failed[name]))
      setPicker({
        ...state,
        repositories: state.repositories.map((entry) => (watched.has(entry.fullName) ? { ...entry, watched: true } : entry)),
        chosen: Object.keys(failed),
        failed
      })
      return `Watching ${countOf(added, words)} more${Object.keys(failed).length ? `; ${fmt(Object.keys(failed).length)} could not be added` : ""}.`
    })

  const pickerToken = picker && overview.tokens.find((entry) => entry.id === picker.tokenId)
  const shown = picker ? picker.repositories.filter((entry) => !picker.filter || entry.fullName.toLowerCase().includes(picker.filter.toLowerCase())) : []
  const choosable = shown.filter((entry) => !entry.watched).map((entry) => entry.fullName)

  return (
    <section className="panel">
      <div className="section-heading">
        <h2>
          Tokens
          <span className="count">{fmt(overview.tokens.length)}</span>
        </h2>
      </div>
      {error && <div className="error">{error}</div>}
      {notice && <div className="success-bar">{notice}</div>}
      {overview.tokens.length > 0 && (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                <th>token</th>
                <th>is</th>
                <th>{words.repoNoun === "project" ? "projects" : "repositories"}</th>
                <th>saved</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {overview.tokens.map((saved) => (
                <tr key={saved.id} className={saved.refused ? "repo-error" : ""}>
                  <td>
                    {renaming?.id === saved.id ? (
                      <form
                        className="inline-edit"
                        onSubmit={(e) => {
                          e.preventDefault()
                          void run(`label:${saved.id}`, () =>
                            api(`${base}/tokens/${saved.id}`, apiKey, {
                              method: "PUT",
                              body: { label: renaming.value.trim() }
                            }).then(() => setRenaming(null))
                          )
                        }}
                      >
                        <input value={renaming.value} onChange={(e) => setRenaming({ id: saved.id, value: e.target.value })} aria-label="Label" placeholder="label" autoFocus disabled={busy !== null} />
                        <button type="submit" className="mini" disabled={busy !== null}>save</button>{" "}
                        <button type="button" className="ghost mini" onClick={() => setRenaming(null)}>cancel</button>
                      </form>
                    ) : (
                      <>
                        <span className="entity-name">{tokenName(saved)}</span>
                        {saved.kind && <span className="tag">{saved.kind}</span>}
                      </>
                    )}
                    {saved.refused > 0 && (
                      <div className="repo-problem">
                        {HOST_NAMES[host]} refused it for {countOf(saved.refused, words)}: expired or revoked
                      </div>
                    )}
                  </td>
                  <td className="muted">{saved.login ?? "—"}</td>
                  <td>{fmt(saved.repos)}</td>
                  <td className="muted" title={saved.replacedAt ?? saved.addedAt}>
                    {saved.replacedAt ? `replaced ${timeAgo(saved.replacedAt)}` : `${timeAgo(saved.addedAt)} by ${saved.addedBy}`}
                  </td>
                  <td className="actions">
                    {replacing?.id === saved.id ? (
                      <form
                        className="inline-edit"
                        onSubmit={(e) => {
                          e.preventDefault()
                          if (replacing.value.trim()) void replace(saved.id, replacing.value)
                        }}
                      >
                        <input
                          type="password"
                          value={replacing.value}
                          onChange={(e) =>
                            setReplacing({
                              id: saved.id,
                              value: e.target.value
                            })
                          }
                          aria-label="New token"
                          placeholder="new token"
                          autoFocus
                          autoComplete="off"
                          disabled={busy !== null}
                        />
                        <button type="submit" className="primary mini" disabled={busy !== null || !replacing.value.trim()}>
                          {busy === `replace:${saved.id}` ? "…" : saved.repos ? `replace for ${countOf(saved.repos, words)}` : "replace"}
                        </button>{" "}
                        <button type="button" className="ghost mini" onClick={() => setReplacing(null)}>cancel</button>
                      </form>
                    ) : confirm === saved.id ? (
                      <>
                        <button
                          type="button"
                          className="danger mini"
                          disabled={busy !== null}
                          onClick={() =>
                            void run(`remove:${saved.id}`, () =>
                              api(`${base}/tokens/${saved.id}`, apiKey, {
                                method: "DELETE"
                              }).then(() => setConfirm(null))
                            )
                          }
                        >
                          remove
                        </button>{" "}
                        <button type="button" className="ghost mini" onClick={() => setConfirm(null)}>keep</button>
                      </>
                    ) : (
                      <>
                        <button type="button" className={saved.refused ? "primary mini" : "ghost mini"} disabled={busy !== null} onClick={() => setReplacing({ id: saved.id, value: "" })}>
                          replace
                        </button>{" "}
                        <button
                          type="button"
                          className="ghost mini"
                          disabled={busy !== null}
                          onClick={() =>
                            setRenaming({
                              id: saved.id,
                              value: saved.label ?? ""
                            })
                          }
                        >
                          label
                        </button>{" "}
                        {overview.canListRepos && (
                          <>
                            <button type="button" className="ghost mini" disabled={busy !== null} onClick={() => void openPicker(saved.id)}>
                              {busy === `pick:${saved.id}` ? "…" : `add ${words.repoNoun === "project" ? "projects" : "repositories"}`}
                            </button>{" "}
                          </>
                        )}
                        <button
                          type="button"
                          className="ghost mini"
                          disabled={busy !== null || saved.repos > 0}
                          title={saved.repos > 0 ? `Move or remove its ${words.repoNoun === "project" ? "projects" : "repositories"} first` : undefined}
                          onClick={() => setConfirm(saved.id)}
                        >
                          remove
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {picker && (
        <div className="picker">
          <div className="picker-row">
            <span className="entity-name">
              {pickerToken ? tokenName(pickerToken) : "This token"} reads {countOf(picker.repositories.length, words)}
              {picker.repositories.length >= 300 ? " (the 300 most recently updated)" : ""}
            </span>
            {picker.repositories.length > 8 && (
              <input value={picker.filter} onChange={(e) => setPicker({ ...picker, filter: e.target.value })} placeholder="filter" aria-label="Filter" spellCheck={false} />
            )}
            <button
              type="button"
              className="ghost mini"
              disabled={busy !== null || choosable.length === 0}
              onClick={() =>
                setPicker({
                  ...picker,
                  chosen: choosable.every((name) => picker.chosen.includes(name)) ? picker.chosen.filter((name) => !choosable.includes(name)) : [...new Set([...picker.chosen, ...choosable])]
                })
              }
            >
              {choosable.length && choosable.every((name) => picker.chosen.includes(name)) ? "choose none" : `choose all ${fmt(choosable.length)}`}
            </button>
            <button type="button" className="primary mini" disabled={busy !== null || picker.chosen.length === 0} onClick={() => void watchChosen(picker)}>
              {busy === "watch" ? "…" : `watch ${fmt(picker.chosen.length)}`}
            </button>
            <button type="button" className="ghost mini" onClick={() => setPicker(null)}>
              close
            </button>
          </div>
          {picker.repositories.length === 0 ? (
            <div className="empty">The token reads no {words.repoNoun === "project" ? "projects" : "repositories"}.</div>
          ) : (
            <div className="picker-list">
              {shown.map((entry) => (
                <label key={entry.fullName} className="picker-row">
                  <input
                    type="checkbox"
                    checked={entry.watched || picker.chosen.includes(entry.fullName)}
                    disabled={entry.watched || busy !== null}
                    onChange={(e) =>
                      setPicker({
                        ...picker,
                        chosen: e.target.checked ? [...picker.chosen, entry.fullName] : picker.chosen.filter((name) => name !== entry.fullName)
                      })
                    }
                  />
                  <span className="entity-name">{entry.fullName}</span>
                  {entry.watched && <span className="muted">watched</span>}
                  {picker.failed[entry.fullName] && <span className="repo-problem">{picker.failed[entry.fullName]}</span>}
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      <form className="newkey create" onSubmit={save}>
        <input placeholder="label (optional)" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Label" disabled={busy !== null} />
        <input type="password" placeholder="access token" value={token} onChange={(e) => setToken(e.target.value)} aria-label="Access token" disabled={busy !== null} autoComplete="off" />
        <button type="submit" className="primary" disabled={busy !== null || !token.trim()}>
          {busy === "save" ? "…" : "save token"}
        </button>
        <span className="muted">{words.tokenHint}</span>
      </form>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/*  Host settings: GitHub App, self-hosted URL                                */
/* -------------------------------------------------------------------------- */

interface HostPanelProps {
  host: PullsHost
  words: HostWords
  overview: Overview
  base: string
  apiKey: string
  onChanged: () => Promise<void>
}

const HostPanel = ({ host, words, overview, base, apiKey, onChanged }: HostPanelProps) => {
  const [appId, setAppId] = useState("")
  const [privateKey, setPrivateKey] = useState("")
  const [baseUrl, setBaseUrl] = useState(overview.host.baseUrl)
  const [me, setMe] = useState(overview.me.name ?? "")
  useEffect(() => setMe(overview.me.name ?? ""), [overview.me.name])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const [notice, setNotice] = useState<string | undefined>()
  const [confirming, setConfirming] = useState(false)
  useEffect(() => setBaseUrl(overview.host.baseUrl), [overview.host.baseUrl])

  const run = async (action: () => Promise<unknown>, done: string) => {
    setBusy(true)
    setError(undefined)
    setNotice(undefined)
    try {
      await action()
      await onChanged()
      setNotice(done)
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  const app = overview.host.app ?? null
  return (
    <section className="panel">
      <div className="section-heading">
        <h2>{host === "github" ? "GitHub App" : "Instance"}</h2>
        {host === "github" && <span className={`pill-s ${app ? "ok" : ""}`}>{app ? `installed as ${app.slug ?? app.appId}` : "not set up"}</span>}
      </div>
      {notice && <div className="success-bar">{notice}</div>}
      {error && <div className="error">{error}</div>}

      {host === "github" &&
        (app ? (
          <>
            <dl className="facts">
              <dt>App</dt>
              <dd>
                {app.name ?? app.slug ?? "GitHub App"} <span className="muted">· id {app.appId}</span>
              </dd>
              {app.installUrl && (
                <>
                  <dt>Install on more</dt>
                  <dd>
                    <ExternalLink href={app.installUrl}>{app.installUrl}</ExternalLink>
                  </dd>
                </>
              )}
            </dl>
            {confirming ? (
              <div className="row-actions">
                <span className="muted">Repositories that read through the App stop syncing until it is set up again.</span>
                <button type="button" className="danger" disabled={busy} onClick={() => void run(() => api(`${base}/app`, apiKey, { method: "DELETE" }).then(() => setConfirming(false)), "GitHub App removed.")}>
                  remove App
                </button>
                <button type="button" className="ghost" onClick={() => setConfirming(false)}>
                  keep
                </button>
              </div>
            ) : (
              <button type="button" className="ghost" disabled={busy} onClick={() => setConfirming(true)}>
                remove
              </button>
            )}
          </>
        ) : (
          <form
            className="app-form"
            onSubmit={(e) => {
              e.preventDefault()
              void run(
                () =>
                  api(`${base}/app`, apiKey, {
                    method: "PUT",
                    body: { appId: appId.trim(), privateKey }
                  }).then(() => (setAppId(""), setPrivateKey(""))),
                "GitHub App checked and saved. Repositories it is installed on can be watched without a token."
              )
            }}
          >
            <input placeholder="App ID" value={appId} onChange={(e) => setAppId(e.target.value)} aria-label="App ID" disabled={busy} inputMode="numeric" />
            <textarea placeholder="-----BEGIN RSA PRIVATE KEY-----" value={privateKey} onChange={(e) => setPrivateKey(e.target.value)} aria-label="Private key" disabled={busy} rows={4} spellCheck={false} />
            <div className="row-actions">
              <button type="submit" className="primary" disabled={busy || !appId.trim() || !privateKey.trim()}>
                {busy ? "…" : "set up App"}
              </button>
              <span className="muted">
                Create the App under your organisation&apos;s developer settings with read access to Pull requests, Contents, Checks and Commit statuses, install it on the repositories, then paste its App ID and a generated private key. The key stays on this server.
              </span>
            </div>
          </form>
        ))}

      <form
        className="newkey inline-setting"
        onSubmit={(e) => {
          e.preventDefault()
          void run(
            () =>
              api(`${base}/settings`, apiKey, {
                method: "PUT",
                body: { baseUrl: baseUrl.trim() }
              }),
            "Host saved; everything is syncing again."
          )
        }}
      >
        <label>
          <span className="muted">{host === "github" ? "GitHub Enterprise URL" : `${HOST_NAMES[host]} URL`}</span>
          <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} aria-label="Host URL" disabled={busy} spellCheck={false} />
        </label>
        <button type="submit" className="ghost" disabled={busy || baseUrl.trim() === overview.host.baseUrl}>
          save host
        </button>
      </form>

      <form
        className="newkey inline-setting"
        onSubmit={(e) => {
          e.preventDefault()
          void run(
            () =>
              api(`${base}/settings`, apiKey, {
                method: "PUT",
                body: { me: me.trim() }
              }),
            me.trim() ? `Pulls you have not approved are marked; you are ${me.trim().replace(/^@/, "")}.` : "Username cleared."
          )
        }}
      >
        <label>
          <span className="muted">
            you on {HOST_NAMES[host]}
            {overview.me.detected && <em> · the token belongs to {overview.me.detected}</em>}
          </span>
          <input value={me} onChange={(e) => setMe(e.target.value)} aria-label={`Your username on ${HOST_NAMES[host]}`} placeholder={overview.me.detected ?? "username"} disabled={busy} spellCheck={false} />
        </label>
        <button type="submit" className="ghost" disabled={busy || me.trim().replace(/^@/, "") === (overview.me.name ?? "")}>
          save
        </button>
        <span className="muted">Marks the {words.nouns} waiting for your approval. Left blank, the name the token reports is used.</span>
      </form>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/*  A developer's own name on the host                                        */
/* -------------------------------------------------------------------------- */

interface MePanelProps extends HostPanelProps {
  /** No name yet: the panel asks at the top of the page instead of waiting at the bottom. */
  asking?: boolean
  /** Said once a name is saved, where the panel was, since the panel itself then moves. */
  onSaved: (message: string) => void
}

/** For a developer the plugin is shared with: who they are on the host, for their eyes only. */
const MePanel = ({ host, words, overview, base, apiKey, onChanged, asking = false, onSaved }: MePanelProps) => {
  const [me, setMe] = useState(overview.me.name ?? "")
  useEffect(() => setMe(overview.me.name ?? ""), [overview.me.name])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const name = me.trim().replace(/^@/, "")
  const view = `\u201c${QUICK_LABEL.mine}\u201d`
  const save = async (value = name, from?: string) => {
    setBusy(true)
    setError(undefined)
    try {
      await api(`${base}/me`, apiKey, { method: "PUT", body: { me: value } })
      onSaved(
        value
          ? `You are ${value} on ${HOST_NAMES[host]}${from ? `, ${from}` : ""}. The ${words.nouns} waiting for your approval are under ${view}, and marked in the list.${from ? " Not you? Change it under You on " + HOST_NAMES[host] + " at the bottom of the page." : ""}`
          : `Username cleared: ${view} is hidden until you set one.`
      )
      await onChanged()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }

  // Opened from VS Code signed in to GitHub: no name yet, so use that one, once.
  // Never on an Enterprise server, where a github.com login would be someone else's.
  const hint = hostNameHint(host)
  useEffect(() => {
    if (!hint || overview.me.name) return
    forgetHostName(host)
    if (host === "github" && !isGitHubDotCom(overview.host.baseUrl)) return
    void save(hint, "taken from your GitHub sign-in in VS Code")
    // Once per page load, on the first overview that has no name.
  }, [hint, overview.me.name])

  return (
    <section className={`panel ${asking ? "ask-me" : ""}`} id="you-on-host">
      <div className="section-heading">
        <h2>{asking ? `Who are you on ${HOST_NAMES[host]}?` : `You on ${HOST_NAMES[host]}`}</h2>
      </div>
      {asking && (
        <p className="ask-me-lead">
          Your username gives the {words.nouns} waiting for your approval a view of their own, {view}, and marks them in the list. Only you see it; nothing is posted.
        </p>
      )}
      {error && <div className="error">{error}</div>}
      <form
        className="newkey inline-setting"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <label>
          <span className="muted">username</span>
          <input id="you-on-host-name" value={me} onChange={(e) => setMe(e.target.value)} aria-label={`Your username on ${HOST_NAMES[host]}`} placeholder={`your ${HOST_NAMES[host]} username`} disabled={busy} spellCheck={false} autoFocus={asking} />
        </label>
        <button type="submit" className={asking ? "primary" : "ghost"} disabled={busy || !name || name === (overview.me.name ?? "")}>
          {busy ? "…" : "save"}
        </button>
        {!asking && <span className="muted">Marks the {words.nouns} waiting for your approval, on your page only. Repositories and settings are the admin&apos;s.</span>}
      </form>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/*  One pull                                                                  */
/* -------------------------------------------------------------------------- */

const languageOf = (path: string): string => {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase()
  return ext === path.toLowerCase() ? "text" : ext
}

/** Seconds as the eye reads a wait: `42 s`, `1:05`. */
const clock = (seconds: number): string => (seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`)

interface PullViewProps {
  detail: PullPage
  /** Loads the description's images through the gateway. */
  images?: ImageLoader
  words: HostWords
  host: PullsHost
  review: ReviewSetup
  me?: string
  onBack: () => void
  onReview: () => Promise<void>
  onApprove: () => Promise<void>
  /** A developer the plugin is shared with: never approves as the token. */
  member?: boolean
  /** Puts a question to the model, about selected lines when there are some; answers the review with its thread. */
  onAsk: (question: string, quote?: ReviewQuote) => Promise<ReviewRecord>
}

/** Asks, and answers with the model's turn once it is there. Throws what the gateway said when it could not. */
type Ask = (question: string, quote?: ReviewQuote) => Promise<ReviewTurn | undefined>

/** A question on its way: shown at once, with the wait counted under it. */
interface PendingAsk {
  question: string
  quote?: ReviewQuote
  started: number
}

/** "lines 12–18", as a quote's place in its file is said. */
const linesOf = (quote: ReviewQuote): string => (quote.startLine ? (quote.endLine && quote.endLine !== quote.startLine ? `lines ${fmt(quote.startLine)}–${fmt(quote.endLine)}` : `line ${fmt(quote.startLine)}`) : "selected lines")

/** Seconds since `since`, ticking. */
const Elapsed = ({ since }: { since: number }) => {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return <span className="elapsed">{clock(Math.max(0, Math.round((now - since) / 1000)))}</span>
}

interface ComposerProps {
  value: string
  onChange: (value: string) => void
  onSend: () => void
  /** A question is with the model: typing goes on, sending waits. */
  busy: boolean
  /** Why nothing can be asked, in place of the placeholder. */
  off?: string
  placeholder: string
  label: string
  alias?: string
  /** Takes the keys whenever this changes to something: the box was just opened, or opened on other lines. */
  focusOn?: unknown
}

/** One box to ask in: it grows with the question, Enter sends, and it names the model that answers. */
const Composer = ({ value, onChange, onSend, busy, off, placeholder, label, alias, focusOn }: ComposerProps) => {
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`
  }, [value])
  useEffect(() => {
    if (focusOn !== undefined) box.current?.focus({ preventScroll: true })
  }, [focusOn])
  const ready = !busy && !off && value.trim() !== ""
  return (
    <form
      className={`composer ${off ? "off" : ""}`}
      onSubmit={(e: FormEvent) => {
        e.preventDefault()
        if (ready) onSend()
      }}
    >
      <textarea
        ref={box}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Enter sends; Shift+Enter, or an input method still composing, does not.
          if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return
          e.preventDefault()
          if (ready) onSend()
        }}
        rows={1}
        maxLength={4000}
        placeholder={off ?? placeholder}
        aria-label={label}
        disabled={!!off}
      />
      <div className="composer-bar">
        <span className="composer-hint">
          <kbd>Enter</kbd> to send, <kbd>Shift</kbd> <kbd>Enter</kbd> for a new line
        </span>
        {alias && (
          <span className="composer-model" title="The model that answers">
            {alias}
          </span>
        )}
        <button type="submit" className="send" disabled={!ready} title={busy ? "Waiting for the answer" : "Send"} aria-label="Send">
          <Icon name="send" size={16} />
        </button>
      </div>
    </form>
  )
}

/** A conversation with the model: questions on the right, answers on the left, the one being answered last. */
const AskTurns = ({ turns, alias, pending, showCode = true }: { turns: ReviewTurn[]; alias: string; pending?: PendingAsk; showCode?: boolean }) => {
  const question = (text: string, quote: ReviewQuote | undefined, key: string, title?: string) => (
    <div key={key} className="ask-turn user" title={title}>
      {quote && (
        <div className="ask-quote">
          <span className="ask-quote-ref">
            {quote.path} <span className="muted">{linesOf(quote)}</span>
          </span>
          {showCode && <pre>{quote.text}</pre>}
        </div>
      )}
      <p className="bubble">{text}</p>
    </div>
  )
  return (
    <div className="ask-turns" aria-live="polite">
      {turns.map((turn, index) =>
        turn.role === "user" ? (
          question(turn.text, turn.quote, `${turn.at}:${index}`, `${turn.by ?? "you"}, ${timeAgo(turn.at)}`)
        ) : (
          <div key={`${turn.at}:${index}`} className="ask-turn assistant">
            <div className="ask-who">
              <Icon name="spark" size={13} />
              <span>{alias}</span>
              <span className="muted" title={turn.at}>
                {turn.ms ? `${clock(Math.round(turn.ms / 1000))} · ` : ""}
                {timeAgo(turn.at)}
              </span>
            </div>
            <MarkdownView text={turn.text} />
            {turn.cutShort && <div className="cut-short">{turn.cutShort}</div>}
          </div>
        )
      )}
      {pending && question(pending.question, pending.quote, "pending")}
      {pending && (
        <div className="ask-turn assistant pending" role="status">
          <div className="ask-who">
            <Icon name="spark" size={13} />
            <span>{alias}</span>
            <span className="dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            <span className="muted">
              Thinking <Elapsed since={pending.started} />
            </span>
          </div>
        </div>
      )}
    </div>
  )
}

const STARTERS = ["Explain this change", "What could break?", "What should I test?"]

/** The questions asked about a pull and the model's answers, with a box for the next one. */
const AskThread = ({ review, noun, off, pending, ask }: { review: ReviewRecord; noun: string; off?: string; pending?: PendingAsk; ask: Ask }) => {
  const [question, setQuestion] = useState("")
  const [error, setError] = useState<string | undefined>()
  const send = (text: string) => {
    const asked = text.trim()
    if (!asked || pending || off) return
    setQuestion("")
    setError(undefined)
    void ask(asked).catch((e: unknown) => {
      // The question comes back to the box, unless another was started meanwhile.
      setQuestion((now) => now || asked)
      setError(messageOf(e))
    })
  }
  const thread = review.thread ?? []
  return (
    <div className="ask">
      <div className="ask-head">
        <h4>Ask about this {noun.toLowerCase()}</h4>
        {thread.length === 0 && !pending && !off && (
          <span className="starters">
            {STARTERS.map((starter) => (
              <button key={starter} type="button" className="starter" onClick={() => send(starter)}>
                {starter}
              </button>
            ))}
          </span>
        )}
      </div>
      {(thread.length > 0 || pending) && <AskTurns turns={thread} alias={review.alias} pending={pending} />}
      {error && <div className="error">{error}</div>}
      <Composer value={question} onChange={setQuestion} onSend={() => send(question)} busy={!!pending} off={off} placeholder="Ask a question, or select lines in a file below" label={`Ask about this ${noun.toLowerCase()}`} alias={review.alias} />
    </div>
  )
}

type PullFile = PullPage["files"][number]

/**
 * A file's diff. With a review to ask about, lines selected in it can be
 * asked about there and then: the question and its answer sit under the
 * diff, and join the pull's thread.
 */
const FileDiff = ({ file, alias, off, busy, ask }: { file: PullFile; alias?: string; off?: string; busy: boolean; ask?: Ask }) => {
  const [quote, setQuote] = useState<ReviewQuote | undefined>()
  /** The selection has not gone out with a question yet. */
  const [fresh, setFresh] = useState(false)
  const [turns, setTurns] = useState<ReviewTurn[]>([])
  const [waiting, setWaiting] = useState<PendingAsk | undefined>()
  const [question, setQuestion] = useState("")
  const [error, setError] = useState<string | undefined>()
  const dock = useRef<HTMLDivElement>(null)
  // The box opens under the diff, which may be below the window: bring it up to where the lines were picked.
  useEffect(() => {
    if (quote) dock.current?.scrollIntoView({ block: "nearest" })
  }, [quote])
  const send = () => {
    const asked = question.trim()
    if (!asked || !ask || busy || off) return
    const carried = fresh ? quote : undefined
    setQuestion("")
    setError(undefined)
    setWaiting({ question: asked, quote: carried, started: Date.now() })
    void ask(asked, carried)
      .then((answer) => {
        setFresh(false)
        setTurns((before) => [...before, { role: "user", text: asked, at: new Date().toISOString(), ...(carried ? { quote: carried } : {}) }, ...(answer ? [answer] : [])])
      })
      .catch((e: unknown) => {
        setQuestion((now) => now || asked)
        setError(messageOf(e))
      })
      .finally(() => setWaiting(undefined))
  }
  return (
    <DiffBlock
      patch={file.patch ?? ""}
      language={languageOf(file.path)}
      title={
        <>
          <span className={`tag file-${file.status}`}>{file.status}</span> {file.previousPath ? `${file.previousPath} → ` : ""}
          {file.path} <span className="ins-text">+{fmt(file.additions)}</span> <span className="del-text">−{fmt(file.deletions)}</span>
          {file.truncated && <span className="muted"> · cut at 60k characters</span>}
        </>
      }
      onPick={
        ask
          ? (selection) => {
              setQuote({ path: file.path, ...selection })
              setFresh(true)
              setError(undefined)
            }
          : undefined
      }
      pickLabel="Ask about these lines"
      footer={
        quote && (
          <div className="ask-dock" ref={dock}>
            <div className="ask-dock-head">
              <Icon name="spark" size={13} />
              <span>
                Ask about <b>{linesOf(quote)}</b>
              </span>
              <span className="spacer" />
              <button
                type="button"
                className="ghost mini icon-only"
                onClick={() => {
                  setQuote(undefined)
                  setTurns([])
                  setError(undefined)
                }}
                title="Close"
                aria-label="Close"
              >
                <Icon name="cross" size={12} />
              </button>
            </div>
            {(turns.length > 0 || waiting) && <AskTurns turns={turns} alias={alias ?? "model"} pending={waiting} showCode={false} />}
            {error && <div className="error">{error}</div>}
            <Composer value={question} onChange={setQuestion} onSend={send} busy={busy} off={off} placeholder={turns.length ? "Ask a follow-up" : "What do you want to know about these lines?"} label={`Ask about ${linesOf(quote)} of ${file.path}`} alias={alias} focusOn={quote} />
          </div>
        )
      }
    />
  )
}

const PullView = ({ detail, images, words, review, host, me, onBack, onReview, onApprove, onAsk, member = false }: PullViewProps) => {
  const [approving, setApproving] = useState(false)
  const [approveError, setApproveError] = useState<string | undefined>()
  const { pull } = detail
  /** This page asked and is waiting on the answer; `detail.reviewing` is the server saying one runs. */
  const [waiting, setWaiting] = useState(false)
  const reviewing = waiting || detail.reviewing
  const [reviewError, setReviewError] = useState<string | undefined>()
  const [elapsed, setElapsed] = useState(0)
  const since = detail.reviewingSince
  useEffect(() => {
    if (!reviewing) return
    // A review found already running counts from when the server started it.
    const started = since ? Date.parse(since) : Date.now()
    const tick = () => setElapsed(Math.max(0, Math.round((Date.now() - started) / 1000)))
    tick()
    const timer = setInterval(tick, 1000)
    return () => clearInterval(timer)
  }, [reviewing, since])
  const askReview = async () => {
    setWaiting(true)
    setReviewError(undefined)
    try {
      await onReview()
    } catch (e) {
      setReviewError(messageOf(e))
    } finally {
      setWaiting(false)
    }
  }
  const record = detail.review
  const stale = record && record.headSha !== pull.headSha
  const stance = myStance(pull, me)
  const approve = () => {
    setApproving(true)
    setApproveError(undefined)
    void onApprove()
      .catch((e: unknown) => setApproveError(messageOf(e)))
      .finally(() => setApproving(false))
  }
  const canReview = review.available && !!review.alias
  const cannotReview = !review.available ? "This gateway offers plugins no models" : !review.alias ? "No chat model is served" : undefined
  /** The one question the gateway takes at a time, whichever box it was asked in. */
  const [pending, setPending] = useState<PendingAsk | undefined>()
  const ask: Ask = async (question, quote) => {
    setPending({ question, quote, started: Date.now() })
    try {
      const updated = await onAsk(question, quote)
      const last = updated.thread?.[updated.thread.length - 1]
      return last?.role === "assistant" ? last : undefined
    } finally {
      setPending(undefined)
    }
  }
  /** There is a finished review to ask about, and nothing is rewriting it. */
  const askable = record?.status === "done" && !reviewing
  return (
    <section className="panel record pull-view">
      <div className="record-bar">
        <button type="button" className="ghost mini back" onClick={onBack}>
          <Icon name="back" /> {words.nouns}
        </button>
        <span className="pull-ref">
          {pull.repo}
          <b>
            {words.hash}
            {pull.number}
          </b>
        </span>
        <span className="spacer" />
        <ExternalLink href={pull.url} className="button ghost mini">
          open on {HOST_NAMES[host]} <Icon name="out" size={12} />
        </ExternalLink>
        {!member && stance !== "yours" && stance !== "approved" && (
          <button type="button" className="primary mini" disabled={approving} onClick={approve} title={`Approve on ${HOST_NAMES[host]} as the repository's token`}>
            {approving ? "approving…" : "approve"}
          </button>
        )}
      </div>
      {approveError && <div className="error">{approveError}</div>}

      <header className="pull-head">
        <h3 className="pull-title">
          {pull.title}{" "}
          <span className="number">
            {words.hash}
            {pull.number}
          </span>
        </h3>
        <p className="pull-line">
          <span className={`state ${pull.draft ? "draft" : "open"}`}>
            <Icon name="pull" />
            {pull.draft ? "Draft" : "Open"}
          </span>
          <span className="person">
            <Avatar name={pull.author} />
            <b>{pull.author}</b>
          </span>
          wants to merge <code>{pull.headRef}</code> into <code>{pull.baseRef}</code>
          <span className="dot-sep">updated {timeAgo(pull.updatedAt)}</span>
          <MyReviewTag pull={pull} me={me} />
        </p>
      </header>

      <div className="pull-layout">
        <div className="pull-col">
          <div className={`review-card ${reviewing ? "running" : ""}`}>
            <div className="review-head">
              <h3>
                <Icon name="spark" /> Model review
              </h3>
              {record && !reviewing && (
                <span className="review-meta">
                  <span>{record.alias}</span>
                  <span title={record.createdAt}>
                    {timeAgo(record.createdAt)}, in {clock(Math.round(record.ms / 1000))}
                  </span>
                  <span>asked by {record.requestedBy}</span>
                  {stale && <span className="tag stale">for an earlier commit {record.headSha.slice(0, 7)}</span>}
                  {record.status === "failed" && <span className="tag failed">failed</span>}
                  {record.cutShort && <span className="tag cut">cut short</span>}
                  {record.postedAt && (
                    <span className="tag reviewed">
                      posted as {record.postedAs?.replace("-", " ")} {timeAgo(record.postedAt)}
                      {httpUrl(record.postedUrl) && (
                        <>
                          {" · "}
                          <ExternalLink href={record.postedUrl}>view</ExternalLink>
                        </>
                      )}
                    </span>
                  )}
                </span>
              )}
              <span className="spacer" />
              {!reviewing && (
                <button type="button" className={record ? "ghost mini" : "primary"} disabled={!canReview} onClick={() => void askReview()} title={cannotReview}>
                  {record ? (stale ? "review this commit" : "review again") : `review with ${review.alias ?? "a model"}`}
                </button>
              )}
            </div>
            {reviewing && (
              <div className="review-running" role="status">
                <span className="meter" aria-hidden="true">
                  <span className="meter-fill indeterminate" style={{ width: "40%" }} />
                </span>
                <span>
                  <b>{review.alias ?? "The model"}</b> is reading the {words.noun} <span className="elapsed">{clock(elapsed)}</span>
                  <span className="muted"> · a minute or two is normal. It carries on if you leave; the review will be here when you come back.</span>
                </span>
              </div>
            )}
            {reviewError && <div className="error">{reviewError}</div>}
            {record ? (
              <>
                {record.cutShort && <div className="cut-short">{record.cutShort}</div>}
                {record.status === "failed" ? <div className="error">{record.error}</div> : <MarkdownView text={record.text} className={`review-body ${reviewing ? "superseded" : ""}`} />}
                {askable && <AskThread review={record} noun={words.noun} off={canReview ? undefined : "No model is serving reviews"} pending={pending} ask={ask} />}
              </>
            ) : (
              !reviewing && <p className="review-none">{cannotReview ? `${cannotReview}, so nothing can review this.` : `No model has read this ${words.noun} yet.`}</p>
            )}
          </div>

          <h3 className="sub">Description</h3>
          {detail.body.trim() ? <MarkdownView text={detail.body} className="pull-body" images={images} /> : <div className="empty">No description.</div>}

          <h3 className="sub">
            Files <span className="count">{fmt(detail.files.length)}</span>
          </h3>
          <div className="turns">
            {detail.files.map((file) => (
              <FileDiff key={`${file.status}:${file.path}`} file={file} alias={record?.alias} off={canReview ? undefined : "No model is serving reviews"} busy={!!pending} ask={askable && canReview ? ask : undefined} />
            ))}
            {detail.moreFiles > 0 && <div className="empty">{plural(detail.moreFiles, "more file")} not shown.</div>}
          </div>
        </div>

        <aside className="pull-rail" aria-label={`State of this ${words.noun}`}>
          <section>
            <h4>
              Checks
              <ChecksSignal pull={pull} />
            </h4>
            {pull.checkRuns.length > 0 && (
              <ul className="rail-list">
                {pull.checkRuns.map((check, i) => (
                  <li key={`${check.name}-${i}`} className={CHECK_TONE[check.state]} title={check.state}>
                    <Icon name={CHECK_ICON[check.state]} />
                    <ExternalLink href={check.url}>{check.name}</ExternalLink>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section>
            <h4>
              Merge
              <MergeSignal pull={pull} />
            </h4>
          </section>
          <section>
            <h4>
              Reviewers
              <span className={`signal ${REVIEW_TONE[pull.review] || "quiet"}`}>
                {pull.approvals?.required !== undefined ? `${fmt(pull.approvals.approved.length)}/${fmt(pull.approvals.required)} ` : ""}
                {REVIEW_LABEL[pull.review]}
              </span>
            </h4>
            {pull.approvals && pull.approvals.approved.length + pull.approvals.changes.length + pull.approvals.pending.length > 0 && (
              <ul className="rail-list people">
                {pull.approvals.approved.map((name) => (
                  <li key={`a:${name}`}>
                    <Avatar name={name} state="approved" />
                    {name}
                    <span className="ins-text">approved</span>
                  </li>
                ))}
                {pull.approvals.changes.map((name) => (
                  <li key={`c:${name}`}>
                    <Avatar name={name} state="changes" />
                    {name}
                    <span className="bad-text">changes</span>
                  </li>
                ))}
                {pull.approvals.pending.map((name) => (
                  <li key={`p:${name}`}>
                    <Avatar name={name} state="pending" />
                    {name}
                    <span className="muted">asked</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
          {pull.changedFiles !== undefined && (
            <section>
              <h4>
                Changes
                <span className="signal quiet">
                  <span className="ins-text">+{fmt(pull.additions ?? 0)}</span> <span className="del-text">−{fmt(pull.deletions ?? 0)}</span>
                  <DiffStat additions={pull.additions} deletions={pull.deletions} />
                </span>
              </h4>
              <p className="rail-note">
                {plural(pull.changedFiles, "file")} at <code>{pull.headSha.slice(0, 7)}</code>
              </p>
            </section>
          )}
          {pull.labels.length > 0 && (
            <section>
              <h4>Labels</h4>
              <div className="rail-tags">
                {pull.labels.map((label) => (
                  <span key={label} className="tag label">
                    {label}
                  </span>
                ))}
              </div>
            </section>
          )}
        </aside>
      </div>
    </section>
  )
}

/** How often an opened pull asks whether a review running on the server has landed. */
const REVIEW_POLL_MS = 3000

interface OpenedPullProps {
  /** The pull's route on the plugin: `<base>/repos/<id>/pulls/<n>`. */
  path: string
  apiKey: string
  words: HostWords
  host: PullsHost
  review: ReviewSetup
  me?: string
  member: boolean
  onBack: () => void
  /** Something the listing shows moved: a review landed, was posted, the pull was approved. */
  onChanged: () => Promise<void>
}

/** Loads a description's images through the gateway: `repoPath` is the repository's API path, `number` the pull or issue. */
const useImages = (apiKey: string, repoPath: string | undefined, number: number | undefined): ImageLoader | undefined =>
  useMemo(
    () =>
      repoPath && number
        ? async (url: string) => {
            const image = await api<{ type: string; data: string }>(`${repoPath}/image?number=${number}&url=${encodeURIComponent(url)}`, apiKey)
            return `data:${image.type};base64,${image.data}`
          }
        : undefined,
    [apiKey, repoPath, number]
  )

/**
 * One opened pull: its page and everything done to it. The panel mounts
 * one per pull (keyed by repository and number), so an answer that comes
 * back after the reader moved on (a review takes minutes) lands in a
 * component that is gone and never on the pull opened since.
 */
const OpenedPull = ({ path, apiKey, words, host, review, me, member, onBack, onChanged }: OpenedPullProps) => {
  const images = useImages(apiKey, path.replace(/\/pulls\/[0-9]+$/, ""), Number(/[0-9]+$/.exec(path)?.[0]))
  const [detail, setDetail] = useState<PullPage | null>(null)
  const [error, setError] = useState<string | undefined>()
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const refresh = useCallback(async (): Promise<PullPage> => {
    const answer = await api<PullPage>(path, apiKey)
    if (alive.current) {
      setDetail(answer)
      setError(undefined)
    }
    return answer
  }, [path, apiKey])

  useEffect(() => {
    refresh().catch((e: unknown) => {
      if (alive.current) setError(messageOf(e))
    })
  }, [refresh])

  // A review this page is not waiting on (started before a reload, from
  // another tab, by the idle loop, or left behind when the reader went back
  // to the list): ask until it lands.
  const reviewing = detail?.reviewing ?? false
  useEffect(() => {
    if (!reviewing) return
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return
      api<Pick<PullPage, "review" | "reviewing" | "reviewingSince">>(`${path}/review`, apiKey)
        .then((answer) => {
          // Replaced whole, so a `reviewingSince` that is gone does not linger.
          if (alive.current)
            setDetail((current) =>
              current
                ? {
                    ...current,
                    review: answer.review,
                    reviewing: answer.reviewing,
                    reviewingSince: answer.reviewingSince
                  }
                : current
            )
          if (!answer.reviewing) void onChanged()
        })
        .catch(() => undefined)
    }, REVIEW_POLL_MS)
    return () => clearInterval(timer)
  }, [reviewing, path, apiKey, onChanged])

  /** Applies an answer to this pull's page, unless the page is gone. */
  const patch = (change: Partial<PullPage>) => {
    if (alive.current) setDetail((current) => (current ? { ...current, ...change } : current))
  }

  if (!detail)
    return (
      <section className="panel record">
        <div className="record-bar">
          <button type="button" className="ghost mini back" onClick={onBack}>
            ← {words.nouns}
          </button>
        </div>
        {error ? (
          <div className="error">{error}</div>
        ) : (
          <div className="skeleton-rows" aria-busy="true" aria-label={`Loading the ${words.noun}`}>
            <span className="skeleton" style={{ width: "50%", height: 22, marginTop: 10 }} />
            <span className="skeleton" style={{ width: "70%", height: 12 }} />
            <span className="skeleton" style={{ width: "100%", height: 120, marginTop: 8 }} />
            <span className="skeleton" style={{ width: "100%", height: 180 }} />
          </div>
        )}
      </section>
    )

  return (
    <PullView
      detail={detail}
      images={images}
      words={words}
      host={host}
      member={member}
      review={review}
      me={me}
      onBack={onBack}
      onReview={async () => {
        try {
          const answer = await api<{ review: ReviewRecord }>(`${path}/review`, apiKey, { method: "POST" })
          // A failed run does not replace a finished review of the same commit: say why, keep what is there.
          const kept = detail.review
          if (answer.review.status === "failed" && kept?.status === "done" && kept.headSha === answer.review.headSha) {
            patch({ reviewing: false })
            throw new Error(answer.review.error || "The review failed.")
          }
          patch({ review: answer.review, reviewing: false })
        } catch (e) {
          // The request can be lost (a proxy's timeout, a sleeping laptop)
          // while the server reviews on: then the page waits for it instead.
          const now = await refresh().catch(() => undefined)
          if (!now?.reviewing) throw e
          return
        }
        void onChanged()
      }}
      onApprove={async () => {
        const answer = await api<{ pull: PullSummary }>(`${path}/approve`, apiKey, { method: "POST" })
        patch({ pull: answer.pull })
        void onChanged()
      }}
      onAsk={async (question, quote) => {
        const answer = await api<{ review: ReviewRecord }>(`${path}/review/ask`, apiKey, { method: "POST", body: { question, ...(quote ? { selection: quote } : {}) } })
        patch({ review: answer.review })
        return answer.review
      }}
    />
  )
}

/* -------------------------------------------------------------------------- */
/*  Reviews: which model, and whether it can run                              */
/* -------------------------------------------------------------------------- */

const ReviewsPanel = ({ words, overview, base, apiKey, onChanged }: { words: HostWords; overview: Overview; base: string; apiKey: string; onChanged: () => Promise<void> }) => {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>()
  const { review } = overview
  const auto = overview.repos.filter((repo) => repo.autoReview).length
  const choose = async (alias: string) => {
    setBusy(true)
    setError(undefined)
    try {
      await api(`${base}/settings`, apiKey, {
        method: "PUT",
        body: { reviewAlias: alias }
      })
      await onChanged()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="panel">
      <div className="section-heading">
        <h2>Reviews</h2>
        <span className={`pill-s ${!review.available || !review.alias ? "bad" : review.busy ? "warn" : "ok"}`}>
          {!review.available ? "unavailable" : !review.alias ? "no chat model" : review.busy ? "reviewing" : "ready"}
        </span>
      </div>
      {error && <div className="error">{error}</div>}
      <div className="newkey">
        <label>
          <span className="muted">review model</span>
          <select value={review.alias ?? ""} onChange={(e) => void choose(e.target.value)} disabled={busy || review.aliases.length === 0} aria-label="Review model">
            {review.aliases.length === 0 && <option value="">no chat alias is served</option>}
            {review.aliases.map((alias) => (
              <option key={alias} value={alias}>
                {alias}
              </option>
            ))}
          </select>
        </label>
        <span className="muted">
          {auto === 0 ? `No ${words.repoNoun} auto-reviews.` : `${fmt(auto)} ${auto === 1 ? words.repoNoun : `${words.repoNoun}s`} auto-review: one ${words.noun} at a time, only while no developer request is running.`} Reviews stay on this server.
        </span>
      </div>
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/*  Issues and triage                                                         */
/* -------------------------------------------------------------------------- */

const PRIORITY_TONE: Record<string, string> = {
  high: "bad",
  medium: "warn",
  low: ""
}
const PRIORITY_RANK: Record<TriagePriority, number> = {
  high: 0,
  medium: 1,
  low: 2
}

type IssueView = "all" | "untriaged" | "high" | "duplicates" | "unanswered" | "failed"

const ISSUE_VIEW_LABEL: Record<IssueView, string> = {
  all: "all",
  untriaged: "not triaged",
  high: "high priority",
  duplicates: "duplicates",
  unanswered: "reply pending",
  failed: "triage failed"
}
const ISSUE_VIEW_TITLE: Partial<Record<IssueView, string>> = {
  unanswered: "Triaged with a suggested reply that nobody has posted yet"
}
const ISSUE_VIEWS = Object.keys(ISSUE_VIEW_LABEL) as IssueView[]

const issueMatches = (brief: TriageBrief | undefined, view: IssueView): boolean => {
  switch (view) {
    case "all":
      return true
    case "untriaged":
      return !brief
    case "high":
      return brief?.priority === "high"
    case "duplicates":
      return brief?.duplicateOf !== undefined
    case "unanswered":
      return brief?.status === "done" && !brief.replied
    case "failed":
      return brief?.status === "failed"
  }
}

type IssueSortKey = "updated" | "created" | "number" | "title" | "author" | "comments" | "priority"

const ISSUE_SORTS: Array<{
  key: IssueSortKey
  label: string
  natural: "asc" | "desc"
}> = [
  { key: "updated", label: "last updated", natural: "desc" },
  { key: "created", label: "opened", natural: "desc" },
  { key: "number", label: "number", natural: "desc" },
  { key: "title", label: "title", natural: "asc" },
  { key: "author", label: "author", natural: "asc" },
  { key: "comments", label: "comments", natural: "desc" },
  { key: "priority", label: "priority", natural: "asc" }
]

interface IssueFilters {
  view: IssueView
  repo: string
  author: string
  label: string
  age: Age
  sort: Sort<IssueSortKey>
}

const DEFAULT_ISSUE_FILTERS: IssueFilters = {
  view: "all",
  repo: "",
  author: "",
  label: "",
  age: "",
  sort: { key: "updated", dir: "desc" }
}

const isIssueFilters = (value: unknown): value is IssueFilters => {
  if (typeof value !== "object" || value === null) return false
  const v = value as Record<string, unknown>
  const sort = v.sort as Record<string, unknown> | undefined
  return (
    ISSUE_VIEWS.includes(v.view as IssueView) &&
    ["repo", "author", "label", "age"].every((field) => typeof v[field] === "string") &&
    sort !== undefined &&
    ISSUE_SORTS.some((entry) => entry.key === sort.key) &&
    (sort.dir === "asc" || sort.dir === "desc")
  )
}

const IssuesPanel = ({ host, overview, base, apiKey, review, onChanged }: { host: PullsHost; overview: Overview; base: string; apiKey: string; review: ReviewSetup; onChanged: () => Promise<void> }) => {
  // The expanded issue is in the address too: Back folds it away.
  const home = `plugin:${host}`
  const place = placeIn(useRoute(), home)
  const openRepo = place.issue?.repoId
  const openNumber = place.issue?.number
  const open = useMemo(() => (openRepo && openNumber ? { repoId: openRepo, number: openNumber } : null), [openRepo, openNumber])
  const setOpen = (next: { repoId: string; number: number } | null) => (next ? navigate(`${home}/issue/${next.repoId}/${next.number}`) : backTo(`${home}/issues`))
  const images = useImages(apiKey, open ? `${base}/repos/${open.repoId}` : undefined, open?.number)
  // The issue expanded now, for answers that come back after the reader opened another one.
  const openNow = useRef(open)
  openNow.current = open
  const isOpen = (repoId: string, number: number) => openNow.current?.repoId === repoId && openNow.current.number === number
  const [detail, setDetail] = useState<{
    body: string
    triage: TriageRecord | null
  } | null>(null)
  const [reply, setReply] = useState("")
  const [busy, setBusy] = useState<string | null>(null)
  const [error, setError] = useState<string | undefined>()
  const [filters, setFilters] = useStoredState<IssueFilters>(`twinny-server.issues.${host}`, DEFAULT_ISSUE_FILTERS, isIssueFilters)
  const [search, setSearch] = useState("")
  const repos = overview.repos.filter((repo) => repo.issuesSupported)
  const all = useMemo(
    () =>
      repos.flatMap((repo) =>
        repo.issues.map((issue) => ({
          repo,
          issue,
          triage: repo.triage[issue.number] as TriageBrief | undefined
        }))
      ),
    [repos]
  )
  const narrowed = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return all
      .filter(({ repo }) => !filters.repo || repo.id === filters.repo)
      .filter(({ issue }) => !filters.author || issue.author === filters.author)
      .filter(({ issue }) => !filters.label || issue.labels.includes(filters.label))
      .filter(({ issue }) => withinAge(issue.updatedAt, filters.age))
      .filter(({ issue }) => !needle || issue.title.toLowerCase().includes(needle) || issue.author.toLowerCase().includes(needle) || String(issue.number) === needle || issue.labels.some((label) => label.toLowerCase().includes(needle)))
  }, [all, filters.repo, filters.author, filters.label, filters.age, search])
  const rows = useMemo(
    () =>
      sortRows(
        narrowed.filter(({ triage }) => issueMatches(triage, filters.view)),
        filters.sort.dir,
        ({ issue, triage }) => {
          switch (filters.sort.key) {
            case "updated":
              return Date.parse(issue.updatedAt)
            case "created":
              return Date.parse(issue.createdAt)
            case "number":
              return issue.number
            case "title":
              return issue.title
            case "author":
              return issue.author
            case "comments":
              return issue.comments
            case "priority":
              return triage?.priority ? PRIORITY_RANK[triage.priority] : undefined
          }
        }
      ),
    [narrowed, filters.view, filters.sort]
  )
  const counts = useMemo(() => Object.fromEntries(ISSUE_VIEWS.map((view) => [view, narrowed.filter(({ triage }) => issueMatches(triage, view)).length])) as Record<IssueView, number>, [narrowed])
  const authors = useMemo(() => distinct(all.map(({ issue }) => issue.author)), [all])
  const labels = useMemo(() => distinct(all.flatMap(({ issue }) => issue.labels)), [all])
  const filtering = filters.view !== "all" || Boolean(filters.repo || filters.author || filters.label || filters.age || search.trim())
  const set = <K extends keyof IssueFilters>(key: K, value: IssueFilters[K]) => setFilters((current) => ({ ...current, [key]: value }))
  const sortBy = (key: IssueSortKey) =>
    setFilters((current) => ({
      ...current,
      sort: toggleSort(current.sort, key, naturalOf(ISSUE_SORTS, key))
    }))

  useEffect(() => {
    if (!open) {
      setDetail(null)
      return
    }
    let cancelled = false
    setDetail(null)
    api<{ body: string; triage: TriageRecord | null }>(`${base}/repos/${open.repoId}/issues/${open.number}`, apiKey)
      .then((answer) => {
        if (cancelled) return
        setDetail(answer)
        setReply(answer.triage?.reply ?? "")
      })
      .catch((e: unknown) => !cancelled && setError(messageOf(e)))
    return () => {
      cancelled = true
    }
  }, [open, base, apiKey])

  const run = async (what: string, action: () => Promise<unknown>) => {
    setBusy(what)
    setError(undefined)
    try {
      await action()
      await onChanged()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setBusy(null)
    }
  }
  const triage = (repoId: string, number: number) =>
    run(`triage:${repoId}:${number}`, async () => {
      const answer = await api<{ triage: TriageRecord }>(`${base}/repos/${repoId}/issues/${number}/triage`, apiKey, { method: "POST" })
      if (isOpen(repoId, number)) {
        setDetail((current) => (current ? { ...current, triage: answer.triage } : current))
        setReply(answer.triage.reply)
      }
    })
  const post = (repoId: string, number: number, what: "reply" | "labels") =>
    run(`post:${what}`, async () => {
      const answer = await api<{ triage: TriageRecord }>(`${base}/repos/${repoId}/issues/${number}/triage/post`, apiKey, {
        method: "POST",
        body: what === "reply" ? { labels: false, replyText: reply } : { reply: false }
      })
      if (isOpen(repoId, number)) setDetail((current) => (current ? { ...current, triage: answer.triage } : current))
    })

  if (repos.length === 0) return null
  const untriaged = all.filter((row) => !row.triage).length
  const high = all.filter((row) => row.triage?.priority === "high").length
  return (
    <section className="panel">
      <div className="section-heading">
        <h2>
          Open issues
          <span className="count">{fmt(rows.length)}</span>
        </h2>
        <span className="links">
          {high > 0 && <span className="pill-s bad">{fmt(high)} high priority</span>}
          <span className="muted">{untriaged ? `${fmt(untriaged)} not triaged` : "all triaged"}</span>
        </span>
      </div>
      {error && <div className="error">{error}</div>}
      {all.length > 0 && (
        <>
          <div className="views" role="group" aria-label="View">
            {ISSUE_VIEWS.map((entry) => (
              <button key={entry} type="button" className={filters.view === entry ? "on" : ""} aria-pressed={filters.view === entry} onClick={() => set("view", entry)} title={ISSUE_VIEW_TITLE[entry]}>
                {cap(ISSUE_VIEW_LABEL[entry])}
                <span className="chip-count">{fmt(counts[entry])}</span>
              </button>
            ))}
          </div>
          <div className="toolbar filters">
            <label className="search-box">
              <Icon name="search" />
              <input type="search" placeholder="Search issues…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search issues by title, author, label or number" />
            </label>
            <div className="filter-group">
              {repos.length > 1 && (
                <FilterSelect
                  label="repository"
                  value={filters.repo}
                  onChange={(value) => set("repo", value)}
                  any="every repository"
                  options={repos.map((repo) => ({
                    value: repo.id,
                    label: repo.fullName
                  }))}
                />
              )}
              <FilterSelect
                label="author"
                value={filters.author}
                onChange={(value) => set("author", value)}
                any="anyone"
                options={authors.map((author) => ({
                  value: author,
                  label: author
                }))}
              />
              {labels.length > 0 && <FilterSelect label="label" value={filters.label} onChange={(value) => set("label", value)} any="any label" options={labels.map((label) => ({ value: label, label }))} />}
              <FilterSelect label="activity" value={filters.age} onChange={(value) => set("age", value as Age)} options={AGE_OPTIONS} />
            </div>
            <span className="spacer" />
            {filtering && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  setFilters((current) => ({
                    ...DEFAULT_ISSUE_FILTERS,
                    sort: current.sort
                  }))
                  setSearch("")
                }}
              >
                Clear
              </button>
            )}
            <SortPicker
              sorts={ISSUE_SORTS}
              sort={filters.sort}
              onKey={(key) => set("sort", { key, dir: naturalOf(ISSUE_SORTS, key) })}
              onFlip={() =>
                set("sort", {
                  ...filters.sort,
                  dir: filters.sort.dir === "asc" ? "desc" : "asc"
                })
              }
              label="Order issues by"
            />
          </div>
        </>
      )}
      {rows.length === 0 ? (
        <div className="empty">{all.length === 0 ? "No open issues." : "Nothing matches these filters."}</div>
      ) : (
        <div className="scroll">
          <table className="pulls">
            <thead>
              <tr>
                <SortHeader column="title" sort={filters.sort} onSort={sortBy}>
                  issue
                </SortHeader>
                <SortHeader column="author" sort={filters.sort} onSort={sortBy}>
                  author
                </SortHeader>
                <SortHeader column="priority" sort={filters.sort} onSort={sortBy}>
                  triage
                </SortHeader>
                <SortHeader column="comments" sort={filters.sort} onSort={sortBy} className="num">
                  comments
                </SortHeader>
                <SortHeader column="updated" sort={filters.sort} onSort={sortBy}>
                  updated
                </SortHeader>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map(({ repo, issue, triage: brief }) => {
                const isOpen = open?.repoId === repo.id && open.number === issue.number
                const key = `${repo.id}:${issue.number}`
                return (
                  <React.Fragment key={key}>
                    <tr className="pull-row" onClick={() => setOpen(isOpen ? null : { repoId: repo.id, number: issue.number })}>
                      <td>
                        <div className="entity-name">{issue.title}</div>
                        <div className="key-id muted">
                          {repos.length > 1 ? `${repo.fullName} ` : ""}#{issue.number}
                          {issue.labels.map((label) => (
                            <span key={label} className="tag">
                              {label}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td>
                        <span className="person">
                          <Avatar name={issue.author} />
                          {issue.author}
                        </span>
                      </td>
                      <td>
                        {!brief ? (
                          <span className="muted">–</span>
                        ) : brief.status === "failed" ? (
                          <span className="pill-s bad">failed</span>
                        ) : (
                          <>
                            {brief.priority && <span className={`pill-s ${PRIORITY_TONE[brief.priority]}`}>{brief.priority}</span>}{" "}
                            {brief.duplicateOf !== undefined && <span className="tag stale">dup of #{brief.duplicateOf}</span>}
                            {brief.labels.map((label) => (
                              <span key={label} className={`tag ${brief.labeled ? "reviewed" : ""}`}>
                                {label}
                              </span>
                            ))}
                            {brief.replied && <span className="tag reviewed">replied</span>}
                          </>
                        )}
                      </td>
                      <td className={`num ${issue.comments ? "" : "muted"}`}>{fmt(issue.comments)}</td>
                      <td className="muted" title={`updated ${issue.updatedAt}\nopened ${issue.createdAt}`}>
                        {timeAgo(issue.updatedAt)}
                      </td>
                      <td className="actions" onClick={(e) => e.stopPropagation()}>
                        <button type="button" className="ghost mini" disabled={busy !== null || !review.alias} onClick={() => void triage(repo.id, issue.number)}>
                          {busy === `triage:${repo.id}:${issue.number}` ? "…" : brief ? "triage again" : "triage"}
                        </button>
                      </td>
                    </tr>
                    {isOpen && (
                      <tr className="issue-detail">
                        <td colSpan={6}>
                          {!detail ? (
                            <div className="skeleton-rows">
                              <span className="skeleton" style={{ width: "60%", height: 12 }} />
                              <span className="skeleton" style={{ width: "100%", height: 60 }} />
                            </div>
                          ) : (
                            <div className="issue-open">
                              <ExternalLink href={issue.url}>open #{issue.number} on the host</ExternalLink>
                              {detail.body.trim() ? <MarkdownView text={detail.body} className="pull-body" images={images} /> : <div className="empty">No description.</div>}
                              {detail.triage?.status === "done" && (
                                <div className="triage-box">
                                  <div className="review-meta">
                                    <span>
                                      <span className="meta-k">triaged by</span>
                                      {detail.triage.alias} {timeAgo(detail.triage.createdAt)}
                                    </span>
                                    {detail.triage.priority && (
                                      <span>
                                        <span className="meta-k">priority</span>
                                        <span className={`pill-s ${PRIORITY_TONE[detail.triage.priority]}`}>{detail.triage.priority}</span>
                                      </span>
                                    )}
                                    {detail.triage.duplicateOf !== undefined && (
                                      <span>
                                        <span className="meta-k">duplicate of</span>#{detail.triage.duplicateOf}
                                      </span>
                                    )}
                                    {detail.triage.labels.length > 0 && (
                                      <span>
                                        <span className="meta-k">labels</span>
                                        {detail.triage.labels.map((label) => (
                                          <span key={label} className="tag">
                                            {label}
                                          </span>
                                        ))}
                                        {detail.triage.labeledAt ? (
                                          <span className="tag reviewed">applied</span>
                                        ) : (
                                          <button type="button" className="ghost mini" disabled={busy !== null} onClick={() => void post(repo.id, issue.number, "labels")}>
                                            {busy === "post:labels" ? "…" : "apply labels"}
                                          </button>
                                        )}
                                      </span>
                                    )}
                                  </div>
                                  <label className="config-field">
                                    <span>reply to the reporter {detail.triage.repliedAt && <em className="muted">(posted {timeAgo(detail.triage.repliedAt)})</em>}</span>
                                    <textarea rows={4} value={reply} onChange={(e) => setReply(e.target.value)} disabled={busy !== null} />
                                  </label>
                                  <div className="row-actions">
                                    <button type="button" className={detail.triage.repliedAt ? "ghost" : "primary"} disabled={busy !== null || !reply.trim()} onClick={() => void post(repo.id, issue.number, "reply")}>
                                      {busy === "post:reply" ? "posting…" : detail.triage.repliedAt ? "post again" : "post reply"}
                                    </button>
                                  </div>
                                </div>
                              )}
                              {detail.triage?.status === "failed" && <div className="error">{detail.triage.error}</div>}
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  )
}

/* -------------------------------------------------------------------------- */
/*  The page                                                                  */
/* -------------------------------------------------------------------------- */

/** The last overview each host's page showed, by its API and the key that read it; gone with the tab. */
const SEEN = new Map<string, Overview>()

/**
 * A pull-request plugin's page. `member` is a developer the plugin is
 * shared with: the same pulls, reviews and issues, without the panels that
 * set up repositories, the host or the review model.
 */
export const PullsPanel = ({ host, apiKey, member = false }: { host: PullsHost; apiKey: string; member?: boolean }) => {
  const words = WORDS[host]
  const base = `/twinny/v1/admin/plugins/${host}/api`
  // Coming back to a host shows what it showed last straight away; the fresh list replaces it when it arrives.
  const [overview, setOverview] = useState<Overview | null>(() => SEEN.get(`${base}\n${apiKey}`) ?? null)
  const [error, setError] = useState<string | undefined>()
  const [filters, setFilters] = useStoredState<PullFilters>(`twinny-server.pulls.${host}`, DEFAULT_PULL_FILTERS, isPullFilters)
  const [search, setSearch] = useState("")
  // Pulls this browser has set aside ("<repo id>:<number>"): out of the list and every count until shown again.
  const [ignored, setIgnored] = useStoredState<string[]>(`twinny-server.pulls.${host}.ignored`, [], isStrings)
  const [showIgnored, setShowIgnored] = useState(false)
  // The section and the opened pull live in the address, so Back leaves a pull for the list and a link can point at one.
  const home = `plugin:${host}`
  const place = placeIn(useRoute(), home)
  const openedRepo = place.pull?.repoId
  const openedNumber = place.pull?.number
  const opened = useMemo(() => (openedRepo && openedNumber ? { repoId: openedRepo, number: openedNumber } : null), [openedRepo, openedNumber])
  const setOpened = (next: { repoId: string; number: number } | null) => (next ? navigate(`${home}/pull/${next.repoId}/${next.number}`) : backTo(home))
  const tab = place.tab
  const setTab = (next: PageTab) => navigate(next === "pulls" ? home : `${home}/${next}`)
  const [syncing, setSyncing] = useState(false)

  const load = useCallback(async () => {
    try {
      const fresh = await api<Overview>(`${base}/`, apiKey)
      SEEN.set(`${base}\n${apiKey}`, fresh)
      setOverview(fresh)
      setError(undefined)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setError(e.message)
      else setError(messageOf(e))
    }
  }, [base, apiKey])

  // A review in flight changes the list within seconds; otherwise a minute is often enough.
  const reviewingNow = overview?.repos.some((repo) => repo.reviewing.length > 0) ?? false
  useEffect(() => {
    const timer = setInterval(
      () => {
        if (document.visibilityState === "visible") void load()
      },
      reviewingNow ? 5_000 : 60_000
    )
    return () => clearInterval(timer)
  }, [load, reviewingNow])
  useEffect(() => void load(), [load])

  const syncAll = async () => {
    setSyncing(true)
    try {
      await api(`${base}/sync`, apiKey, { method: "POST" })
      await load()
    } catch (e) {
      setError(messageOf(e))
    } finally {
      setSyncing(false)
    }
  }

  const everything = useMemo(
    () =>
      overview?.repos.flatMap((repo) =>
        repo.pulls.map((pull) => ({
          repo,
          pull,
          brief: repo.reviews[pull.number] as ReviewBrief | undefined,
          key: `${repo.id}:${pull.number}`
        }))
      ) ?? [],
    [overview]
  )
  const ignoredKeys = useMemo(() => new Set(ignored), [ignored])
  const all = useMemo(() => everything.filter(({ key }) => !ignoredKeys.has(key)), [everything, ignoredKeys])
  const ignoredCount = everything.length - all.length
  const withIgnored = showIgnored && ignoredCount > 0
  // The switch goes when the last ignored pull is taken back; so does what it was set to.
  useEffect(() => {
    if (ignoredCount === 0) setShowIgnored(false)
  }, [ignoredCount])
  const ignore = (key: string, on: boolean) => setIgnored((current) => (on ? [...current.filter((entry) => entry !== key), key] : current.filter((entry) => entry !== key)))

  // Reviews started from the list: the request stays open until the model is done, so the row
  // shows "model reviewing" from the server's list and the answer is read on the pull's page.
  const [starting, setStarting] = useState<Set<string>>(() => new Set())
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const startReview = (repoId: string, number: number, key: string) => {
    setStarting((current) => new Set(current).add(key))
    setRowErrors((current) => Object.fromEntries(Object.entries(current).filter(([row]) => row !== key)))
    const request = api<{ review: ReviewRecord }>(`${base}/repos/${repoId}/pulls/${number}/review`, apiKey, { method: "POST" })
    // Long enough for the server to list the pull as reviewing.
    const listed = setTimeout(() => void load(), 600)
    request
      .then((answer) => {
        if (answer.review.status === "failed") setRowErrors((current) => ({ ...current, [key]: answer.review.error || "The review failed." }))
      })
      .catch(async (e: unknown) => {
        // A lost request (a proxy's timeout, a sleeping laptop) while the server reviews on is not a failure.
        const now = await api<Overview>(`${base}/`, apiKey).catch(() => undefined)
        if (!now?.repos.some((repo) => repo.id === repoId && repo.reviewing.includes(number))) setRowErrors((current) => ({ ...current, [key]: messageOf(e) }))
      })
      .finally(() => {
        clearTimeout(listed)
        setStarting((current) => {
          const next = new Set(current)
          next.delete(key)
          return next
        })
        void load()
      })
  }

  /** Everything but the quick view and the drafts switch, so the chip counts say what each view would show. */
  const narrowedWithDrafts = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (withIgnored ? everything : all)
      .filter(({ repo }) => !filters.repo || repo.id === filters.repo)
      .filter(({ pull }) => !filters.author || pull.author === filters.author)
      .filter(({ pull }) => !filters.label || pull.labels.includes(filters.label))
      .filter(({ pull }) => !filters.base || pull.baseRef === filters.base)
      .filter(({ pull }) => withinAge(pull.updatedAt, filters.age))
      .filter(({ pull }) => !needle || pull.title.toLowerCase().includes(needle) || pull.author.toLowerCase().includes(needle) || String(pull.number) === needle || pull.headRef.toLowerCase().includes(needle) || pull.labels.some((label) => label.toLowerCase().includes(needle)))
  }, [all, everything, withIgnored, filters.repo, filters.author, filters.label, filters.base, filters.age, search])
  const narrowed = useMemo(() => (filters.drafts ? narrowedWithDrafts : narrowedWithDrafts.filter(({ pull }) => !pull.draft)), [narrowedWithDrafts, filters.drafts])

  const me = overview?.me.name
  const [meNotice, setMeNotice] = useState<string | undefined>()
  // The "drafts" view ignores the switch; every other view honours it.
  const pulls = useMemo(
    () =>
      sortRows(
        (filters.quick === "drafts" ? narrowedWithDrafts : narrowed).filter(({ pull, brief }) => matches(pull, filters.quick, brief, me)),
        filters.sort.dir,
        ({ pull }) => pullSortValue(pull, filters.sort.key)
      ),
    [narrowed, narrowedWithDrafts, filters.quick, filters.sort, me]
  )

  const counts = useMemo(
    () => Object.fromEntries(QUICKS.map((quick) => [quick, (quick === "drafts" ? narrowedWithDrafts : narrowed).filter(({ pull, brief }) => matches(pull, quick, brief, me)).length])) as Record<Quick, number>,
    [narrowed, narrowedWithDrafts, me]
  )
  const totals = useMemo(() => Object.fromEntries(QUICKS.map((quick) => [quick, all.filter(({ pull, brief }) => matches(pull, quick, brief, me)).length])) as Record<Quick, number>, [all, me])
  const authors = useMemo(() => distinct(all.map(({ pull }) => pull.author)), [all])
  const labels = useMemo(() => distinct(all.flatMap(({ pull }) => pull.labels)), [all])
  const bases = useMemo(() => distinct(all.map(({ pull }) => pull.baseRef)), [all])
  const filtering = filters.quick !== "all" || filters.drafts || withIgnored || Boolean(filters.repo || filters.author || filters.label || filters.base || filters.age || search.trim())
  const hiddenDrafts = filters.drafts || filters.quick === "drafts" ? 0 : narrowedWithDrafts.filter(({ pull }) => pull.draft).length
  const set = <K extends keyof PullFilters>(key: K, value: PullFilters[K]) => setFilters((current) => ({ ...current, [key]: value }))
  const sortBy = (key: PullSortKey) =>
    setFilters((current) => ({
      ...current,
      sort: toggleSort(current.sort, key, naturalOf(PULL_SORTS, key))
    }))

  if (!overview)
    return error ? (
      <div className="error-bar">{error}</div>
    ) : (
      <PageSkeleton
        tiles={5}
        title={
          <h2 className="plugin-name">
            <PluginIcon id={host} size={22} />
            {HOST_NAMES[host]}
          </h2>
        }
      />
    )

  const title = (
    <div className="page-title">
      <h2 className="plugin-name">
        <PluginIcon id={host} size={22} />
        {HOST_NAMES[host]}
      </h2>
      <p>
        Open {words.nouns} on the {words.repoNoun === "project" ? "projects" : "repositories"} this gateway watches, synced every five minutes.{" "}
        <button type="button" className="link" onClick={() => void syncAll()} disabled={syncing}>
          {syncing ? "syncing…" : "sync now"}
        </button>
      </p>
    </div>
  )

  // An opened pull is the page: nothing above or below competes with it.
  if (opened)
    return (
      <>
        {title}
        {error && <div className="error-bar">{error}</div>}
        <OpenedPull
          key={`${opened.repoId}:${opened.number}`}
          path={`${base}/repos/${opened.repoId}/pulls/${opened.number}`}
          apiKey={apiKey}
          words={words}
          host={host}
          member={member}
          review={overview.review}
          me={me}
          onBack={() => {
            setOpened(null)
            void load()
          }}
          onChanged={load}
        />
      </>
    )

  const issueCount = overview.repos.reduce((sum, repo) => sum + (repo.issuesSupported ? repo.issues.length : 0), 0)
  const hasIssues = overview.repos.some((repo) => repo.issuesSupported)
  const troubled = overview.repos.filter((repo) => repo.error || repo.tokenRefused).length
  // Nothing watched yet: the only useful place is where a repository is added.
  const shown: PageTab = !member && overview.repos.length === 0 ? "setup" : (tab === "issues" && !hasIssues) || (tab === "setup" && member) ? "pulls" : tab
  const show = (quick: Quick) => {
    setTab("pulls")
    set("quick", quick)
  }
  // Every open pull in exactly one bucket, so the bar adds up to all of them.
  const buckets = HEALTH_ORDER.map((health) => ({
    health,
    count: all.filter(({ pull }) => healthOf(pull) === health).length
  })).filter((bucket) => bucket.count > 0)
  const stat = (label: string, value: number, quick: Quick, tone = "") => (
    <button type="button" className={`stat ${value ? tone : ""} ${shown === "pulls" && filters.quick === quick ? "on" : ""}`} onClick={() => show(quick)} title={`Show ${quick === "all" ? `every open ${words.noun}` : QUICK_LABEL[quick]}`}>
      <span className="value">{fmt(value)}</span>
      <span className="label">{label}</span>
    </button>
  )

  return (
    <>
      {title}
      {error && <div className="error-bar">{error}</div>}
      {meNotice && (
        <div className="success-bar with-close">
          <span>{meNotice}</span>
          <button type="button" className="link" onClick={() => setMeNotice(undefined)} aria-label="Dismiss">
            ok
          </button>
        </div>
      )}
      {member && !overview.me.name && <MePanel host={host} words={words} overview={overview} base={base} apiKey={apiKey} onChanged={load} asking onSaved={setMeNotice} />}

      <section className="pipeline" aria-label={`Open ${words.nouns} at a glance`}>
        <div className="stats">
          {stat(`open ${words.nouns}`, totals.all, "all")}
          {stat("ready to merge", totals.ready, "ready", "ok")}
          {stat("awaiting review", totals.review, "review", "warn")}
          {stat("failing checks", totals.failing, "failing", "bad")}
          {stat("conflicts", totals.conflicts, "conflicts", "bad")}
        </div>
        {buckets.length > 0 && (
          <div className="pipeline-bar" role="group" aria-label="Share of each state">
            {buckets.map(({ health, count }) => (
              <button key={health} type="button" className={health} style={{ flexGrow: count }} onClick={() => show(HEALTH_QUICK[health])} title={`${fmt(count)} ${HEALTH_LABEL[health]}`} aria-label={`${fmt(count)} ${HEALTH_LABEL[health]}`} />
            ))}
          </div>
        )}
      </section>

      <div className="tabs" role="tablist" aria-label={`${HOST_NAMES[host]} sections`}>
        <button type="button" role="tab" aria-selected={shown === "pulls"} className={shown === "pulls" ? "on" : ""} onClick={() => setTab("pulls")}>
          {shown === "pulls" && <i className="mark" aria-hidden="true" />}
          {words.nouns[0].toUpperCase() + words.nouns.slice(1)}
          <span className="tab-count">{fmt(totals.all)}</span>
        </button>
        {hasIssues && (
          <button type="button" role="tab" aria-selected={shown === "issues"} className={shown === "issues" ? "on" : ""} onClick={() => setTab("issues")}>
            {shown === "issues" && <i className="mark" aria-hidden="true" />}
            Issues
            <span className="tab-count">{fmt(issueCount)}</span>
          </button>
        )}
        {!member && (
          <button type="button" role="tab" aria-selected={shown === "setup"} className={shown === "setup" ? "on" : ""} onClick={() => setTab("setup")} title={troubled ? `${countOf(troubled, words)} cannot sync` : undefined}>
          {shown === "setup" && <i className="mark" aria-hidden="true" />}
            Setup
            {troubled > 0 ? <span className="tab-count bad">{fmt(troubled)}</span> : <span className="tab-count">{fmt(overview.repos.length)}</span>}
          </button>
        )}
        {overview.review.busy && (
          <span className="tabs-status" role="status">
            <i className="pulse" />
            {overview.review.alias ?? "a model"} is reviewing
          </span>
        )}
      </div>

      {shown === "pulls" && (
        <section className="panel">
          <div className="views" role="group" aria-label="View">
            {QUICKS.filter((entry) => entry !== "mine" || me !== undefined).map((entry) => (
              <button key={entry} type="button" className={filters.quick === entry ? "on" : ""} aria-pressed={filters.quick === entry} onClick={() => set("quick", entry)} title={entry === "mine" ? `${QUICK_TITLE.mine} (you are ${me})` : QUICK_TITLE[entry]}>
                {cap(QUICK_LABEL[entry])}
                <span className="chip-count">{fmt(counts[entry])}</span>
              </button>
            ))}
          </div>
          <div className="toolbar filters">
            <label className="search-box">
              <Icon name="search" />
              <input type="search" placeholder={`Search ${words.nouns}…`} value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search by title, author, branch, label or number" />
            </label>
            <div className="filter-group">
              {overview.repos.length > 1 && (
                <FilterSelect
                  label={words.repoNoun}
                  value={filters.repo}
                  onChange={(value) => set("repo", value)}
                  any={`every ${words.repoNoun}`}
                  options={overview.repos.map((repo) => ({
                    value: repo.id,
                    label: repo.fullName
                  }))}
                />
              )}
              <FilterSelect
                label="author"
                value={filters.author}
                onChange={(value) => set("author", value)}
                any="anyone"
                options={authors.map((author) => ({
                  value: author,
                  label: author
                }))}
              />
              {labels.length > 0 && <FilterSelect label="label" value={filters.label} onChange={(value) => set("label", value)} any="any label" options={labels.map((label) => ({ value: label, label }))} />}
              {bases.length > 1 && <FilterSelect label="into" value={filters.base} onChange={(value) => set("base", value)} any="any branch" options={bases.map((base) => ({ value: base, label: base }))} />}
              <FilterSelect label="activity" value={filters.age} onChange={(value) => set("age", value as Age)} options={AGE_OPTIONS} />
              <button type="button" role="switch" className="toggle" aria-checked={filters.drafts} onClick={() => set("drafts", !filters.drafts)} title={filters.drafts ? "Drafts are in the list; click to hide them" : "Drafts are hidden; click to show them"}>
                Drafts
                {hiddenDrafts > 0 && <span className="chip-count">{fmt(hiddenDrafts)}</span>}
              </button>
              {ignoredCount > 0 && (
                <button type="button" role="switch" className="toggle" aria-checked={withIgnored} onClick={() => setShowIgnored(!withIgnored)} title={withIgnored ? "Ignored ones are in the list, dimmed; click to hide them" : "Ignored in this browser; click to show them and take any back"}>
                  Ignored
                  <span className="chip-count">{fmt(ignoredCount)}</span>
                </button>
              )}
            </div>
            <span className="spacer" />
            {filtering && (
              <button
                type="button"
                className="link"
                onClick={() => {
                  setFilters((current) => ({
                    ...DEFAULT_PULL_FILTERS,
                    sort: current.sort
                  }))
                  setSearch("")
                  setShowIgnored(false)
                }}
              >
                Clear
              </button>
            )}
            <SortPicker
              sorts={PULL_SORTS}
              sort={filters.sort}
              onKey={(key) => set("sort", { key, dir: naturalOf(PULL_SORTS, key) })}
              onFlip={() =>
                set("sort", {
                  ...filters.sort,
                  dir: filters.sort.dir === "asc" ? "desc" : "asc"
                })
              }
              label="Order by"
            />
          </div>
          {pulls.length === 0 ? (
            <div className="empty">
              {everything.length === 0
                ? `No open ${words.nouns}.`
                : all.length === 0
                  ? `Every open ${words.noun} is ignored (${fmt(ignoredCount)}). Switch Ignored on to see them.`
                  : hiddenDrafts && narrowedWithDrafts.length === hiddenDrafts
                    ? `Only drafts (${fmt(hiddenDrafts)}), and drafts are hidden.`
                    : "Nothing matches these filters."}
            </div>
          ) : (
            <div className="scroll">
              <table className="pulls">
                <thead>
                  <tr>
                    <SortHeader column="title" sort={filters.sort} onSort={sortBy}>
                      {words.noun}
                    </SortHeader>
                    <SortHeader column="size" sort={filters.sort} onSort={sortBy} className="num" title="Lines added and removed">
                      size
                    </SortHeader>
                    <SortHeader column="checks" sort={filters.sort} onSort={sortBy}>
                      checks
                    </SortHeader>
                    <SortHeader column="merge" sort={filters.sort} onSort={sortBy}>
                      merge
                    </SortHeader>
                    <SortHeader column="review" sort={filters.sort} onSort={sortBy}>
                      review
                    </SortHeader>
                    <SortHeader column="updated" sort={filters.sort} onSort={sortBy}>
                      updated
                    </SortHeader>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {pulls.map(({ repo, pull, brief, key }) => {
                    const reviewingRow = starting.has(key) || repo.reviewing.includes(pull.number)
                    const reviewed = brief?.status === "done" && !brief.stale
                    const cannotReview = !overview.review.available ? "This gateway offers plugins no models" : !overview.review.alias ? "No chat model is served" : undefined
                    return (
                    <tr
                      key={key}
                      className={`pull-row ${waitingForMe(pull, me) ? "needs-me" : ""} ${ignoredKeys.has(key) ? "ignored" : ""}`}
                      onClick={() => setOpened({ repoId: repo.id, number: pull.number })}
                      tabIndex={0}
                      onKeyDown={(e) => e.key === "Enter" && setOpened({ repoId: repo.id, number: pull.number })}
                    >
                      <td>
                        <div className="pull-cell">
                          <span className={`health ${healthOf(pull)}`} title={HEALTH_LABEL[healthOf(pull)]}>
                            <Icon name={HEALTH_ICON[healthOf(pull)]} size={15} />
                          </span>
                          <div className="pull-main">
                            <div className="pull-name">
                              {pull.title}
                              {pull.draft && <span className="tag">draft</span>}
                              <MyReviewTag pull={pull} me={me} />
                              {pull.labels.map((label) => (
                                <span key={label} className="tag label">
                                  {label}
                                </span>
                              ))}
                            </div>
                            <div className="pull-sub">
                              <span className="pull-ref">
                                {overview.repos.length > 1 ? `${repo.fullName} ` : ""}
                                {words.hash}
                                {pull.number}
                              </span>
                              <span className="person">
                                <Avatar name={pull.author} size={16} />
                                {pull.author}
                              </span>
                              <span className="pull-branches" title={`${pull.headRef} → ${pull.baseRef}`}>
                                {pull.headRef} <span className="arrow">→</span> {pull.baseRef}
                              </span>
                              {reviewingRow && (
                                <span className="reviewing-now" role="status">
                                  <i className="pulse" />
                                  model reviewing
                                </span>
                              )}
                              {rowErrors[key] && !reviewingRow && <span className="row-error" title={rowErrors[key]}>review failed: {rowErrors[key]}</span>}
                            </div>
                          </div>
                        </div>
                      </td>
                      <td className="num size" title={pull.changedFiles !== undefined ? plural(pull.changedFiles, "file changed", "files changed") : undefined}>
                        {pull.changedFiles === undefined ? (
                          <span className="muted">–</span>
                        ) : (
                          <>
                            <span className="ins-text">+{fmt(pull.additions ?? 0)}</span> <span className="del-text">−{fmt(pull.deletions ?? 0)}</span>
                          </>
                        )}
                      </td>
                      <td>
                        <ChecksSignal pull={pull} />
                      </td>
                      <td>
                        <MergeSignal pull={pull} />
                      </td>
                      <td>
                        <ReviewSignal pull={pull} compact />
                      </td>
                      <td className="when" title={`updated ${pull.updatedAt}\nopened ${pull.createdAt}`}>
                        {timeAgo(pull.updatedAt)}
                      </td>
                      <td className="actions" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
                        {reviewed && !reviewingRow ? (
                          <button type="button" className="row-review" onClick={() => setOpened({ repoId: repo.id, number: pull.number })} title={`Read ${brief.alias}'s review of ${words.hash}${pull.number}`}>
                            see review
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="row-review"
                            disabled={reviewingRow || !!cannotReview}
                            onClick={() => startReview(repo.id, pull.number, key)}
                            title={cannotReview ?? (reviewingRow ? "The model is reviewing this one" : brief?.stale ? `Review the latest commit of ${words.hash}${pull.number}` : `Have ${overview.review.alias} review ${words.hash}${pull.number}`)}
                          >
                            {reviewingRow ? "reviewing…" : `review with ${overview.review.alias ?? "a model"}`}
                          </button>
                        )}
                        {ignoredKeys.has(key) ? (
                          <button type="button" className="row-action on" onClick={() => ignore(key, false)} title="Ignored; click to put it back in the list" aria-label={`Stop ignoring ${words.hash}${pull.number}`}>
                            <Icon name="show" />
                          </button>
                        ) : (
                          <button type="button" className="row-action" onClick={() => ignore(key, true)} title="Ignore: keep it out of the list and the counts in this browser" aria-label={`Ignore ${words.hash}${pull.number}`}>
                            <Icon name="hide" />
                          </button>
                        )}
                        <ExternalLink href={pull.url} className="open-link" title={`Open ${words.hash}${pull.number} on ${HOST_NAMES[host]}`} aria-label={`Open ${words.hash}${pull.number} on ${HOST_NAMES[host]}`} onKeyDown={(e) => e.stopPropagation()}>
                          <Icon name="out" />
                        </ExternalLink>
                      </td>
                    </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {shown === "issues" && <IssuesPanel host={host} overview={overview} base={base} apiKey={apiKey} review={overview.review} onChanged={load} />}
      {member && shown === "pulls" && overview.me.name && <MePanel host={host} words={words} overview={overview} base={base} apiKey={apiKey} onChanged={load} onSaved={setMeNotice} />}
      {shown === "setup" && (
        <>
          <ReposPanel host={host} words={words} overview={overview} base={base} apiKey={apiKey} onChanged={load} />
          <TokensPanel host={host} words={words} overview={overview} base={base} apiKey={apiKey} onChanged={load} />
          <ReviewsPanel words={words} overview={overview} base={base} apiKey={apiKey} onChanged={load} />
          <HostPanel host={host} words={words} overview={overview} base={base} apiKey={apiKey} onChanged={load} />
        </>
      )}
    </>
  )
}
