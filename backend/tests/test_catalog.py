import threading

import pytest
import yaml
from app.catalog import (Catalog, DatasetEntry, CatalogError, is_repo_id,
                         load_catalog, load_catalog_safe, add_dataset, strip_hub_url)


def test_load_missing_file_gives_empty_catalog(tmp_path):
    cat = load_catalog(tmp_path / "nope.yaml")
    assert cat.datasets == []
    assert cat.models == []


def test_load_parses_datasets_and_models(tmp_path):
    p = tmp_path / "datasets.yaml"
    p.write_text(
        "datasets:\n"
        "  - name: people-v3\n"
        "    repo: mav735/pose-people\n"
        "    revision: main\n"
        "  - name: local-only\n"
        "models:\n"
        "  - name: yolo11n-pose\n"
        "    repo: mav735/pose-models\n"
        "    file: yolo11n-pose.pt\n"
    )
    cat = load_catalog(p)
    assert [d.name for d in cat.datasets] == ["people-v3", "local-only"]
    assert cat.datasets[0].repo == "mav735/pose-people"
    assert cat.datasets[1].repo is None
    assert cat.datasets[1].revision == "main"
    assert cat.models[0].file == "yolo11n-pose.pt"


def test_malformed_yaml_raises(tmp_path):
    p = tmp_path / "datasets.yaml"
    p.write_text("datasets: [oops\n")
    with pytest.raises(CatalogError):
        load_catalog(p)


def test_load_safe_swallows_malformed_yaml(tmp_path):
    p = tmp_path / "datasets.yaml"
    p.write_text("datasets: [oops\n")
    cat, err = load_catalog_safe(p)
    assert cat == Catalog()
    assert err is not None


def test_add_dataset_appends_and_persists(tmp_path):
    p = tmp_path / "datasets.yaml"
    add_dataset(p, DatasetEntry(name="people-v3", repo="mav735/pose-people"))
    add_dataset(p, DatasetEntry(name="hands-v1"))
    cat = load_catalog(p)
    assert [d.name for d in cat.datasets] == ["people-v3", "hands-v1"]


def test_add_dataset_rejects_duplicate_name(tmp_path):
    p = tmp_path / "datasets.yaml"
    add_dataset(p, DatasetEntry(name="people-v3"))
    with pytest.raises(CatalogError):
        add_dataset(p, DatasetEntry(name="people-v3"))


def test_a_numeric_name_does_not_invalidate_the_file(tmp_path):
    p = tmp_path / "datasets.yaml"
    p.write_text("datasets:\n- name: 2024\n  repo: a/b\nmodels:\n")
    assert load_catalog(p).datasets[0].name == "2024"


def test_a_file_that_is_not_text_is_a_catalog_error(tmp_path):
    p = tmp_path / "datasets.yaml"
    p.write_bytes(b"datasets: \xff\xfe")
    assert load_catalog_safe(p)[1] is not None


def test_adding_keeps_keys_this_app_does_not_know(tmp_path):
    p = tmp_path / "datasets.yaml"
    p.write_text("team: vision\ndatasets:\n- name: a\n  repo: o/a\n  owner_note: keep me\nmodels: []\n")
    add_dataset(p, DatasetEntry(name="b", repo="o/b"))
    data = yaml.safe_load(p.read_text())
    assert data["team"] == "vision"
    assert data["datasets"][0]["owner_note"] == "keep me"
    assert data["datasets"][1] == {"name": "b", "repo": "o/b", "revision": "main"}


def test_simultaneous_adds_all_survive(tmp_path):
    p = tmp_path / "datasets.yaml"
    start = threading.Barrier(20)

    def add(i):
        start.wait()
        add_dataset(p, DatasetEntry(name=f"n{i}", repo="o/x"))
    threads = [threading.Thread(target=add, args=(i,)) for i in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert {d.name for d in load_catalog(p).datasets} == {f"n{i}" for i in range(20)}


@pytest.mark.parametrize("pasted, repo", [
    ("https://huggingface.co/datasets/mav/pose-people", "mav/pose-people"),
    ("https://huggingface.co/datasets/mav/pose-people/tree/main/images?x=1", "mav/pose-people"),
    ("huggingface.co/datasets/mav/pose.v1/", "mav/pose.v1"),
    ("http://www.hf.co/mav/pose", "mav/pose"),
    ("  mav/pose ", "mav/pose"),
    ("", None),
    (None, None),
])
def test_a_pasted_address_becomes_owner_and_name(pasted, repo):
    assert strip_hub_url(pasted) == repo
    assert repo is None or is_repo_id(repo)


@pytest.mark.parametrize("bad", [
    "pose", "https://github.com/a/b", "https://huggingface.co/datasets/squad",
    "https://huggingface.co/spaces/a/b", "a/b/c", "a b/c", "../b", "a/..", "datasets/squad",
])
def test_anything_else_is_not_a_repo(bad):
    assert not is_repo_id(strip_hub_url(bad))


def test_an_address_already_in_the_file_is_understood(tmp_path):
    p = tmp_path / "datasets.yaml"
    p.write_text("datasets:\n- name: a\n  repo: https://huggingface.co/datasets/o/a\n")
    assert load_catalog(p).datasets[0].repo == "o/a"
