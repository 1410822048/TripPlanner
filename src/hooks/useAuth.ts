// src/hooks/useAuth.ts
import { useSyncExternalStore } from 'react'
import type { User } from 'firebase/auth'
import { getFirebaseAuth } from '@/services/firebase'
import { clearAttachmentUrlCache } from './useAttachmentUrl'
import { clearAllListOverlays } from './listOverlay'
import { markPerf } from '@/utils/perf'
import { reconcileAccountScope } from '@/store/accountScope'
import { captureError } from '@/services/sentry'

export type AuthState =
  | { status: 'loading'; wasSignedIn: boolean }
  | { status: 'signed-out' }
  | { status: 'signed-in'; user: User }
  | { status: 'error'; error: Error }

/** How a Google sign-in call ended without throwing. Only 'signed-in' means
 *  this call signed the user in; the other two must not run success actions.
 *  - superseded: a newer popup replaced this one; that call owns the outcome
 *  - redirecting: the page is navigating to Google; the result arrives on return */
export type GoogleSignInResult = 'signed-in' | 'superseded' | 'redirecting'

export interface UseAuthResult {
  state: AuthState
  signInWithGoogle: () => Promise<GoogleSignInResult>
  signOut:          () => Promise<void>
}

// ─── Module-level singleton ───────────────────────────────────────
// The auth observer lives once per page load; every useAuth() consumer reads
// from the same `currentState`. A previous implementation used `useState` +
// `useEffect` per component, which produced set-state-in-effect lint errors
// and subtle cascade re-renders. React's built-in `useSyncExternalStore`
// solves the same problem more cleanly: consumers subscribe once, snapshot
// the state synchronously, and React handles tear-off + tearing-safety
// across concurrent renders.

// Synchronous "should Auth bootstrap before first paint?" hints.
// Firebase Auth's own persistence lives in IndexedDB (async), so during
// the initial-paint window we have no synchronous way to know the real
// answer — the observer hasn't fired yet. We stash a tiny signed-in
// marker on every onAuthStateChanged transition, plus a redirect-pending
// marker before signInWithRedirect navigates away.
//
// Callers (SchedulePage's preview-first UX) use this to tell apart
// "auth loading, expect a real user" (show spinner) from "auth loading,
// genuinely new visitor" (show demo). Wrong answers degrade gracefully:
// - Hint=true but actually signed-out → brief spinner → falls to demo.
// - Hint=false but actually signed-in → brief demo flash, same as
//   the pre-hint behaviour.
const AUTH_HINT_KEY = 'tripmate.auth.hint'
const AUTH_REDIRECT_PENDING_KEY = 'tripmate.auth.redirectPending'

export function readAuthHint(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(AUTH_HINT_KEY) === '1' }
  catch { return false }
}
function writeAuthHint(signedIn: boolean): void {
  try {
    if (signedIn) localStorage.setItem(AUTH_HINT_KEY, '1')
    else          localStorage.removeItem(AUTH_HINT_KEY)
  } catch { /* private mode / SSR — non-fatal */ }
}
function readAuthRedirectPending(): boolean {
  try { return typeof localStorage !== 'undefined' && localStorage.getItem(AUTH_REDIRECT_PENDING_KEY) === '1' }
  catch { return false }
}
function writeAuthRedirectPending(pending: boolean): void {
  try {
    if (pending) localStorage.setItem(AUTH_REDIRECT_PENDING_KEY, '1')
    else         localStorage.removeItem(AUTH_REDIRECT_PENDING_KEY)
  } catch { /* private mode / SSR — non-fatal */ }
}

function readAuthBootstrapHint(): boolean {
  return readAuthHint() || readAuthRedirectPending()
}

let currentState: AuthState = { status: 'loading', wasSignedIn: readAuthBootstrapHint() }
const listeners = new Set<() => void>()
let initPromise: Promise<void> | null = null
let bootFailed = false
// Track the last observed uid so an account switch / sign-out purges the
// attachment objectURL cache (private image bytes must not survive across
// users on a shared device). `null` = signed-out / never-signed-in.
let lastObservedUid: string | null = null

function setGlobal(next: AuthState): void {
  currentState = next
  for (const fn of listeners) fn()
}

function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange)
  return () => { listeners.delete(onStoreChange) }
}

function getSnapshot(): AuthState {
  return currentState
}

/**
 * Boot the auth observer exactly once. Safe to call from anywhere; subsequent
 * calls return the same promise. Call from app entry so the Auth SDK chunk
 * and onAuthStateChanged subscription are warm before any route renders —
 * the first sign-in tap then skips a ~200ms bundle download.
 */
function initAuth(): Promise<void> {
  if (initPromise) return initPromise
  initPromise = (async () => {
    try {
      markPerf('auth-sdk-loaded')
      const { auth, onAuthStateChanged, getRedirectResult } = await getFirebaseAuth()
      markPerf('auth-bundle-resolved')
      let redirectError: Error | null = null
      if (readAuthRedirectPending()) {
        try {
          await getRedirectResult(auth)
        } catch (e) {
          redirectError = e instanceof Error ? e : new Error(String(e))
        } finally {
          writeAuthRedirectPending(false)
        }
      }
      // Wait for the initial auth state to be known before wiring the
      // observer. Firebase v9+ exposes `authStateReady()` for exactly
      // this — documented as "less invasive than getRedirectResult"
      // because it skips the redirect-result-specific code paths when
      // there's nothing to process, while still awaiting the same
      // persistence init that the SDK needs internally.
      //
      // Why await (not parallelise): one prior attempt to wire the
      // observer concurrently saw it fire signed-out before Firebase
      // had finished loading the cached user from IndexedDB. The
      // observer's initial fire is coupled to the same init that
      // authStateReady resolves with — serialising keeps the
      // signed-in restore correct.
      //
      // Redirect-return UX (rare but important after storage clears):
      // when popup fallback navigates away, the normal auth hint may still
      // be false on return. The redirect-pending marker forces this boot,
      // and getRedirectResult consumes the pending redirect before we wait
      // for the settled currentUser.
      await auth.authStateReady()
      markPerf('auth-state-ready')
      // Auth events are published strictly in order, and each one only
      // after its account-scope reconciliation has settled. On an account
      // switch reconcileFirestoreOwner terminates the old Firestore
      // instance, clears its IndexedDB cache and resets getFirebase();
      // publishing `signed-in` before that finished let the new user's
      // realtime hooks grab the soon-to-be-terminated instance (silent
      // dead listeners / "client has already been terminated" until a
      // reload). For the common same-owner case the promise resolves
      // immediately, so this only costs a microtask.
      let authEventChain: Promise<void> = Promise.resolve()
      onAuthStateChanged(auth, u => {
        writeAuthHint(!!u)
        markPerf(u ? 'auth-state-signed-in' : 'auth-state-signed-out')
        // Sign-out or account switch → drop the previous user's cached
        // attachment objectURLs. Covers the explicit signOut() path too
        // (it fires this observer with u=null). Skips the initial restore
        // (lastObservedUid null → same uid, no-op).
        const nextUid = u?.uid ?? null
        // OUTSIDE the transition guard below on purpose. That guard skips
        // the initial restore, which is exactly the cold-start case: the
        // previous session's persisted state is already hydrated and has
        // never been compared against the account now resolving. Keying on
        // the uid itself also covers an A→B switch with no signed-out fire
        // in between. Chained, not started eagerly: an A→B→A burst must not
        // run A's ownership check while B's terminate/clear is still in
        // flight (it would see the stale owner and skip the reset).
        authEventChain = authEventChain
          .then(() => reconcileAccountScope(nextUid))
          .then(() => {
            if (nextUid !== lastObservedUid) {
              if (lastObservedUid !== null) {
                clearAttachmentUrlCache()
                clearAllListOverlays()
                void import('@/features/schedule/services/routeOptimizationService')
                  .then(({ clearRoutePlaceSearchCache }) => clearRoutePlaceSearchCache())
              }
              lastObservedUid = nextUid
            }
            if (!u && redirectError) {
              setGlobal({ status: 'error', error: redirectError })
              redirectError = null
              return
            }
            setGlobal(u ? { status: 'signed-in', user: u } : { status: 'signed-out' })
          })
          .catch(e => {
            captureError(e, { source: 'auth-observer' })
            setGlobal(u ? { status: 'signed-in', user: u } : { status: 'signed-out' })
          })
      })
    } catch (e) {
      // Boot failed before the observer was wired (e.g. auth chunk failed
      // to load on a flaky network). Remember it so an explicit user
      // action (signInWithGoogle) re-boots; NOT cleared here, because
      // useAuth() calls initAuth() during render whenever initPromise is
      // null and an auto-retry there would loop on a persistent failure.
      bootFailed = true
      setGlobal({ status: 'error', error: e instanceof Error ? e : new Error(String(e)) })
    }
  })()
  return initPromise
}

/**
 * Subscribe to auth state via `useSyncExternalStore` — React's canonical API
 * for external singletons.
 *
 * The `enabled` parameter gates whether this call boots the auth observer.
 * When omitted, it defaults to the localStorage bootstrap hint:
 *   - hint=true  (returning user, previously signed in) → trigger SDK load
 *   - redirect-pending=true (returning from signInWithRedirect) → trigger
 *     SDK load even if Clear Site Data removed the normal signed-in hint
 *   - both false (never signed in) → defer until a caller passes `true`
 *     explicitly (typically SignInPromptModal opening)
 * This keeps the ~45 KB gz Auth SDK chunk off the cold-start path for
 * demo-only sessions. Callers that always need auth (sign-out screen,
 * invite-redeem flow) pass `true` explicitly to override the hint.
 *
 * Sign-in uses signInWithPopup; falls back to signInWithRedirect when the
 * popup is blocked (iOS PWA home-screen, in-app browsers, some Android
 * embedded webviews).
 */
export function useAuth(enabled?: boolean): UseAuthResult {
  // Boot the observer on first use. Idempotent — multiple calls share the
  // same promise. Kick off synchronously during render so subscribers hook
  // into the global state before any effect runs.
  const effectiveEnabled = enabled ?? readAuthBootstrapHint()
  if (effectiveEnabled && !initPromise) void initAuth()

  const state = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  // Compiler memoises these — manual useCallback would be redundant.
  const signInWithGoogle = async (): Promise<GoogleSignInResult> => {
    // Previous boot never wired onAuthStateChanged: without a re-boot a
    // successful sign-in would never be published and the app would stay
    // in the error state.
    if (bootFailed) {
      bootFailed  = false
      initPromise = null
      void initAuth()
    }
    const { auth, GoogleAuthProvider, signInWithPopup, signInWithRedirect } = await getFirebaseAuth()
    const provider = new GoogleAuthProvider()
    try {
      await signInWithPopup(auth, provider)
      return 'signed-in'
    } catch (e: unknown) {
      const code = (e as { code?: string })?.code
      // Popup blocked / unsupported → redirect. Page navigates away; result
      // is picked up by getRedirectResult on return.
      // `auth/cancelled-popup-request` means a second popup superseded
      // this one (e.g. a double tap) and that popup is still in progress:
      // neither redirect (would yank the page from under it) nor surface
      // an error — the live popup's own call reports the outcome.
      if (code === 'auth/cancelled-popup-request') return 'superseded'
      if (code === 'auth/popup-blocked'
        || code === 'auth/operation-not-supported-in-this-environment') {
        writeAuthRedirectPending(true)
        try {
          await signInWithRedirect(auth, provider)
        } catch (redirectError) {
          writeAuthRedirectPending(false)
          throw redirectError
        }
        return 'redirecting'
      }
      throw e
    }
  }

  const doSignOut = async () => {
    const { auth, signOut } = await getFirebaseAuth()
    await signOut(auth)
  }

  return { state, signInWithGoogle, signOut: doSignOut }
}

export const ACCOUNT_CHANGED_MESSAGE = '帳號已切換，這筆變更沒有送出。'

/** Refuse a write that was issued under another account. Checks the SDK's
 *  `currentUser` — the identity whose token (or Firestore instance) the write
 *  would actually go out with — not the published state, which lags behind
 *  it while the account-scope reconcile runs. */
export async function assertSignedInAs(expectedUid: string): Promise<void> {
  const { auth } = await getFirebaseAuth()
  if (auth.currentUser?.uid !== expectedUid) throw new Error(ACCOUNT_CHANGED_MESSAGE)
}

/** Convenience: returns the uid once signed-in, `undefined` otherwise.
 *  Same hint-based default as `useAuth` — see its docstring. */
export function useUid(enabled?: boolean): string | undefined {
  const { state } = useAuth(enabled)
  return state.status === 'signed-in' ? state.user.uid : undefined
}
