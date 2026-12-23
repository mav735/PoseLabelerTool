import re
import threading
from pathlib import Path
from typing import Annotated

import yaml
from pydantic import AfterValidator, BaseModel, ConfigDict, ValidationError

from app.atomic import atomic_write

_HUB_URL = re.compile(r"^(?:https?://)?(?:www\.)?(?:huggingface\.co|hf\.co)/(?:datasets/)?"
                      r"([^/?#]+/[^/?#]+)", re.IGNORECASE)
_REPO = re.compile(r"[A-Za-z0-9][\w.-]*/[A-Za-z0-9][\w.-]*", re.ASCII)
# First parts of a hub address that are not an owner.
_NOT_OWNERS = ("datasets", "spaces", "models")

# "+ Add repo" reads the file, adds an entry and writes it back. Two at once
# would each write back a list without the other's entry.
_write_lock = threading.Lock()


class CatalogError(Exception):
    pass


def strip_hub_url(repo: str | None) -> str | None:
    """`owner/name` out of a pasted huggingface.co address; the rest unchanged."""
    repo = (repo or "").strip()
    m = _HUB_URL.match(repo)
    if m and m[1].split("/")[0].lower() not in _NOT_OWNERS:
        repo = m[1]
    return repo or None


def is_repo_id(repo: str) -> bool:
    return (_REPO.fullmatch(repo) is not None
            and repo.split("/")[0].lower() not in _NOT_OWNERS)


Repo = Annotated[str | None, AfterValidator(strip_hub_url)]


class _Entry(BaseModel):
    # `name: 2024` is a number in YAML. It must not make the whole file invalid.
    model_config = ConfigDict(coerce_numbers_to_str=True)
    name: str
    repo: Repo = None


class DatasetEntry(_Entry):
    revision: str = "main"


class ModelEntry(_Entry):
    file: str | None = None


class Catalog(BaseModel):
    datasets: list[DatasetEntry] = []
    models: list[ModelEntry] = []


def _read(path: Path) -> dict:
    """The file as it is, with the keys this app does not know."""
    if not path.exists():
        return {}
    try:
        data = yaml.safe_load(path.read_text()) or {}
    except (yaml.YAMLError, OSError, UnicodeDecodeError) as e:
        raise CatalogError(f"{path}: {e}") from e
    if not isinstance(data, dict):
        raise CatalogError(f"{path}: expected `datasets:` and `models:` lists")
    return data


def _parse(path: Path, data: dict) -> Catalog:
    try:
        # A bare `models:` line is an empty list to whoever wrote it.
        return Catalog(**{k: v for k, v in data.items() if v is not None})
    except (ValidationError, TypeError) as e:
        raise CatalogError(f"{path}: {e}") from e


def load_catalog(path) -> Catalog:
    p = Path(path)
    return _parse(p, _read(p))


def load_catalog_safe(path) -> tuple[Catalog, str | None]:
    try:
        return load_catalog(path), None
    except CatalogError as e:
        return Catalog(), str(e)


def repo_entry(cat: Catalog, name: str) -> DatasetEntry:
    """The entry of a dataset that has a repository; ValueError if it has none."""
    entry = next((d for d in cat.datasets if d.name == name), None)
    if entry is None:
        raise ValueError(f"The dataset {name!r} is not in the catalog.")
    if not entry.repo:
        raise ValueError(f"The dataset {name!r} is local-only: it has no repository.")
    return entry


def add_dataset(path, entry: DatasetEntry) -> Catalog:
    p = Path(path)
    with _write_lock:
        data = _read(p)
        if any(d.name == entry.name for d in _parse(p, data).datasets):
            raise CatalogError(f"A dataset named {entry.name!r} is already in the catalog.")
        data["datasets"] = [*(data.get("datasets") or []), entry.model_dump(exclude_none=True)]
        atomic_write(p, yaml.safe_dump(data, sort_keys=False, allow_unicode=True))
        return _parse(p, data)
