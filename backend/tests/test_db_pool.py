"""Requests hold a database connection while they wait for the filesystem lock."""
import os
import threading
from types import SimpleNamespace

import pytest
import app.deps as deps
from app import fswriter
from app.db import POOL
from app.hf import changes
from app.models import PendingChange

TEST_DB = os.environ.get("TEST_DATABASE_URL",
                         "postgresql+psycopg://plt:plt@localhost:6666/plt_test")


@pytest.fixture()
def app_db(db_session, monkeypatch):
    monkeypatch.setattr(deps, "_config", SimpleNamespace(db_url=TEST_DB))
    monkeypatch.setattr(deps, "_engine", None)
    monkeypatch.setattr(deps, "_session_factory", None)
    monkeypatch.setattr(deps, "_change_session_factory", None)
    yield deps.get_engine()
    fswriter.set_change_sink(None)
    deps._engine.dispose()
    deps._change_session_factory.kw["bind"].dispose()


def test_a_save_is_recorded_while_all_other_connections_are_taken(app_db, db_session, tmp_path):
    """Everybody who waits for the lock has a connection; the one who holds it
    needed another from the same pool. 16 saves at once stood still for 30 s,
    then failed, with a label on disk that no sync knew about."""
    cat = tmp_path / "datasets.yaml"
    cat.write_text("datasets:\n- name: ds\n  repo: a/b\n")
    fswriter.set_change_sink(
        lambda dd, path, op: changes.record(deps.change_session, cat, dd, path, op))
    taken = []
    try:
        for _ in range(POOL["pool_size"] + POOL["max_overflow"]):
            taken.append(app_db.connect())
        saving = threading.Thread(target=fswriter.write_label,
                                  args=(tmp_path / "ds", "", "1", "x"), daemon=True)
        saving.start()
        saving.join(timeout=10)
        assert not saving.is_alive()
    finally:
        for c in taken:
            c.close()
    assert db_session.query(PendingChange).count() == 1


def test_the_pool_outnumbers_the_threads_and_fits_into_postgres():
    request_threads, background_threads = 40, 4
    total = POOL["pool_size"] + POOL["max_overflow"]
    assert total >= request_threads + background_threads
    assert total + 1 <= 97          # 100 by default, 3 of them reserved
