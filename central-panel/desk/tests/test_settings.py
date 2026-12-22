import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from django.test import SimpleTestCase


class SecretKeyStartupTests(SimpleTestCase):
    def test_concurrent_starters_only_publish_complete_identical_secret(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            state=root/'state';state.mkdir()
            sync=root/'sync';sync.mkdir()
            code='''
import os, time
from pathlib import Path
sync=Path(os.environ['STARTUP_SYNC'])
if os.environ.get('DELAY_SECRET') == '1':
    original_open=os.open
    original=os.fdopen
    secret_fds=set()
    def tracked_open(path, flags, mode=0o777, *, dir_fd=None):
        fd=original_open(path, flags, mode, dir_fd=dir_fd) if dir_fd is not None else original_open(path, flags, mode)
        if Path(path).name.startswith('.secret-key'):
            secret_fds.add(fd)
        return fd
    def delayed(fd, *args, **kwargs):
        if fd in secret_fds:
            (sync/'ready').touch()
            while not (sync/'release').exists(): time.sleep(.01)
            secret_fds.discard(fd)
        return original(fd, *args, **kwargs)
    os.open=tracked_open
    os.fdopen=delayed
from controlroom import settings
print(settings.SECRET_KEY)
'''
            environment=os.environ.copy()
            environment.pop('DJANGO_SECRET_KEY',None)
            environment['PANEL_STATE_DIR']=str(state)
            environment['STARTUP_SYNC']=str(sync)
            environment['DELAY_SECRET']='1'
            first=subprocess.Popen([sys.executable,'-c',code],cwd=Path(__file__).parents[2],
                env=environment,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
            try:
                deadline=time.monotonic()+10
                while not (sync/'ready').exists() and time.monotonic()<deadline:
                    time.sleep(.01)
                self.assertTrue((sync/'ready').exists(),'the delayed first writer did not reach its secret file')
                environment.pop('DELAY_SECRET')
                second=subprocess.Popen([sys.executable,'-c',code],cwd=Path(__file__).parents[2],
                    env=environment,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
                second_output,second_error=second.communicate(timeout=10)
                self.assertEqual(second.returncode,0,second_error)
            finally:
                (sync/'release').touch()
                first_output,first_error=first.communicate(timeout=10)

            self.assertEqual(first.returncode,0,first_error)
            first_key=first_output.strip()
            second_key=second_output.strip()
            self.assertTrue(first_key)
            self.assertEqual(first_key,second_key)
            self.assertEqual((state/'.secret-key').read_text(),first_key)
            if os.name == 'posix':
                self.assertEqual((state/'.secret-key').stat().st_mode & 0o777,0o600)
