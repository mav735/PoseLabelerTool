import math
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, Field, StringConstraints

from app.checks import MAX_SHARE

# Which images: every one, those labelled by a model, those with a question.
Task = Literal["all", "model", "unsure"]
# "disputed": the ones the model disagrees with most come first.
Order = Literal["name", "disputed"]
Action = Literal["keep", "drop", "clear", "replace", "edit", "unsure"]


def _finite(v: float) -> float:
    if not math.isfinite(v):
        raise ValueError("must be a finite number")
    return v


Finite = Annotated[float, AfterValidator(_finite)]


class LoginReq(BaseModel):
    username: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1,
                                               max_length=64)]


class LeaseReq(BaseModel):
    dataset: str
    task: Task
    order: Order = "name"
    user_id: int


class OpenReq(BaseModel):
    """One particular image, also one that was reviewed before."""
    dataset: str
    stem: str
    user_id: int


class HeartbeatReq(BaseModel):
    lease_id: int


class InstanceIn(BaseModel):
    """One person, in PIXEL coordinates of the image as served.

    `src` is the `src` the lease payload gave for this instance, or None for a
    person added in the editor. It lets the server write untouched rows back
    exactly as they were. `box` is (x1, y1, x2, y2); None means "fit it to the
    labelled keypoints".
    """
    kpts: Annotated[list[tuple[Finite, Finite, Literal[0, 1, 2]]],
                    Field(min_length=15, max_length=15)]
    box: tuple[Finite, Finite, Finite, Finite] | None = None
    src: int | None = None


class SubmitReq(BaseModel):
    dataset: str
    stem: str
    # None for an image that was opened by itself: no next one is handed out.
    task: Task | None = None
    order: Order = "name"
    user_id: int
    action: Action
    # The `version` of the payload this decision was made from.
    version: str | None = None
    instances: list[InstanceIn] | None = None
    # With "unsure": what the question is.
    comment: Annotated[str, StringConstraints(strip_whitespace=True, max_length=500)] = ""


class UndoReq(BaseModel):
    """Undo the user's latest action. `lease_id` is the image they hold now,
    released in the same step so it goes straight back to the queue."""
    dataset: str
    task: Task | None = None
    order: Order = "name"
    user_id: int
    lease_id: int | None = None


class ReleaseReq(BaseModel):
    lease_id: int


class StemReq(BaseModel):
    dataset: str
    stem: str


class PurgeReq(BaseModel):
    dataset: str
    stem: str | None = None


class JobReq(BaseModel):
    dataset: str
    type: str
    params: dict = {}


class DedupNextReq(BaseModel):
    dataset: str
    user_id: int


class DedupResolveReq(BaseModel):
    pair_id: int
    user_id: int
    # "delete" removes the duplicate, "delete_keeper" the other one of the pair.
    action: Literal["delete", "delete_keeper", "keep"]


class DedupReleaseReq(BaseModel):
    pair_id: int
    user_id: int


class ShareReq(BaseModel):
    dataset: str
    share: Annotated[float, Field(ge=0, le=MAX_SHARE)]


class SettleReq(BaseModel):
    user_id: int
    choice: Literal["first", "second"]
