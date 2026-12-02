/**
 * From the page to the editor: one button that connects VS Code to this
 * gateway as whoever is signed in here. The page asks for a one-time code
 * for its own key and opens the link an invite would, so the extension
 * needs nothing new and the key is never shown, copied or put in the
 * address.
 */
import React, { useState } from "react"

import { messageOf } from "../../common/errors"
import { inviteLink } from "../../protocol/types"

import { api, gatewayAddress } from "./api"

export const OpenInEditor = ({ apiKey }: { apiKey: string }) => {
  const [state, setState] = useState<"idle" | "asking" | "opened">("idle")
  const [error, setError] = useState<string | undefined>()
  const open = async () => {
    setState("asking")
    setError(undefined)
    try {
      const link = await api<{ code: string }>("/twinny/v1/page-link", apiKey, { method: "POST", body: {} })
      window.location.href = inviteLink(gatewayAddress(), link.code)
      setState("opened")
      // The code lasts a minute; after that the button is a fresh one again.
      setTimeout(() => setState("idle"), 4000)
    } catch (e) {
      setError(messageOf(e))
      setState("idle")
    }
  }
  return (
    <button
      type="button"
      className={`ghost open-editor ${error ? "failed" : ""}`}
      onClick={() => void open()}
      disabled={state === "asking"}
      title={error ?? "Connects the Twinny extension to this gateway as you. Needs the extension installed in VS Code."}
    >
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M6 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5V10" />
        <path d="M9 2h5v5M14 2 7.5 8.5" />
      </svg>
      {error ? "could not open VS Code" : state === "opened" ? "opening VS Code" : "open in VS Code"}
    </button>
  )
}
