import os
import tempfile
import uuid
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
REPO_ROOT = BASE_DIR.parent
STATE_DIR = Path(os.environ.get('PANEL_STATE_DIR', BASE_DIR / 'var')).resolve()
STATE_DIR.mkdir(parents=True, exist_ok=True, mode=0o700)
SECRET_FILE = STATE_DIR / '.secret-key'
if not SECRET_FILE.exists():
    from django.core.management.utils import get_random_secret_key
    temporary_secret_file = STATE_DIR / f'.secret-key.{uuid.uuid4().hex}.tmp'
    secret_fd = os.open(temporary_secret_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(secret_fd, 'w') as handle:
            handle.write(get_random_secret_key())
            handle.flush()
            os.fsync(handle.fileno())
        try:
            # Publish only a fully written key. Concurrent starters race on
            # the atomic hard link; losers read the winner's complete file.
            os.link(temporary_secret_file, SECRET_FILE)
        except FileExistsError:
            pass
    finally:
        temporary_secret_file.unlink(missing_ok=True)
SECRET_KEY = os.environ.get('DJANGO_SECRET_KEY') or SECRET_FILE.read_text()
DEBUG = os.environ.get('DJANGO_DEBUG', '1') == '1'
ALLOWED_HOSTS = os.environ.get('DJANGO_ALLOWED_HOSTS', '127.0.0.1,localhost,testserver').split(',')
INSTALLED_APPS = ['django.contrib.admin', 'django.contrib.auth',
    'django.contrib.contenttypes', 'django.contrib.sessions',
    'django.contrib.messages', 'django.contrib.staticfiles', 'desk']
MIDDLEWARE = ['django.middleware.security.SecurityMiddleware',
    'django.contrib.sessions.middleware.SessionMiddleware',
    'django.middleware.common.CommonMiddleware',
    'django.middleware.csrf.CsrfViewMiddleware',
    'django.contrib.auth.middleware.AuthenticationMiddleware',
    'django.contrib.messages.middleware.MessageMiddleware',
    'django.middleware.clickjacking.XFrameOptionsMiddleware']
ROOT_URLCONF = 'controlroom.urls'
TEMPLATES = [{'BACKEND': 'django.template.backends.django.DjangoTemplates',
    'DIRS': [], 'APP_DIRS': True, 'OPTIONS': {'context_processors': [
        'django.template.context_processors.request',
        'django.contrib.auth.context_processors.auth',
        'django.contrib.messages.context_processors.messages']}}]
WSGI_APPLICATION = 'controlroom.wsgi.application'
DATABASES = {'default': {'ENGINE': 'django.db.backends.sqlite3',
    'NAME': os.environ.get('PANEL_DATABASE', STATE_DIR / 'panel.sqlite3'),
    'OPTIONS': {'timeout': 30, 'transaction_mode': 'IMMEDIATE',
        'init_command': 'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;'},
    # Threaded scheduler tests need the same WAL locking as the real database;
    # SQLite shared in-memory tables cannot provide that concurrency behavior.
    'TEST': {'NAME': str(Path(tempfile.gettempdir()) / f'sih-panel-tests-{uuid.uuid4().hex}.sqlite3')}}}
AUTH_PASSWORD_VALIDATORS = [
    {'NAME': 'django.contrib.auth.password_validation.UserAttributeSimilarityValidator'},
    {'NAME': 'django.contrib.auth.password_validation.MinimumLengthValidator'},
    {'NAME': 'django.contrib.auth.password_validation.CommonPasswordValidator'}]
LANGUAGE_CODE = 'en-in'
TIME_ZONE = 'Asia/Kolkata'
USE_I18N = True
USE_TZ = True
STATIC_URL = '/static/'
STATIC_ROOT = BASE_DIR / 'staticfiles'
DEFAULT_AUTO_FIELD = 'django.db.models.BigAutoField'
LOGIN_URL = '/login/'
LOGIN_REDIRECT_URL = '/'
LOGOUT_REDIRECT_URL = '/login/'
SESSION_COOKIE_HTTPONLY = True
SESSION_COOKIE_SAMESITE = 'Lax'
CSRF_COOKIE_SAMESITE = 'Lax'
SECURE_CONTENT_TYPE_NOSNIFF = True
X_FRAME_OPTIONS = 'DENY'
if not DEBUG:
    SESSION_COOKIE_SECURE = True
    CSRF_COOKIE_SECURE = True
    SECURE_SSL_REDIRECT = os.environ.get('PANEL_SSL_REDIRECT', '1') == '1'
    SECURE_HSTS_SECONDS = int(os.environ.get('PANEL_HSTS_SECONDS', '3600'))
    SECURE_HSTS_INCLUDE_SUBDOMAINS = False
    SECURE_HSTS_PRELOAD = False
if os.environ.get('PANEL_TRUST_PROXY') == '1':
    SECURE_PROXY_SSL_HEADER = ('HTTP_X_FORWARDED_PROTO', 'https')
DATA_UPLOAD_MAX_MEMORY_SIZE = 10 * 1024 * 1024
FILE_UPLOAD_MAX_MEMORY_SIZE = 2 * 1024 * 1024
NODE_BINARY = os.environ.get('PANEL_NODE', 'node')
PANEL_BROWSER_EXECUTABLE = os.environ.get('PANEL_BROWSER_EXECUTABLE', '')
PANEL_SOURCE_WORKERS = os.environ.get('PANEL_SOURCE_WORKERS', 'auto')
PANEL_BLOCK_COOLDOWN_SECONDS = 300
PANEL_BLOCK_RETRY_COOLDOWN_SECONDS = 300
PANEL_PROXY_CONFIG = os.environ.get('PANEL_PROXY_CONFIG', '')
