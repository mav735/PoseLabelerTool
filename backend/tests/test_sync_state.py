import os

import pytest

from app.sync_state import (read_sync, write_sync, update_sync, known_revision,
                            is_complete, mark_diverged, is_diverged, SYNC_FILE)


def test_absent_marker_reads_as_none(tmp_path):
    assert read_sync(tmp_path) is None


def test_a_dataset_with_no_marker_counts_as_complete(tmp_path):
    # A purely local dataset was never downloaded and has no marker.
    # It must stay usable, so absence means complete, not incomplete.
    assert is_complete(tmp_path) is True


def test_write_then_read_round_trip(tmp_path):
    write_sync(tmp_path, revision="abc123", completed=True)
    got = read_sync(tmp_path)
    assert got["revision"] == "abc123"
    assert got["completed"] is True
    assert (tmp_path / SYNC_FILE).exists()


def test_an_incomplete_marker_is_not_complete(tmp_path):
    write_sync(tmp_path, revision="abc123", completed=False)
    assert is_complete(tmp_path) is False


def test_a_complete_marker_is_complete(tmp_path):
    write_sync(tmp_path, revision="abc123", completed=True)
    assert is_complete(tmp_path) is True


def test_a_corrupt_marker_is_not_complete(tmp_path):
    (tmp_path / SYNC_FILE).write_text("{not json")
    assert read_sync(tmp_path) is None
    # A marker we cannot read means we cannot prove the download finished.
    assert is_complete(tmp_path) is False


def test_writing_twice_overwrites(tmp_path):
    write_sync(tmp_path, revision="one", completed=False)
    write_sync(tmp_path, revision="two", completed=True)
    assert read_sync(tmp_path)["revision"] == "two"


def test_a_fresh_marker_is_not_diverged(tmp_path):
    write_sync(tmp_path, revision="abc", completed=True)
    assert is_diverged(tmp_path) is False


def test_mark_diverged_sets_the_flag_and_keeps_the_revision(tmp_path):
    write_sync(tmp_path, revision="abc", completed=True)
    mark_diverged(tmp_path)
    assert is_diverged(tmp_path) is True
    assert read_sync(tmp_path)["revision"] == "abc"


def test_divergence_does_not_make_a_dataset_incomplete(tmp_path):
    """A diverged dataset is still complete and labelable. Conflating
    'cannot push' with 'cannot use' would take the tool away mid-session."""
    write_sync(tmp_path, revision="abc", completed=True)
    mark_diverged(tmp_path)
    assert is_complete(tmp_path) is True


def test_a_dataset_with_no_marker_is_not_diverged(tmp_path):
    assert is_diverged(tmp_path) is False


def test_a_full_disk_keeps_the_previous_marker(tmp_path, monkeypatch):
    """An emptied marker read as "download incomplete", and the download that
    was then offered overwrote unsynced labels."""
    write_sync(tmp_path, revision="abc", completed=True)

    def full(fd):
        raise OSError(28, "No space left on device")
    monkeypatch.setattr(os, "fsync", full)
    with pytest.raises(OSError):
        write_sync(tmp_path, revision="def", completed=True)
    assert read_sync(tmp_path)["revision"] == "abc"


def test_update_changes_only_the_given_fields(tmp_path):
    write_sync(tmp_path, revision="abc", completed=True)
    update_sync(tmp_path, push_id="p1")
    mark_diverged(tmp_path)
    assert read_sync(tmp_path) == {"revision": "abc", "completed": True,
                                   "diverged": True, "push_id": "p1"}


def test_the_revision_is_unknown_without_a_readable_marker(tmp_path):
    assert known_revision(tmp_path) is None
    (tmp_path / SYNC_FILE).write_text("")
    assert known_revision(tmp_path) is None
    write_sync(tmp_path, revision="abc", completed=True)
    assert known_revision(tmp_path) == "abc"
