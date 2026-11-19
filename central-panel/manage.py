#!/usr/bin/env python3
import os
import sys

os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'controlroom.settings')
from django.core.management import execute_from_command_line

execute_from_command_line(sys.argv)
