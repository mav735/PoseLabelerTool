"""Check that the port in .env is free before `docker compose up`."""
import errno
import os
import socket
import subprocess
import sys

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
DEFAULT = "8080"


def read_setting(text: str, key: str):
    """The value of `key` in a .env file, read the way compose reads it."""
    value = None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("export "):
            line = line[len("export "):].lstrip()
        name, eq, raw = line.partition("=")
        if not eq or name.strip() != key:
            continue
        raw = raw.strip()
        if raw[:1] in ("'", '"') and raw.find(raw[0], 1) > 0:
            value = raw[1:raw.index(raw[0], 1)]
        else:
            value = "" if raw.startswith("#") else raw.split(" #", 1)[0].strip()
    return value


def split_port(setting: str):
    """"8080" or "127.0.0.1:8080" -> (address or None, port)."""
    host, _, port = setting.rpartition(":")
    if not port.isdigit() or not 0 < int(port) < 65536:
        raise ValueError(setting)
    return host.strip("[]") or None, int(port)


def is_taken(port: int, host=None) -> bool:
    """Whether something listens there, in a container or not."""
    # Some systems let the wildcard address share a port with a specific one.
    addresses = [host] if host else ["0.0.0.0", "127.0.0.1", "::"]
    return any(_refuses(address, port) for address in addresses)


def _refuses(address: str, port: int) -> bool:
    family = socket.AF_INET6 if ":" in address else socket.AF_INET
    try:
        with socket.socket(family, socket.SOCK_STREAM) as s:
            if family == socket.AF_INET6:
                s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            if os.name == "posix":
                # Connections that are still closing do not count. On Windows this
                # option means something else: it would share a port in use.
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind((address, port))
    except OSError as e:
        # Anything else is about us, not about the port: no IPv6 on this machine,
        # or a port below 1024, which docker may open and we may not.
        return e.errno == errno.EADDRINUSE
    return False


def published_by_this_app() -> str:
    try:
        return subprocess.run(["docker", "compose", "port", "frontend", "80"], cwd=ROOT,
                              capture_output=True, text=True, check=True).stdout
    except (OSError, subprocess.CalledProcessError):
        return ""


def main() -> int:
    setting = os.environ.get("APP_PORT")            # compose prefers it to .env, too
    env = os.path.join(ROOT, ".env")
    if not setting and os.path.exists(env):
        with open(env, encoding="utf-8") as f:
            setting = read_setting(f.read(), "APP_PORT")
    try:
        host, port = split_port(setting or DEFAULT)
    except ValueError:
        print(f"preflight: ERROR - APP_PORT is {setting!r}, which is not a port number.")
        return 1
    if not is_taken(port, host):
        print(f"preflight: OK - app port {port} is free.")
        return 0
    if f":{port}" in published_by_this_app().split("\n")[0]:
        print(f"preflight: OK - app port {port} is in use by this app, which is already running.")
        return 0
    print(f"preflight: ERROR - app port {port} is already in use.")
    print("Pick a free port: set APP_PORT in .env to an unused value, then `docker compose up` again.")
    return 1


if __name__ == "__main__":
    sys.exit(main())
