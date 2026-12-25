# -*- coding: utf-8 -*-
# Closed-Source Binary CLI Entry Wrapper (Proprietary - All Rights Reserved)
import os, subprocess, sys
_CLI = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'bin', 'bl_cli.exe')
sys.exit(subprocess.call([_CLI, 'fast_audit', *sys.argv[1:]]))
