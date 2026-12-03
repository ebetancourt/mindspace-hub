// The live sign-in (ADR 0005): a fresh, empty context on the browser service, opened at the connector's
// loginUrl. The person sees the page as screencast frames and drives it with pointer, keyboard and paste
// events; or, with "Sign in for me", the server types the connector's form for them. When `signedIn`
// matches, the context's state (cookies and storage, kept to the session's domains) is the credential.
// Nothing here logs input or frames: a keystroke may be a password.
import type { SessionAuth } from '@mindspace-hub/sdk'
import { type BrowserContext, chromium, type Page } from 'playwright-core'
import { z } from 'zod'
import { guardNavigation, hasCookie, keepOnDomains, type StorageState } from './session.ts'

export const VIEWPORT = { width: 1280, height: 800 }
/** A sign-in that hasn't finished by then is torn down: the same 10 minutes as the state in Redis. */
export const SIGN_IN_MS = 600_000
/** Unattended re-sign-in: how long after submitting the form the site has to sign in. */
const FORM_WAIT_MS = 15_000
/** "Sign in for me": not signed in this long after the next page loads means MFA, a captcha or a wrong password,
 * so the person takes over in the live view (which still watches for signedIn, so falling back early costs nothing). */
const FALLBACK_MS = 3_000
const POLL_MS = 250

/** What the web app sends: pointer, wheel, keys and paste for the live view; `form` for "Sign in for me". */
export const Input = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pointer'), action: z.enum(['move', 'down', 'up']), x: z.number().finite(), y: z.number().finite(), button: z.enum(['left', 'right', 'middle']).default('left') }),
  z.object({ type: z.literal('wheel'), dx: z.number().finite(), dy: z.number().finite() }),
  z.object({ type: z.literal('key'), action: z.enum(['down', 'up']), key: z.string().min(1).max(32) }),
  z.object({ type: z.literal('text'), text: z.string().max(10_000) }),
  z.object({ type: z.literal('form'), fields: z.record(z.string(), z.string().max(1_000)), remember: z.boolean().default(false) }),
  z.object({ type: z.literal('cancel') }),
])
export type Input = z.infer<typeof Input>

/** fallback: "Sign in for me" didn't finish (MFA, a captcha or a wrong password), so the live view takes over. */
export type Status = 'loading' | 'waiting' | 'filling' | 'fallback' | 'saving'

export type SignInOptions = {
  browserWsUrl: string
  auth: SessionAuth
  onFrame: (jpeg: Buffer) => void
  onStatus: (s: Status) => void
}

export type SignIn = {
  input(msg: Input): Promise<void>
  /** Resolves with the signed-in state (kept to the session's domains) and the form fields to keep, if the person
   * chose to; rejects when cancelled, timed out or the browser failed. The context is closed either way. */
  done: Promise<{ state: StorageState; fields?: Record<string, string> }>
  close(): Promise<void>
}

/** Is this page's context signed in, by `auth.signedIn`? */
export async function signedIn(auth: SessionAuth, context: BrowserContext, page: Page) {
  const s = auth.signedIn
  if ('url' in s) return page.url().startsWith(s.url)
  return hasCookie(keepOnDomains(await context.storageState(), auth.domains), s.cookie)
}

/** Types the connector's form and submits it. Values go into the page only, never to a log. */
export async function fillForm(page: Page, form: NonNullable<SessionAuth['form']>, fields: Record<string, string>) {
  for (const [name, selector] of Object.entries(form.selectors)) await page.fill(selector, fields[name] ?? '')
  await page.click(form.submit)
}

/** Polls `signedIn` until it matches (true) or `ms` pass (false). */
async function waitSignedIn(auth: SessionAuth, context: BrowserContext, page: Page, ms: number, stopped = () => false) {
  for (const end = Date.now() + ms; Date.now() < end && !stopped(); ) {
    if (await signedIn(auth, context, page).catch(() => false)) return true
    await new Promise((r) => setTimeout(r, POLL_MS))
  }
  return false
}

async function openContext(browserWsUrl: string, auth: SessionAuth, state?: StorageState) {
  const browser = await chromium.connect(browserWsUrl, { timeout: 30_000 })
  try {
    const context = await browser.newContext({ viewport: VIEWPORT, ...(state && { storageState: state }) })
    context.setDefaultTimeout(30_000)
    await guardNavigation(context, auth.domains)
    const page = await context.newPage()
    // ponytail: one tab. A popup (a "sign in with" window) is closed; stream it too when a connector needs one.
    context.on('page', (p) => p !== page && void p.close().catch(() => {}))
    return { browser, context, page }
  } catch (e) {
    await browser.close()
    throw e
  }
}

/** Unattended re-sign-in with saved form fields, for a dead session. The signed-in state, or null if the site
 * wanted more (MFA, a captcha) or refused the fields. */
export async function formSignIn(browserWsUrl: string, auth: SessionAuth, fields: Record<string, string>): Promise<StorageState | null> {
  if (!auth.form) return null
  const { browser, context, page } = await openContext(browserWsUrl, auth)
  try {
    await page.goto(auth.loginUrl)
    await fillForm(page, auth.form, fields)
    return (await waitSignedIn(auth, context, page, FORM_WAIT_MS)) ? keepOnDomains(await context.storageState(), auth.domains) : null
  } finally {
    await browser.close()
  }
}

export async function startSignIn(o: SignInOptions): Promise<SignIn> {
  const { auth } = o
  o.onStatus('loading')
  const { browser, context, page } = await openContext(o.browserWsUrl, auth)
  let closed = false
  let fail: (e: Error) => void = () => {}
  const close = async () => {
    closed = true
    await browser.close().catch(() => {})
  }
  let remember: Record<string, string> | undefined
  let formRun: Promise<void> | undefined

  const done = (async () => {
    const cdp = await context.newCDPSession(page)
    cdp.on('Page.screencastFrame', ({ data, sessionId }) => {
      if (closed) return
      o.onFrame(Buffer.from(data, 'base64'))
      cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    })
    await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height })
    await page.goto(auth.loginUrl)
    o.onStatus('waiting')
    const cancelled = new Promise<never>((_, reject) => (fail = reject))
    const timer = setTimeout(() => fail(new Error('timed out')), SIGN_IN_MS)
    try {
      await Promise.race([cancelled, waitSignedIn(auth, context, page, SIGN_IN_MS, () => closed)])
      if (closed) throw new Error('cancelled')
      await formRun // so a successful "Sign in for me" has decided whether to keep its fields
      o.onStatus('saving')
      return { state: keepOnDomains(await context.storageState(), auth.domains), ...(remember && { fields: remember }) }
    } finally {
      clearTimeout(timer)
    }
  })().finally(close)
  done.catch(() => {}) // the caller awaits it; this only keeps an early rejection from going unhandled

  // Input that arrives while the page navigates (or after close) fails in Playwright: drop it, as a real browser would.
  const input = async (m: Input) => {
    if (closed) return
    switch (m.type) {
      case 'pointer':
        await page.mouse.move(m.x, m.y)
        if (m.action !== 'move') await page.mouse[m.action]({ button: m.button })
        return
      case 'wheel':
        return page.mouse.wheel(m.dx, m.dy)
      case 'key':
        // Playwright knows the US layout only: a character outside it (é, ß, Cyrillic) is typed as text.
        return page.keyboard[m.action](m.key).catch((e: Error) => {
          if (!/Unknown key/.test(e.message) || [...m.key].length !== 1) throw e
          if (m.action === 'down') return page.keyboard.insertText(m.key)
        })
      case 'text':
        return page.keyboard.insertText(m.text)
      case 'cancel':
        fail(new Error('cancelled'))
        return close()
      case 'form': {
        const form = auth.form
        if (!form || formRun) return
        const parsed = form.fields.safeParse(m.fields)
        if (!parsed.success) return o.onStatus('fallback')
        o.onStatus('filling')
        formRun = (async () => {
          const ok = await fillForm(page, form, parsed.data)
            .then(() => page.waitForLoadState('load'))
            .then(() => waitSignedIn(auth, context, page, FALLBACK_MS, () => closed))
            .catch(() => false)
          // Kept only when they signed in on their own: fields that needed MFA can't sign in unattended.
          if (ok && m.remember) remember = parsed.data
          else if (!ok && !closed) o.onStatus('fallback')
        })()
        return formRun
      }
    }
  }
  // In order: a click is move, down, up, and a password is its keys one after another.
  let queue = Promise.resolve()
  return {
    // Cancel skips the line: it must work while "Sign in for me" is still filling.
    input: (m) => (m.type === 'cancel' ? input(m).catch(() => {}) : (queue = queue.then(() => input(m)).catch(() => {}))),
    done,
    close: async () => (fail(new Error('cancelled')), close()),
  }
}
