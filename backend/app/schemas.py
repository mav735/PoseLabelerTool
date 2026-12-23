import math
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, Field, StringConstraints

Task = Literal["bad", "model", "all"]
Action = Literal["keep", "drop", "clear", "replace", "edit"]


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
    task: Task
    user_id: int
    action: Action
    instances: list[InstanceIn] | None = None


class UndoReq(BaseModel):
    """Undo the user's latest action. `lease_id` is the image they hold now,
    released in the same step so it goes straight back to the queue."""
    dataset: str
    task: Task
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
