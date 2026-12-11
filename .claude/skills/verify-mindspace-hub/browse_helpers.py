# Prepended to every `verify.sh browse` script, after browser-use's own helpers
# (new_tab, goto_url, js, cdp, click_at_xy, page_info, capture_screenshot, ...).
import json, os, time

WEB = os.environ["MSV_WEB"]            # this instance's web app, e.g. http://127.0.0.1:5273
API = os.environ["MSV_API"]            # this instance's API
EVIDENCE = os.environ["MSV_EVIDENCE"]  # this run's evidence directory
if WEB.startswith("https:"):
    # --prod: Caddy's own CA, which this private Chromium doesn't know. Its pages are this instance's only.
    cdp("Security.setIgnoreCertificateErrors", ignore=True)


def open_app(path="/"):
    """Load a web-app route in the foreground. A background tab gets no rendering
    frames, so matchMedia change events and some layout never happen."""
    goto_url(WEB + path)
    wait_for_load()
    activate_tab(current_tab())


def until(expr, want, timeout=5.0):
    """Poll a JS expression until it equals `want`, or fail the drive."""
    t0 = time.time()
    while time.time() - t0 < timeout:
        if js(expr) == want:
            return
        time.sleep(0.1)
    raise AssertionError(f"{expr} never became {want!r} (last: {js(expr)!r})")


def click_button(name, role="button"):
    """Click the button (or other `role`, e.g. "link" or "checkbox") whose accessible name is
    `name`, the way a user would. While a modal dialog is open, the page behind it
    is not in the accessibility tree, so only the dialog's controls match.
    A click that opens a native alert/confirm returns normally; read it with
    page_info()["dialog"] and close it with cdp("Page.handleJavaScriptDialog", accept=True)."""
    activate_tab(current_tab())  # fill_input can leave it hidden; measure and click a visible, rendered page
    until("document.visibilityState", "visible")
    # A tab that was hidden renders no frames for a moment after it is shown, and a
    # click before the first frame is dropped. Wait for two frames.
    js("window.__msvFrames = 0; requestAnimationFrame(() => requestAnimationFrame(() => (window.__msvFrames = 2)))")
    until("window.__msvFrames", 2)
    node = next(
        (n for n in cdp("Accessibility.getFullAXTree")["nodes"]
         if n.get("role", {}).get("value") == role and n.get("name", {}).get("value") == name and not n.get("ignored")),
        None,
    )
    assert node, f"no {role} named {name!r}"
    cdp("DOM.scrollIntoViewIfNeeded", backendNodeId=node["backendDOMNodeId"])  # as a user scrolls to it, e.g. in a tall dialog
    q = cdp("DOM.getBoxModel", backendNodeId=node["backendDOMNodeId"])["model"]["content"]
    try:
        click_at_xy(sum(q[0::2]) / 4, sum(q[1::2]) / 4)
    except RuntimeError as e:
        if "alert is open" not in str(e):
            raise


def color_scheme(scheme):
    """Emulate the OS colour scheme ('light' or 'dark') and wait for the app's .dark class to follow."""
    cdp("Emulation.setEmulatedMedia", features=[{"name": "prefers-color-scheme", "value": scheme}])
    until("document.documentElement.classList.contains('dark')", scheme == "dark")


def shot(name):
    path = f"{EVIDENCE}/{name}.png"
    capture_screenshot(path)
    return path


def dismiss_dialog():
    """Close a leftover native dialog so the page is drivable again. Returns its message, or None."""
    dialog = page_info().get("dialog")
    if dialog:
        cdp("Page.handleJavaScriptDialog", accept=True)
        return dialog.get("message")


def open_storybook(story, theme="light"):
    """Open one story in this instance's Storybook, first starting Storybook in the
    instance's tmux session (window `storybook`, log storybook.log) if it isn't up.
    Storybook's theme comes from its toolbar global, not the OS colour scheme."""
    import subprocess, urllib.request
    sb = f"http://127.0.0.1:{os.environ['MSV_STORYBOOK_PORT']}"

    def up():
        try:
            return urllib.request.urlopen(sb + "/iframe.html", timeout=2).status == 200
        except OSError:
            return False

    if not up():
        subprocess.run(["tmux", "new-window", "-d", "-t", f"={os.environ['MSV_NAME']}:", "-n", "storybook",
                        f"pnpm --filter @mindspace-hub/ui exec storybook dev --ci --exact-port "
                        f"-p {os.environ['MSV_STORYBOOK_PORT']} 2>&1 | tee '{EVIDENCE}/storybook.log'"], check=True)
        t0 = time.time()
        while not up():
            assert time.time() - t0 < 180, f"Storybook did not start: see {EVIDENCE}/storybook.log"
            time.sleep(1)
    goto_url(f"{sb}/iframe.html?id={story}&globals=theme:{theme}&viewMode=story")
    wait_for_load()
    activate_tab(current_tab())

PASSWORD = "correct horse battery"


def sign_in(email=None, password=PASSWORD):
    """Sign up a fresh account through the form and wait for Connections. Every
    web route except /sign-in and /sign-up needs a session, so drives start here.
    It uses sign-up, not sign-in, because `bru auth` spends 127.0.0.1's sign-in
    budget for 60 seconds. Clears cookies and blocked URLs first. Returns the email."""
    email = email or f"drive-{int(time.time() * 1000)}@example.com"
    cdp("Network.clearBrowserCookies")  # signed in, /sign-up would redirect away mid-fill
    # A drive that died after Network.setBlockedURLs leaves the block in this shared Chromium,
    # failing every later drive's matching requests ("Failed to fetch").
    cdp("Network.enable")
    cdp("Network.setBlockedURLs", urls=[])
    open_app("/sign-up")
    wait_for_element("#email", 15)
    for attempt in (1, 2):
        fill_input("#email", email)
        fill_input("#password", password)
        click_button("Create account")
        try:
            until("location.pathname + '|' + document.querySelector('h1')?.textContent", "/|Connections", 15 if attempt == 2 else 6)
            return email
        except AssertionError:
            # If nothing was sent (no POST in api.log), retry once, but only then: not if it went
            # through (the page left /sign-up) or failed (an error banner: a 429, or "could not be
            # reached" when Chromium dropped the request, which the API logs as "client closed the
            # connection before the response"; see #61).
            if attempt == 2 or js("location.pathname") != "/sign-up" or js("!!document.querySelector('[role=alert]')"):
                raise


def psql(sql):
    """Run SQL in this instance's Postgres as the owner role (bypasses RLS: seed and
    check side effects only, never as a stand-in for a user action). Returns the
    rows as lines, columns separated by |."""
    import subprocess
    out = subprocess.run(["docker", "exec", "-i", f"{os.environ['MSV_PROJECT']}-postgres-1", "psql", "-qU", "mindspace",
                          "-d", "mindspace", "-v", "ON_ERROR_STOP=1", "-tAc", sql], check=True, capture_output=True, text=True)
    return out.stdout.strip()
