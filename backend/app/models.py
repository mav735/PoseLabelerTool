import datetime
from sqlalchemy import (String, Integer, BigInteger, Float, Boolean, DateTime, Text,
                        ForeignKey, Index, func, text)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.dialects.postgresql import JSONB


class Base(DeclarativeBase):
    pass


def _now():
    return datetime.datetime.now(datetime.timezone.utc)


class User(Base):
    __tablename__ = "users"
    id: Mapped[int] = mapped_column(primary_key=True)
    username: Mapped[str] = mapped_column(String(64), unique=True)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    last_seen: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Image(Base):
    __tablename__ = "images"
    dataset: Mapped[str] = mapped_column(String(64), primary_key=True)
    stem: Mapped[str] = mapped_column(String(128), primary_key=True)
    shard: Mapped[str] = mapped_column(String(8), default="")
    width: Mapped[int] = mapped_column(Integer, default=0)
    height: Mapped[int] = mapped_column(Integer, default=0)
    has_label: Mapped[bool] = mapped_column(Boolean, default=False)
    in_model_labeled: Mapped[bool] = mapped_column(Boolean, default=False)
    in_bad_labels: Mapped[bool] = mapped_column(Boolean, default=False)
    approved: Mapped[bool] = mapped_column(Boolean, default=False)
    deleted: Mapped[bool] = mapped_column(Boolean, default=False)
    # Why the oracle put this image into bad_labels.txt; None when it did not.
    flag_score: Mapped[float | None] = mapped_column(Float, nullable=True)
    flag_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    # Set aside by somebody who was not sure; "" is a question without words.
    # The image is out of every queue but "unsure" until somebody decides.
    question: Mapped[str | None] = mapped_column(Text, nullable=True)
    asked_by: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    asked_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=_now)


class Lease(Base):
    __tablename__ = "leases"
    id: Mapped[int] = mapped_column(primary_key=True)
    dataset: Mapped[str] = mapped_column(String(64))
    stem: Mapped[str] = mapped_column(String(128))
    task: Mapped[str] = mapped_column(String(16))
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    leased_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True))
    heartbeat_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    released_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # Set when the image is given out for a second look.
    check_id: Mapped[int | None] = mapped_column(ForeignKey("checks.id"), nullable=True)
    # Taken in advance for the image after this one, so that its picture and
    # prediction can be fetched. Anybody who needs the image may take it away.
    ahead: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    # The order of the queue it was taken from: one taken ahead is of no use in another.
    queue_order: Mapped[str] = mapped_column(String(16), default="name", server_default="name")
    __table_args__ = (
        Index("uq_active_lease_stem", "dataset", "stem", unique=True,
              postgresql_where=text("released_at IS NULL")),
    )


class Review(Base):
    __tablename__ = "reviews"
    id: Mapped[int] = mapped_column(primary_key=True)
    dataset: Mapped[str] = mapped_column(String(64), index=True)
    stem: Mapped[str] = mapped_column(String(128), index=True)
    task: Mapped[str] = mapped_column(String(16))
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"))
    action: Mapped[str] = mapped_column(String(16))
    # The state this action replaced, so it can be undone: see actions.py.
    before: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    undone_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    comment: Mapped[str | None] = mapped_column(Text, nullable=True)
    # The answer to a check: this decision changed nothing else, and does not count as one about the image.
    second_look: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    # Holds all that the gallery needs to know about the latest decision on every image.
    __table_args__ = (
        Index("ix_reviews_standing", "dataset", "stem", "id",
              postgresql_include=["user_id", "action", "created_at"],
              postgresql_where=text("undone_at IS NULL AND NOT second_look")),
    )


class DatasetSettings(Base):
    __tablename__ = "dataset_settings"
    dataset: Mapped[str] = mapped_column(String(64), primary_key=True)
    # Share of the decisions that a second person takes again, without knowing.
    check_share: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")


# What an index on the checks that are not over has to say in the same words as a query.
UNSETTLED = text("status IN ('open', 'disputed')")


class Check(Base):
    """A second look at one decision: "open" until somebody answers, then
    "agreed", or "disputed" until it is "settled". "void": the image was decided
    about anew, or the first decision was undone."""
    __tablename__ = "checks"
    id: Mapped[int] = mapped_column(primary_key=True)
    dataset: Mapped[str] = mapped_column(String(64))
    stem: Mapped[str] = mapped_column(String(128))
    review_id: Mapped[int] = mapped_column(ForeignKey("reviews.id"))
    status: Mapped[str] = mapped_column(String(8), default="open", server_default="open")
    # The review with the second person's decision.
    answer_id: Mapped[int | None] = mapped_column(ForeignKey("reviews.id"), nullable=True)
    # The label file as the second person would have written it, in base64.
    second_label: Mapped[str | None] = mapped_column(Text, nullable=True)
    # {missing, extra, points: [{first, second, k, d}], compared: [per keypoint]}: see checks.compare
    result: Mapped[dict | None] = mapped_column(JSONB, nullable=True)
    # The review that settled it.
    settled_by: Mapped[int | None] = mapped_column(ForeignKey("reviews.id"), nullable=True)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    __table_args__ = (
        Index("uq_unsettled_check", "dataset", "stem", unique=True,
              postgresql_where=UNSETTLED),
        Index("ix_checks_dataset", "dataset", "status", "id"),
    )


class DedupPair(Base):
    __tablename__ = "dedup_pairs"
    id: Mapped[int] = mapped_column(primary_key=True)
    dataset: Mapped[str] = mapped_column(String(64), index=True)
    keeper_stem: Mapped[str] = mapped_column(String(128))
    dup_stem: Mapped[str] = mapped_column(String(128), index=True)
    diff: Mapped[float] = mapped_column(Float)
    pool: Mapped[str] = mapped_column(String(16))
    status: Mapped[str] = mapped_column(String(8), default="todo")
    action: Mapped[str | None] = mapped_column(String(16), nullable=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    # When the pair was handed out; an abandoned one goes back to the queue.
    leased_at: Mapped[datetime.datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Job(Base):
    __tablename__ = "jobs"
    id: Mapped[int] = mapped_column(primary_key=True)
    dataset: Mapped[str] = mapped_column(String(64))
    type: Mapped[str] = mapped_column(String(16))
    params: Mapped[dict] = mapped_column(JSONB, default=dict)
    status: Mapped[str] = mapped_column(String(8), default="queued")
    processed: Mapped[int] = mapped_column(BigInteger, default=0)
    total: Mapped[int] = mapped_column(BigInteger, default=0)
    message: Mapped[str] = mapped_column(Text, default="")
    result: Mapped[dict] = mapped_column(JSONB, default=dict)
    meta: Mapped[dict] = mapped_column(JSONB, default=dict,
                                       server_default=text("'{}'::jsonb"))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime.datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=_now)


class PendingChange(Base):
    __tablename__ = "pending_changes"
    id: Mapped[int] = mapped_column(primary_key=True)
    dataset: Mapped[str] = mapped_column(String(64), index=True)
    path: Mapped[str] = mapped_column(Text)
    op: Mapped[str] = mapped_column(String(8))
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class PredCache(Base):
    __tablename__ = "pred_cache"
    dataset: Mapped[str] = mapped_column(String(64), primary_key=True)
    stem: Mapped[str] = mapped_column(String(128), primary_key=True)
    model_key: Mapped[str] = mapped_column(String(255), primary_key=True)
    preds: Mapped[dict] = mapped_column(JSONB, default=dict)
    created_at: Mapped[datetime.datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


def create_all(engine):
    Base.metadata.create_all(engine)
