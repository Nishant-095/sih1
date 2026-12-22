import os
import tempfile
from pathlib import Path
from unittest.mock import patch
from django.test import SimpleTestCase, override_settings
from desk.services.browser import BROWSER_VARIABLES, DESKTOP_LAUNCH_VARIABLES, collector_environment, standalone_browser


class BrowserIsolationTests(SimpleTestCase):
    def test_headless_workers_receive_no_desktop_display(self):
        with tempfile.TemporaryDirectory() as folder:
            executable=Path(folder)/'browser';executable.write_text('#!/bin/sh\n');executable.chmod(0o700)
            for mode in ['headless','background']:
                with self.subTest(mode=mode), override_settings(PANEL_BROWSER_EXECUTABLE=str(executable)):
                    env=collector_environment({'DISPLAY':':0','WAYLAND_DISPLAY':'wayland-0','XAUTHORITY':'desktop-token','PATH':'/usr/bin'},mode=mode)
                for key in ('DISPLAY','WAYLAND_DISPLAY','XAUTHORITY'):self.assertNotIn(key,env)
                self.assertEqual(env['PATH'],'/usr/bin')
    def test_installed_browser_overrides_all_managed_browsers_and_desktop_identity(self):
        with tempfile.TemporaryDirectory() as folder:
            executable=Path(folder)/'brave-browser'
            executable.write_text('#!/bin/sh\nexit 0\n');executable.chmod(0o700)
            base={key:'chatgpt-owned' for key in DESKTOP_LAUNCH_VARIABLES}
            base.update({key:'/codex/managed/chrome' for key in BROWSER_VARIABLES})
            base.update(DISPLAY=':0',WAYLAND_DISPLAY='wayland-0')
            with override_settings(PANEL_BROWSER_EXECUTABLE=str(executable)):
                env=collector_environment(base)
            for key in BROWSER_VARIABLES:self.assertEqual(env[key],str(executable))
            for key in DESKTOP_LAUNCH_VARIABLES:
                if key!='CHROME_DESKTOP':self.assertNotIn(key,env)
            self.assertEqual(env['CHROME_DESKTOP'],'brave-browser.desktop')
            self.assertEqual(env['DISPLAY'],':0')
            self.assertEqual(env['WAYLAND_DISPLAY'],'wayland-0')
            self.assertEqual(base['GIO_LAUNCHED_DESKTOP_FILE'],'chatgpt-owned')

    def test_managed_browser_and_symlink_to_it_are_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            target=Path(folder)/'ms-playwright'/'chrome';target.parent.mkdir()
            target.write_text('#!/bin/sh\n');target.chmod(0o700)
            alias=Path(folder)/'browser';alias.symlink_to(target)
            for executable in (target,alias):
                with self.subTest(executable=executable),override_settings(PANEL_BROWSER_EXECUTABLE=str(executable)):
                    with self.assertRaisesMessage(ValueError,'standalone'):standalone_browser()

    @override_settings(PANEL_BROWSER_EXECUTABLE='')
    def test_missing_installation_does_not_fall_back_to_playwright(self):
        with patch('desk.services.browser.shutil.which',return_value=None):
            with self.assertRaisesMessage(ValueError,'No standalone browser'):standalone_browser()
