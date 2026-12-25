"""Launch collectors with a standalone desktop browser, never an agent browser."""
import os
import shutil
from pathlib import Path
from django.conf import settings

BROWSER_VARIABLES = ('AIRINDIA_CHROME_PATH', 'AIX_CHROME_PATH', 'AKASA_CHROME_PATH',
    'INDIGO_CHROME_PATH', 'SPICEJET_CHROME_PATH')
DESKTOP_LAUNCH_VARIABLES = ('GIO_LAUNCHED_DESKTOP_FILE', 'GIO_LAUNCHED_DESKTOP_FILE_PID',
    'DESKTOP_STARTUP_ID', 'XDG_ACTIVATION_TOKEN', 'BAMF_DESKTOP_FILE_HINT', 'CHROME_DESKTOP')


def standalone_browser():
    configured = settings.PANEL_BROWSER_EXECUTABLE
    candidates = [configured] if configured else [shutil.which(name) for name in
        ('google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'brave-browser', 'brave')]
    for candidate in filter(None, candidates):
        # Agent-managed testing browsers must never silently replace the user's
        # standalone installation. Check both the supplied path and its target.
        paths = (str(candidate).lower(), str(Path(candidate).resolve()).lower())
        if any(marker in path for path in paths for marker in ('codex', 'chatgpt', 'ms-playwright')):
            if configured:
                raise ValueError('PANEL_BROWSER_EXECUTABLE must point to a standalone Chrome, Chromium or Brave installation.')
            continue
        if Path(candidate).is_file() and os.access(candidate, os.X_OK):
            return str(Path(candidate).absolute())
    raise ValueError('No standalone browser found. Install Chrome, Chromium or Brave, or set PANEL_BROWSER_EXECUTABLE to its executable.')


def collector_environment(base=None, mode=None):
    env = dict(os.environ if base is None else base)
    browser = standalone_browser()
    for key in DESKTOP_LAUNCH_VARIABLES:
        env.pop(key, None)
    for key in BROWSER_VARIABLES:
        env[key] = browser
    if mode in {'headless', 'background'}:
        for key in ('DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY'):
            env.pop(key, None)
    # Give GNOME the actual browser's identity instead of inheriting the desktop
    # activation/association of the application that started the panel.
    name = Path(browser).name.lower()
    if 'brave' in name:
        env['CHROME_DESKTOP'] = 'brave_brave.desktop' if browser.startswith('/snap/') else 'brave-browser.desktop'
    elif 'chromium' in name:
        env['CHROME_DESKTOP'] = 'chromium.desktop'
    elif 'chrome' in name:
        env['CHROME_DESKTOP'] = 'google-chrome.desktop'
    return env
