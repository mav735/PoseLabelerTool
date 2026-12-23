import os
import stat

import pytest

from app.atomic import atomic_write


def test_it_replaces_the_content(tmp_path):
    p = tmp_path / "a.txt"
    p.write_text("old")
    atomic_write(p, "new")
    assert p.read_text() == "new"
    atomic_write(p, b"bytes")
    assert p.read_bytes() == b"bytes"


def test_a_failed_write_leaves_the_old_file_and_no_litter(tmp_path, monkeypatch):
    """A full disk used to leave an empty file: a plain write truncates first."""
    p = tmp_path / "a.txt"
    p.write_text("old")

    def full(fd):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(os, "fsync", full)
    with pytest.raises(OSError):
        atomic_write(p, "new")
    assert p.read_text() == "old"
    assert os.listdir(tmp_path) == ["a.txt"]


def test_it_keeps_the_mode(tmp_path):
    p = tmp_path / "a.txt"
    p.write_text("old")
    os.chmod(p, 0o664)
    atomic_write(p, "new")
    assert stat.S_IMODE(p.stat().st_mode) == 0o664


def test_a_symlink_stays_a_symlink(tmp_path):
    real = tmp_path / "real.txt"
    real.write_text("old")
    link = tmp_path / "link.txt"
    link.symlink_to(real)
    atomic_write(link, "new")
    assert link.is_symlink()
    assert real.read_text() == "new"
