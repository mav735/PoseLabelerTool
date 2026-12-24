import datetime
from sqlalchemy import case, exists, func, or_, select, true, update
from sqlalchemy.dialects.postgresql import insert
from app import checks
from app.models import Check, Image, Lease, Review, User

TASKS = ("all", "model", "unsure")
# The task of a lease on an image that was opened by itself, outside a queue.
OPEN = "open"


class Refused(Exception):
    """The image cannot be worked on now. The text is a sentence for the user."""


def task_filter(task: str):
    if task == "all":
        return true()
    if task == "model":
        return Image.in_model_labeled.is_(True)
    if task == "unsure":
        return Image.question.is_not(None)
    raise ValueError(f"unknown task: {task}")


def in_queue(task: str) -> list:
    """The conditions for an image to be waiting for a decision in this task.

    An image with a question waits only in "unsure", even if it was reviewed.
    """
    waiting = [Image.deleted.is_(False), task_filter(task)]
    if task != "unsure":
        waiting += [Image.approved.is_(False), Image.question.is_(None)]
    return waiting


def _sort_keys(task: str, order: str, user_id: int) -> list:
    keys = []
    if task == "unsure":
        # One's own questions come after those of other people, and the latest
        # one last: whoever is still not sure must not get it right back.
        keys.append(case((Image.asked_by == user_id, Image.asked_at)).nulls_first())
    if order == "disputed":
        keys.append(Image.flag_score.desc().nulls_last())
    return [*keys, Image.stem]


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


def _live(session, img: Image, now: datetime.datetime) -> Lease | None:
    """The live lease on a locked image, if somebody has it on the screen.

    An expired one is closed on the way: the sweeper has just not come round to
    it yet. So is one that was only taken ahead: it gives way to whoever asks.
    """
    lease = session.execute(
        select(Lease).where(*_active(img.dataset, img.stem)).with_for_update()
        .execution_options(populate_existing=True)).scalar_one_or_none()
    if lease is None or (lease.expires_at >= now and not lease.ahead):
        return lease
    lease.released_at = lease.expires_at if lease.expires_at < now else now
    session.flush()
    return None


def holder(session, img: Image, now: datetime.datetime) -> Lease | None:
    """The live lease of whoever has this locked image open to decide about it.

    A second look is not that: it gives way to all work on the image itself. It
    ends as if it had lapsed, so it can go on if nothing is decided after all.
    """
    lease = _live(session, img, now)
    if lease is None or lease.check_id is None:
        return lease
    lease.expires_at = lease.released_at = now
    session.flush()
    return None


def own_lease(session, img: Image, user_id: int, now: datetime.datetime) -> Lease | None:
    """The user's own lease on a locked image. Refused if somebody else has it open."""
    lease = holder(session, img, now)
    if lease is not None and lease.user_id != user_id:
        name = session.get(User, lease.user_id).username
        raise Refused(f"{name} is working on this image now")
    return lease


def _lapsed(lease: Lease) -> bool:
    # The sweeper ends a lease at its own expiry; any other time means that the
    # user gave the image back or finished it.
    return lease.released_at is not None and lease.released_at == lease.expires_at


def is_waiting(img: Image, task: str) -> bool:
    """Whether an image that belongs to this queue is waiting there."""
    asked = img.question is not None
    return asked if task == "unsure" else not (asked or img.approved)


def _as_it_was(session, img: Image, lease: Lease) -> bool:
    """Whether nobody has decided about a locked image since this lease began, or
    taken the second look that it was given out for."""
    if lease.check_id is not None:
        return checks.is_open(session, lease.check_id)
    decided = session.scalar(select(exists().where(
        Review.dataset == img.dataset, Review.stem == img.stem, ~Review.second_look,
        or_(Review.created_at > lease.leased_at, Review.undone_at > lease.leased_at))))
    return not decided and (lease.task not in TASKS or is_waiting(img, lease.task))


def check_free(session, img: Image, user_id: int, now: datetime.datetime,
               task: str) -> Lease | None:
    """The user's own lease on a locked image, or None if they may work on it
    without one, because theirs expired and nobody has touched it since.

    Refused if somebody else has the image or has decided about it.

    A lease with a check, which may have lapsed, means that this is a second look.
    The browser cannot say so, as it does not know. But the image may be on two
    screens of one user, as it was before the first decision and, from the gallery,
    as it is now. So a submit counts for the latest lease that was given out the
    same way, and never takes one screen for the other.
    """
    mine = [Lease.dataset == img.dataset, Lease.stem == img.stem, Lease.user_id == user_id,
            Lease.ahead.is_(False)]
    live = _live(session, img, now)
    if live is not None and live.user_id == user_id and (live.task == OPEN) == (task == OPEN):
        lease = live
    else:
        last = session.scalars(select(Lease).where(*mine, (Lease.task == OPEN) == (task == OPEN))
                               .order_by(Lease.id.desc()).limit(1)).first()
        if last is None or last.check_id is None:
            lease = own_lease(session, img, user_id, now)
        elif live is None and _lapsed(last) and _as_it_was(session, img, last):
            lease = last
        else:
            raise Refused("this image was already reviewed")
    if img.deleted:
        raise Refused("this image was already dropped")
    if lease is not None:
        return lease
    last = session.scalars(select(Lease).where(*mine, Lease.check_id.is_(None))
                           .order_by(Lease.id.desc()).limit(1)).first()
    if last is not None and _lapsed(last):
        free = _as_it_was(session, img, last)
    else:
        free = task != OPEN and is_waiting(img, task)
    if not free:
        raise Refused("this image was already reviewed" if img.approved and task != OPEN else
                      "you no longer have this image open, and it may have changed since: "
                      "open it again")
    return None


def give(session, img: Image, task: str, user_id: int, now: datetime.datetime,
         lease_timeout: int, order: str = "name", ahead: bool = False,
         check_id: int | None = None) -> int | None:
    """Lease an image and return the lease id, or None if it is leased already."""
    return session.execute(
        insert(Lease).values(
            dataset=img.dataset, stem=img.stem, task=task, queue_order=order, ahead=ahead,
            user_id=user_id, check_id=check_id,
            expires_at=now + datetime.timedelta(seconds=lease_timeout),
            # Not the start of the transaction, which may have waited for the
            # image while somebody decided about it: see _as_it_was.
            leased_at=func.clock_timestamp())
        .on_conflict_do_nothing().returning(Lease.id)).scalar_one_or_none()


def acquire(session, dataset: str, task: str, user_id: int, now: datetime.datetime,
            lease_timeout: int, order: str = "name", ahead: bool = False) -> str | None:
    """Lease the next image of a queue to the user; None if there is nothing left.

    The image they were given ahead comes first, then the first free one. When
    there is none, one that somebody else was only given ahead will do.

    With `ahead` the image is for later: nothing but a free one is worth taking.

    While second looks are on, those that wait for somebody else than the first
    person come before the images of the queue.
    """
    held = select(Lease.id).where(*_active(Image.dataset, Image.stem))
    free = ~exists(held)
    mine = exists(held.where(Lease.ahead, Lease.user_id == user_id, Lease.task == task,
                             Lease.queue_order == order))
    unopened = ~exists(held.where(Lease.ahead.is_(False)))
    # Passing over locked rows keeps people from queueing up behind each other.
    # If nothing else is left, wait for them: a scan or an undo may be about to
    # let go of an image that still needs work.
    queue = (select(Image).where(Image.dataset == dataset, *in_queue(task))
             .order_by(*_sort_keys(task, order, user_id)))

    def steps():
        if not ahead:
            yield queue, mine, True         # the usual case needs to know no more
        looks = _second_looks(session, dataset, task, user_id)
        for candidates, skip_locked in ([(free, True)] if ahead else [
                (mine, True), (free, True), (unopened, True), (unopened, False)]):
            if looks is not None:
                yield looks, candidates, skip_locked
            if candidates is not mine:
                yield queue, candidates, skip_locked

    for source, candidates, skip_locked in steps():
        query = (source.where(candidates).limit(1)
                 .with_for_update(of=Image, skip_locked=skip_locked)
                 .execution_options(populate_existing=True))
        while (img := session.execute(query).scalar_one_or_none()) is not None:
            if candidates is not free:
                _live(session, img, now)        # ends a lease that was only taken ahead
            check_id = None if source is queue else checks.open_on(session, img)
            # Both fail if somebody was faster after the query took its snapshot.
            if (source is queue or check_id is not None) and give(
                    session, img, task, user_id, now, lease_timeout, order, ahead, check_id):
                session.commit()
                return img.stem
            session.rollback()
        session.rollback()
    return None


def _second_looks(session, dataset: str, task: str, user_id: int):
    """The images waiting for a second look by this user, oldest first; None while
    that is turned off, and in the queue of questions.

    Only those that belong to the queue: among images labelled by a model, one
    that was not would give itself away.
    """
    if task not in checks.QUEUES or not checks.share(session, dataset):
        return None
    return (select(Image)
            .join(Check, (Check.dataset == Image.dataset) & (Check.stem == Image.stem))
            .where(Image.dataset == dataset, task_filter(task), *checks.for_others(user_id))
            .order_by(Check.id))


def acquire_ahead(session, dataset: str, task: str, user_id: int, now: datetime.datetime,
                  lease_timeout: int, order: str = "name") -> str | None:
    """Lease the image after the user's current one, in place of any they were
    given ahead before."""
    for lease in _given_ahead(session, dataset, user_id):
        lease.released_at = now
    session.commit()
    return acquire(session, dataset, task, user_id, now, lease_timeout, order, ahead=True)


def _given_ahead(session, dataset: str, user_id: int) -> list[Lease]:
    """The leases this user was given ahead, locked. Leaves out one that is locked
    already: it is just being dealt with, and nobody has to wait for that."""
    return session.scalars(
        select(Lease).where(Lease.dataset == dataset, Lease.user_id == user_id,
                            Lease.ahead, Lease.released_at.is_(None))
        .with_for_update(skip_locked=True).execution_options(populate_existing=True)).all()


def resume(session, dataset: str, task: str, user_id: int,
           now: datetime.datetime, lease_timeout: int):
    """The image this user already has open in this task, as after a page reload.

    It need not be waiting in the queue: an undo also brings back a reviewed one.
    """
    lease = session.scalars(
        select(Lease).join(Image, (Image.dataset == Lease.dataset) & (Image.stem == Lease.stem))
        .where(Lease.dataset == dataset, Lease.task == task, Lease.user_id == user_id,
               Lease.released_at.is_(None), Lease.ahead.is_(False), Image.deleted.is_(False))
        .order_by(Lease.id.desc()).limit(1)).first()
    if lease is not None:
        lock_image(session, dataset, lease.stem)
        session.refresh(lease, with_for_update=True)
    if lease is None or lease.released_at is not None:
        session.rollback()
        return None
    pass_on(session, lease, task, now, lease_timeout)
    session.commit()
    return lease.stem


def pass_on(session, lease: Lease, task: str, now: datetime.datetime, lease_timeout: int) -> int:
    """Lease a locked image to its user once more, for another screen. Returns the new id.

    With a lease for each screen, leaving one does not take the image from the other.
    The old lease ends as if it had lapsed at the moment the new one begins: so
    heartbeat() keeps the new one alive for it, and release() brings it back.
    """
    at = session.scalar(select(func.clock_timestamp()))
    lease.expires_at = lease.released_at = at
    session.flush()
    new = Lease(dataset=lease.dataset, stem=lease.stem, task=task, queue_order=lease.queue_order,
                check_id=lease.check_id, user_id=lease.user_id, leased_at=at,
                expires_at=now + datetime.timedelta(seconds=lease_timeout))
    session.add(new)
    session.flush()
    return new.id


def extend(lease: Lease, now: datetime.datetime, lease_timeout: int) -> None:
    lease.heartbeat_at = now
    lease.expires_at = now + datetime.timedelta(seconds=lease_timeout)


def heartbeat(session, lease_id: int, now: datetime.datetime, lease_timeout: int) -> bool:
    """Keep a lease alive, or bring it back if it lapsed and nobody has touched the
    image since. The user's leases ahead live on with it.

    False: the image is no longer this user's to work on.
    """
    lease = session.get(Lease, lease_id)
    img = lock_image(session, lease.dataset, lease.stem) if lease is not None else None
    if img is None:
        session.rollback()
        return False
    session.refresh(lease, with_for_update=True)
    try:
        if _lapsed(lease):
            if lease.check_id is None:
                current = own_lease(session, img, lease.user_id, now)
            else:
                current = _live(session, img, now)
                if current is not None and (current.user_id, current.check_id) != (
                        lease.user_id, lease.check_id):
                    raise Refused
            if not _as_it_was(session, img, lease):
                raise Refused
            if current is None:
                lease.released_at = None
            else:
                lease = current      # the same user, in another tab
        if lease.released_at is not None or img.deleted:
            raise Refused
    except Refused:
        session.rollback()
        return False
    for kept in (lease, *_given_ahead(session, lease.dataset, lease.user_id)):
        extend(kept, now, lease_timeout)
    session.commit()
    return True


def release(session, lease_id: int, now: datetime.datetime) -> bool:
    """Give an image back, and with it what the user was given ahead. If this lease
    was passed on from another screen of theirs, that one has the image again."""
    lease = session.get(Lease, lease_id)
    if lease is None:
        session.rollback()
        return False
    img = lock_image(session, lease.dataset, lease.stem)
    session.refresh(lease, with_for_update=True)
    done = lease.released_at is None
    if done or _lapsed(lease):      # one that was passed on must not come back
        lease.released_at = now
    if done:
        for later in _given_ahead(session, lease.dataset, lease.user_id):
            later.released_at = now
        session.flush()
        before = session.scalars(select(Lease).where(
            Lease.dataset == lease.dataset, Lease.stem == lease.stem, Lease.user_id == lease.user_id,
            Lease.expires_at == lease.leased_at, Lease.released_at == lease.leased_at)).first()
        if before is not None and _as_it_was(session, img, before):
            before.expires_at, before.released_at = lease.expires_at, None
    session.commit()
    return done


def held_by_others(session, dataset: str, task: str, user_id: int) -> int:
    """How many images of this task other people have open."""
    return session.scalar(
        select(func.count()).select_from(Image)
        .join(Lease, (Lease.dataset == Image.dataset) & (Lease.stem == Image.stem))
        .where(Image.dataset == dataset, *in_queue(task), Lease.released_at.is_(None),
               Lease.ahead.is_(False), Lease.user_id != user_id))


def task_stats(session, dataset: str, task: str) -> dict:
    """How the images of a task are divided. Every image counts once: one with a
    question is `unsure` (in that task itself: leased or todo), whether it was
    reviewed or not. `disputed` is a part of `todo`."""
    is_open = exists(select(Lease.id).where(*_active(Image.dataset, Image.stem),
                                            Lease.ahead.is_(False)))
    todo = [*in_queue(task), ~is_open]
    count = func.count()
    row = session.execute(
        select(count.label("total"),
               count.filter(Image.approved, Image.question.is_(None)).label("done"),
               count.filter(*in_queue(task), is_open).label("leased"),
               count.filter(*todo).label("todo"),
               count.filter(Image.question.is_not(None)).label("unsure"),
               count.filter(*todo, Image.in_bad_labels).label("disputed"))
        .where(Image.dataset == dataset, Image.deleted.is_(False), task_filter(task))).one()
    return dict(row._mapping)


def sweep_expired(session, now: datetime.datetime) -> int:
    # One statement: a heartbeat that comes in at the same moment wins. The end
    # of the lease is what tells heartbeat() that it only lapsed.
    done = session.execute(
        update(Lease).where(Lease.released_at.is_(None), Lease.expires_at < now)
        .values(released_at=Lease.expires_at)).rowcount
    session.commit()
    return done
