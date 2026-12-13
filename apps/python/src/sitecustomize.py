"""Fail-closed network/provider guard for explicitly offline Python test runs."""

import errno
import ipaddress
import os
import re
import shlex
import socket
import subprocess
from pathlib import Path

if os.environ.get("WORKSPACE_TEST_OFFLINE") == "1":
    _original_getaddrinfo = socket.getaddrinfo
    _original_connect = socket.socket.connect
    _original_connect_ex = socket.socket.connect_ex
    _original_popen = subprocess.Popen

    def _is_loopback(host):
        if str(host).lower() == "localhost":
            return True
        try:
            return ipaddress.ip_address(host).is_loopback
        except ValueError:
            return False

    def _offline_getaddrinfo(host, *args, **kwargs):
        if not _is_loopback(host):
            raise socket.gaierror(
                socket.EAI_NONAME,
                "network access disabled by WORKSPACE_TEST_OFFLINE",
            )
        return _original_getaddrinfo(host, *args, **kwargs)

    def _offline_connect(self, address):
        if isinstance(address, tuple) and not _is_loopback(address[0]):
            raise OSError("network access disabled by WORKSPACE_TEST_OFFLINE")
        return _original_connect(self, address)

    def _offline_connect_ex(self, address):
        if isinstance(address, tuple) and not _is_loopback(address[0]):
            return getattr(errno, "EACCES", 13)
        return _original_connect_ex(self, address)

    _blocked_commands = {
        "agy", "aws", "az", "claude", "codex", "colab", "curl", "gemini",
        "gcloud", "hermes", "hf", "huggingface-cli", "kaggle", "opencode",
        "wget",
    }

    def _offline_popen(args, *pargs, **kwargs):
        if isinstance(args, (str, bytes, os.PathLike)):
            command_text = os.fsdecode(args)
            try:
                argv = shlex.split(command_text)
            except ValueError:
                argv = [command_text]
        else:
            argv = list(args)
            command_text = " ".join(os.fsdecode(item) for item in argv)

        executable = Path(os.fsdecode(argv[0])).name.lower() if argv else ""
        if executable in _blocked_commands or re.search(
            r"(?<![A-Za-z0-9_.-])(?:" + "|".join(sorted(_blocked_commands)) + r")(?:\s|$)",
            command_text,
            re.IGNORECASE,
        ):
            raise RuntimeError(
                "provider CLI execution disabled by WORKSPACE_TEST_OFFLINE"
            )
        return _original_popen(args, *pargs, **kwargs)

    socket.getaddrinfo = _offline_getaddrinfo
    socket.socket.connect = _offline_connect
    socket.socket.connect_ex = _offline_connect_ex
    subprocess.Popen = _offline_popen
