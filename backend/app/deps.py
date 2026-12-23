from app.config import load_config
from app.db import make_engine, make_session_factory

_config = None
_engine = None
_session_factory = None
_change_session_factory = None


def get_config():
    global _config
    if _config is None:
        _config = load_config()
    return _config


def get_engine():
    global _engine, _session_factory, _change_session_factory
    if _engine is None:
        url = get_config().db_url
        _engine = make_engine(url)
        _session_factory = make_session_factory(_engine)
        _change_session_factory = make_session_factory(
            make_engine(url, pool_size=1, max_overflow=0))
    return _engine


def change_session():
    """A session on a connection of its own, for recording file changes.

    A change is recorded while its writer holds the filesystem lock, and every
    request waiting for that lock already has a connection. If the writer had to
    wait for one from the same pool, nobody would ever move. One connection is
    enough: the lock lets one writer in at a time.
    """
    get_engine()
    return _change_session_factory()


def get_session():
    get_engine()
    s = _session_factory()
    try:
        yield s
    finally:
        s.close()
