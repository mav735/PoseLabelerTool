"""Replacing a file without a moment in which it is empty or half written."""
import os
import threading
from pathlib import Path


def atomic_write(path, data: str | bytes) -> None:
    """Replace `path`; a reader, or a crash, sees the old content or the new one.

    The replacement keeps the mode and the owner of the file it replaces: a
    container running as root would otherwise take over the host user's files.
    """
    # Through a symlink, as a plain write would go.
    path = Path(os.path.realpath(path))
    # Not derived from the file name, which may already be as long as it can be.
    tmp = path.with_name(f".plt-{os.getpid()}-{threading.get_ident()}.tmp")
    try:
        with open(tmp, "wb") as f:
            f.write(data.encode() if isinstance(data, str) else data)
            f.flush()
            os.fsync(f.fileno())
        replace_file(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def replace_file(src: Path, dst: Path) -> None:
    """Move `src` over `dst`, which keeps its mode and its owner."""
    try:
        st = dst.stat()
    except FileNotFoundError:
        pass
    else:
        os.chmod(src, st.st_mode)
        try:
            os.chown(src, st.st_uid, st.st_gid)
        except (OSError, AttributeError):
            pass    # only root may give a file away, and Windows has no owners
    os.replace(src, dst)
