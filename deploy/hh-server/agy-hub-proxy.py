#!/usr/bin/env -S python3 -I
"""Container-safe wrapper for local Antigravity CLI (Gemini) runtime inside Docker."""
import os
import runpy
import sys
from urllib.parse import urlsplit

AGY_BIN = os.environ.get("DVA_AGY_BINARY", "/opt/agy-cli/agy")
AGY_HOME = os.environ.get("AGY_HOME", "/agy-home")
CODEX_PROXY = "/opt/codex-cli/codex-proxy"


def main() -> None:
    if not os.path.isfile(AGY_BIN):
        sys.exit(f"agy binary not found at {AGY_BIN}")

    env = dict(
        PATH=os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        LANG="C.UTF-8",
        TZ=os.environ.get("TZ", "Asia/Shanghai"),
        NO_PROXY="localhost,127.0.0.1,::1",
        no_proxy="localhost,127.0.0.1,::1",
    )

    if os.geteuid() == 0 and os.path.isfile(CODEX_PROXY):
        net = runpy.run_path(CODEX_PROXY, run_name="dva_agy_proxy")["proxy_env"]()
        for key, value in net.items():
            if key.lower() in ("http_proxy", "https_proxy", "all_proxy", "ws_proxy", "wss_proxy") and value:
                host = urlsplit(value).hostname
                if host in ("localhost", "127.0.0.1", "::1"):
                    env[key] = value

    gemini_dir = os.path.join(AGY_HOME, ".gemini")
    if os.path.isdir(gemini_dir):
        st = os.stat(gemini_dir)
        env["HOME"] = AGY_HOME
        if os.geteuid() == 0 and st.st_uid > 0:
            try:
                os.chown(AGY_HOME, st.st_uid, st.st_gid)
            except OSError:
                pass
            cache_dir = "/tmp/dva-agy-cache"
            os.makedirs(cache_dir, exist_ok=True)
            try:
                os.chown(cache_dir, st.st_uid, st.st_gid)
            except OSError:
                pass
            env["XDG_CACHE_HOME"] = cache_dir
            env["USER"] = "dva-agy"
            env["LOGNAME"] = "dva-agy"
            os.setgroups([])
            os.setgid(st.st_gid)
            os.setuid(st.st_uid)
    else:
        env["HOME"] = os.environ.get("HOME") or "/root"

    os.execve(AGY_BIN, [AGY_BIN, *sys.argv[1:]], env)


if __name__ == "__main__":
    main()
