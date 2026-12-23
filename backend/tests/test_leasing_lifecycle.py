import datetime
from app.models import Image, User, Lease
from app.leasing import acquire, heartbeat, release, resume, sweep_expired, task_stats

T0 = datetime.datetime(2026, 1, 1, tzinfo=datetime.timezone.utc)


def _user_image(session):
    u = User(username="u1")
    session.add(u)
    session.add(Image(dataset="ds", stem="100", in_bad_labels=True))
    session.commit()
    return u


def test_heartbeat_extends_expiry(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    lease = db_session.query(Lease).one()
    later = T0 + datetime.timedelta(seconds=60)
    assert heartbeat(db_session, lease.id, later, 180) is True
    db_session.refresh(lease)
    assert lease.expires_at == later + datetime.timedelta(seconds=180)


def test_release_marks_released(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    lease = db_session.query(Lease).one()
    assert release(db_session, lease.id, T0) is True
    db_session.refresh(lease)
    assert lease.released_at is not None
    assert release(db_session, lease.id, T0) is False


def test_release_frees_for_reacquire(db_session):
    u = _user_image(db_session)
    assert acquire(db_session, "ds", "bad", u.id, T0, 180) == "100"
    assert acquire(db_session, "ds", "bad", u.id, T0, 180) is None
    assert release(db_session, db_session.query(Lease).one().id, T0) is True
    assert acquire(db_session, "ds", "bad", u.id, T0, 180) == "100"


def test_sweep_expired_releases_stale(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    future = T0 + datetime.timedelta(seconds=200)
    assert sweep_expired(db_session, future) == 1
    assert acquire(db_session, "ds", "bad", u.id, future, 180) == "100"
    assert sweep_expired(db_session, future) == 0


def _lapse(session):
    """Let the only lease run out; returns its id and a moment after that."""
    later = T0 + datetime.timedelta(seconds=200)
    lease_id = session.query(Lease).one().id
    assert sweep_expired(session, later) == 1
    return lease_id, later


def test_heartbeat_revives_a_lapsed_lease_while_the_image_is_free(db_session):
    # The laptop slept past the timeout, and nobody took the image meanwhile.
    u = _user_image(db_session)
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    lease_id, later = _lapse(db_session)
    assert heartbeat(db_session, lease_id, later, 180) is True
    assert task_stats(db_session, "ds", "bad")["leased"] == 1
    assert db_session.get(Lease, lease_id).expires_at == later + datetime.timedelta(seconds=180)


def test_heartbeat_does_not_revive_a_lease_on_a_taken_image(db_session):
    u = _user_image(db_session)
    db_session.add(User(id=50, username="other"))
    db_session.commit()
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    lease_id, later = _lapse(db_session)
    assert acquire(db_session, "ds", "bad", 50, later, 180) == "100"
    assert heartbeat(db_session, lease_id, later, 180) is False
    assert db_session.query(Lease).filter(Lease.released_at.is_(None)).one().user_id == 50


def test_heartbeat_does_not_revive_a_lease_on_a_finished_image(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    lease_id, later = _lapse(db_session)
    db_session.get(Image, ("ds", "100")).approved = True
    db_session.commit()
    assert heartbeat(db_session, lease_id, later, 180) is False


def test_heartbeat_does_not_revive_a_released_lease(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    lease_id = db_session.query(Lease).one().id
    late = T0 + datetime.timedelta(seconds=500)      # past its expiry, unswept
    assert release(db_session, lease_id, late) is True
    assert heartbeat(db_session, lease_id, late, 180) is False


def test_heartbeat_on_a_deleted_image_says_so(db_session):
    u = _user_image(db_session)
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    db_session.get(Image, ("ds", "100")).deleted = True
    db_session.commit()
    assert heartbeat(db_session, db_session.query(Lease).one().id, T0, 180) is False


def test_resume_returns_the_image_the_user_already_holds(db_session):
    u = _user_image(db_session)
    db_session.add(User(id=50, username="other"))
    db_session.commit()
    acquire(db_session, "ds", "bad", u.id, T0, 180)
    later = T0 + datetime.timedelta(seconds=60)
    assert resume(db_session, "ds", "bad", u.id, later, 180) == "100"
    assert db_session.query(Lease).one().expires_at == later + datetime.timedelta(seconds=180)
    assert resume(db_session, "ds", "model", u.id, later, 180) is None
    assert resume(db_session, "ds", "bad", 50, later, 180) is None
