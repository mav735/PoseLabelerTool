"""The queue of near-duplicate pairs: who is looking at which pair, and what they decided.

Everything that hands pairs out or replaces them holds one lock per dataset, so
no pair is given to two people and a new run of the job cannot slip in between.
"""
import datetime

from sqlalchemy import and_, case, delete, func, or_, select, text, update
from app import fswriter
from app.dataset_paths import image_path
from app.models import DedupPair, Image, Lease, User

# The action of a pair closed without a decision: one of its images is gone.
GONE = "gone"


class PairConflict(Exception):
    """The pair cannot be resolved now. The text is a sentence for the user."""


def advisory_lock(session, key: str) -> None:
    """Hold a lock named `key` until the transaction ends."""
    session.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"),
                    {"key": key})


def _lock(session, dataset: str) -> None:
    advisory_lock(session, f"dedup:{dataset}")


def _open(dataset: str):
    return and_(DedupPair.dataset == dataset, DedupPair.status.in_(("todo", "leased")))


def _abandoned(now, timeout: int):
    """A pair whose holder went away; without a date it was leased before dates existed."""
    return and_(DedupPair.status == "leased",
                or_(DedupPair.leased_at.is_(None),
                    DedupPair.leased_at < now - datetime.timedelta(seconds=timeout)))


def _exists(ds_dir, img) -> bool:
    return (img is not None and not img.deleted
            and image_path(ds_dir, img.shard, img.stem).exists())


def _close_with(session, dataset: str, stems) -> None:
    """Close the open pairs that contain one of these images."""
    session.execute(update(DedupPair).where(
        _open(dataset), or_(DedupPair.keeper_stem.in_(stems), DedupPair.dup_stem.in_(stems)),
    ).values(status="done", action=GONE).execution_options(synchronize_session=False))


def next_pair(session, ds_dir, dataset: str, user_id: int,
              now: datetime.datetime, timeout: int) -> dict:
    """Lease the user a pair: the one they already hold, or else the next free one."""
    _lock(session, dataset)
    _close_with(session, dataset, select(Image.stem).where(
        Image.dataset == dataset, Image.deleted.is_(True)))
    mine = and_(DedupPair.status == "leased", DedupPair.user_id == user_id)
    free = or_(DedupPair.status == "todo", _abandoned(now, timeout))
    # Pairs that were handed out before come last: somebody put them back, and
    # should not get the same one again at once.
    query = (select(DedupPair).where(DedupPair.dataset == dataset, or_(mine, free))
             .order_by(case((mine, 0), else_=1), DedupPair.leased_at.nulls_first(), DedupPair.id)
             .limit(1))
    while (pair := session.scalars(query).first()) is not None:
        keeper = session.get(Image, (dataset, pair.keeper_stem))
        dup = session.get(Image, (dataset, pair.dup_stem))
        if _exists(ds_dir, keeper) and _exists(ds_dir, dup):
            break
        pair.status, pair.action = "done", GONE
        session.flush()
    out = {"id": None}
    if pair is not None:
        if dup.approved and not keeper.approved:
            # Never offer to delete the copy a person has already corrected.
            keeper, dup = dup, keeper
            pair.keeper_stem, pair.dup_stem = keeper.stem, dup.stem
        pair.status, pair.user_id, pair.leased_at = "leased", user_id, now
        out = {"id": pair.id, "keeper": keeper.stem, "dup": dup.stem, "diff": pair.diff,
               "keeper_approved": keeper.approved, "dup_approved": dup.approved}
        session.flush()
    out["remaining"] = session.scalar(
        select(func.count()).select_from(DedupPair).where(_open(dataset)))
    session.commit()
    return out


def resolve(session, ds_dir, pair: DedupPair, user_id: int, action: str,
            now: datetime.datetime) -> str | None:
    """Carry out the user's decision on a pair they hold.

    Returns the image that was deleted. None if there was nothing to delete, or
    one of the two is gone already: then this may be the last copy, and it stays.
    """
    _lock(session, pair.dataset)
    pair = session.get(DedupPair, pair.id, populate_existing=True)
    if pair is None or pair.status == "todo":
        raise PairConflict("this pair went back to the queue")
    if pair.status == "done" and pair.action == GONE:
        return None
    if pair.status == "done":
        raise PairConflict("this pair was already decided")
    if pair.user_id != user_id:
        holder = session.get(User, pair.user_id) if pair.user_id is not None else None
        raise PairConflict(f"{holder.username if holder else 'somebody else'} is looking at this pair now")
    # The lock a submit takes on its image, so neither can act in the middle of the other.
    images = {i.stem: i for i in session.scalars(
        select(Image).where(Image.dataset == pair.dataset,
                            Image.stem.in_((pair.keeper_stem, pair.dup_stem)))
        .order_by(Image.stem).with_for_update().execution_options(populate_existing=True))}
    if not all(_exists(ds_dir, images.get(s)) for s in (pair.keeper_stem, pair.dup_stem)):
        action = GONE
    doomed = images.get({"delete": pair.dup_stem, "delete_keeper": pair.keeper_stem}.get(action))
    if doomed is not None:
        _refuse_if_open(session, doomed, user_id, now)
        doomed.deleted = True
    pair.status, pair.action = "done", action
    session.flush()
    if doomed is not None:
        _close_with(session, doomed.dataset, (doomed.stem,))
        fswriter.move_to_trash(ds_dir, doomed.shard, doomed.stem)
        fswriter.prune_from_lists(ds_dir, doomed.stem)
    session.commit()
    return doomed.stem if doomed is not None else None


def _refuse_if_open(session, img: Image, user_id: int, now: datetime.datetime) -> None:
    holder = session.scalar(select(User).join(Lease, Lease.user_id == User.id).where(
        Lease.dataset == img.dataset, Lease.stem == img.stem,
        Lease.released_at.is_(None), Lease.expires_at >= now))
    if holder is not None:
        raise PairConflict("you have this image open in review" if holder.id == user_id
                           else f"{holder.username} is working on this image now")


def release(session, pair_id: int, user_id: int) -> bool:
    """Give a pair back. False if the user does not hold it."""
    given_back = session.execute(update(DedupPair).where(
        DedupPair.id == pair_id, DedupPair.status == "leased", DedupPair.user_id == user_id,
    ).values(status="todo", user_id=None)).rowcount
    session.commit()
    return given_back > 0


def refill(session, dataset: str, pool: str, found, now: datetime.datetime, timeout: int) -> int:
    """Replace the open pairs of this pool with the (keeper, dup, diff) a run found.

    Leaves out what somebody has decided or is looking at, in any pool. Returns
    how many pairs were queued; the caller commits.
    """
    _lock(session, dataset)
    pairs = {frozenset(p[:2]): p for p in found}
    settled = {frozenset(p) for p in session.execute(
        select(DedupPair.keeper_stem, DedupPair.dup_stem).where(
            DedupPair.dataset == dataset, DedupPair.status != "todo",
            DedupPair.action.is_distinct_from(GONE), ~_abandoned(now, timeout))).tuples()}
    for old in session.scalars(select(DedupPair).where(
            _open(dataset), or_(DedupPair.status == "todo", _abandoned(now, timeout)))):
        if old.pool == pool or frozenset((old.keeper_stem, old.dup_stem)) in pairs:
            session.delete(old)
    gone = set(session.scalars(select(Image.stem).where(
        Image.dataset == dataset, Image.deleted.is_(True))))
    fresh = [p for key, p in pairs.items() if key not in settled and not key & gone]
    session.add_all(DedupPair(dataset=dataset, keeper_stem=keeper, dup_stem=dup, diff=diff,
                              pool=pool, status="todo") for keeper, dup, diff in fresh)
    return len(fresh)
