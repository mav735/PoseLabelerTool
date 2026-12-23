import datetime
from sqlalchemy import select, exists, func, true, update
from sqlalchemy.dialects.postgresql import insert
from app.models import Image, Lease, User

TASKS = ("bad", "model", "all")


class Refused(Exception):
    """The image cannot be worked on now. The text is a sentence for the user."""


def task_filter(task: str):
    if task == "bad":
        return Image.in_bad_labels.is_(True)
    if task == "model":
        return Image.in_model_labeled.is_(True)
    if task == "all":
        return true()
    raise ValueError(f"unknown task: {task}")


def _active(dataset, stem) -> list:
    return [Lease.dataset == dataset, Lease.stem == stem, Lease.released_at.is_(None)]


def lock_image(session, dataset: str, stem: str) -> Image | None:
    """The image row, freshly read and locked until the transaction ends.

    Everything that changes an image takes this lock first, so that a submit, a
    delete, a scan and a lease of one image cannot run into each other. Take it
    before anything that waits on fswriter's lock, never while holding that.
    """
    return session.execute(
        select(Image).where(Image.dataset == dataset, Image.stem == stem)
        .with_for_update().execution_options(populate_existing=True)
    ).scalar_one_or_none()


def holder(session, img: Image, now: datetime.datetime) -> Lease | None:
    """The live lease on a locked image. An expired one is closed on the way:
    the sweeper has just not come round to it yet."""
    lease = session.execute(
        select(Lease).where(*_active(img.dataset, img.stem)).with_for_update()
        .execution_options(populate_existing=True)).scalar_one_or_none()
    if lease is not None and lease.expires_at < now:
        lease.released_at = lease.expires_at
        session.flush()
        return None
    return lease


def check_free(session, img: Image, user_id: int, now: datetime.datetime) -> Lease | None:
    """The user's own lease on a locked image, or None if they may work on it
    without one, because theirs expired and nobody has touched it since.

    Refused if somebody else has the image or has finished it.
    """
    lease = holder(session, img, now)
    if img.deleted:
        raise Refused("this image was already dropped")
    if lease is not None and lease.user_id != user_id:
        name = session.get(User, lease.user_id).username
        raise Refused(f"{name} is working on this image now")
    if lease is None and img.approved:
        raise Refused("this image was already reviewed")
    return lease


def give(session, img: Image, task: str, user_id: int, now: datetime.datetime,
         lease_timeout: int) -> int | None:
    """Lease an image and return the lease id, or None if it is leased already."""
    return session.execute(
        insert(Lease).values(
            dataset=img.dataset, stem=img.stem, task=task, user_id=user_id,
            expires_at=now + datetime.timedelta(seconds=lease_timeout))
        .on_conflict_do_nothing().returning(Lease.id)).scalar_one_or_none()


def acquire(session, dataset: str, task: str, user_id: int,
            now: datetime.datetime, lease_timeout: int):
    active = exists(select(Lease.id).where(*_active(Image.dataset, Image.stem)))
    stmt = (select(Image)
            .where(Image.dataset == dataset,
                   Image.deleted.is_(False), Image.approved.is_(False),
                   task_filter(task), ~active)
            .order_by(*([Image.flag_score.desc().nulls_last()] if task == "bad" else []),
                      Image.stem)
            .limit(1))
    # Passing over locked rows keeps people from queueing up behind each other.
    # If nothing else is left, wait for them: a scan or an undo may be about to
    # let go of an image that still needs work.
    skip_locked = True
    while True:
        img = session.execute(
            stmt.with_for_update(skip_locked=skip_locked)
            .execution_options(populate_existing=True)).scalar_one_or_none()
        # give() fails if the image was leased after the query took its snapshot.
        if img is not None and give(session, img, task, user_id, now, lease_timeout):
            session.commit()
            return img.stem
        session.rollback()
        if img is None:
            if not skip_locked:
                return None
            skip_locked = False


def resume(session, dataset: str, task: str, user_id: int,
           now: datetime.datetime, lease_timeout: int):
    """The image this user already holds in this task, as after a page reload."""
    lease = session.execute(
        select(Lease).join(Image, (Image.dataset == Lease.dataset) & (Image.stem == Lease.stem))
        .where(Lease.dataset == dataset, Lease.task == task, Lease.user_id == user_id,
               Lease.released_at.is_(None), Image.deleted.is_(False), Image.approved.is_(False))
        .order_by(Lease.id.desc()).limit(1).with_for_update(of=Lease)
        .execution_options(populate_existing=True)).scalar_one_or_none()
    if lease is None:
        session.rollback()
        return None
    _extend(lease, now, lease_timeout)
    session.commit()
    return lease.stem


def _extend(lease: Lease, now: datetime.datetime, lease_timeout: int) -> None:
    lease.heartbeat_at = now
    lease.expires_at = now + datetime.timedelta(seconds=lease_timeout)


def heartbeat(session, lease_id: int, now: datetime.datetime, lease_timeout: int) -> bool:
    """Keep a lease alive, or bring it back if it lapsed and the image is still
    free. False: the image is no longer this user's to work on."""
    lease = session.get(Lease, lease_id)
    img = lock_image(session, lease.dataset, lease.stem) if lease is not None else None
    if img is None:
        session.rollback()
        return False
    session.refresh(lease, with_for_update=True)
    # The sweeper ends a lease at its own expiry; any other time means that the
    # user gave the image back or finished it.
    lapsed = lease.released_at is not None and lease.released_at == lease.expires_at
    try:
        if lapsed:
            current = check_free(session, img, lease.user_id, now)
            if current is None:
                lease.released_at = None
            else:
                lease = current      # the same user, in another tab
        elif lease.released_at is not None or img.deleted:
            raise Refused
    except Refused:
        session.rollback()
        return False
    _extend(lease, now, lease_timeout)
    session.commit()
    return True


def release(session, lease_id: int, now: datetime.datetime) -> bool:
    done = session.execute(
        update(Lease).where(Lease.id == lease_id, Lease.released_at.is_(None))
        .values(released_at=now)).rowcount
    session.commit()
    return done > 0


def held_by_others(session, dataset: str, task: str, user_id: int) -> int:
    """How many images of this task other people have open."""
    return session.scalar(
        select(func.count()).select_from(Image)
        .join(Lease, (Lease.dataset == Image.dataset) & (Lease.stem == Image.stem))
        .where(Image.dataset == dataset, Image.deleted.is_(False),
               Image.approved.is_(False), task_filter(task),
               Lease.released_at.is_(None), Lease.user_id != user_id))


def task_stats(session, dataset: str, task: str) -> dict:
    base = [Image.dataset == dataset, Image.deleted.is_(False), task_filter(task)]
    total = session.scalar(select(func.count()).select_from(Image).where(*base))
    done = session.scalar(
        select(func.count()).select_from(Image).where(*base, Image.approved.is_(True)))
    active_lease = exists(select(Lease.id).where(*_active(Image.dataset, Image.stem)))
    leased = session.scalar(
        select(func.count()).select_from(Image).where(
            *base, Image.approved.is_(False), active_lease))
    todo = total - done - leased
    return {"total": total, "done": done, "leased": leased, "todo": todo}


def sweep_expired(session, now: datetime.datetime) -> int:
    # One statement: a heartbeat that comes in at the same moment wins. The end
    # of the lease is what tells heartbeat() that it only lapsed.
    done = session.execute(
        update(Lease).where(Lease.released_at.is_(None), Lease.expires_at < now)
        .values(released_at=Lease.expires_at)).rowcount
    session.commit()
    return done
