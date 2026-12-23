import socket

import pytest

import preflight
from preflight import is_taken, read_setting, split_port


@pytest.mark.parametrize("line, value", [
    ("APP_PORT=8090", "8090"),
    ('APP_PORT="8090"', "8090"),
    ("APP_PORT='8090' # web", "8090"),
    ("APP_PORT=8090 # web", "8090"),
    ("export APP_PORT = 8090", "8090"),
    ("APP_PORT=1\nAPP_PORT=8090", "8090"),
    ("APP_PORT=", ""),
    ("#APP_PORT=8090", None),
    ("MY_APP_PORT=8090", None),
])
def test_reads_the_setting_like_compose(line, value):
    assert read_setting(line, "APP_PORT") == value


def test_splits_an_address_from_the_port():
    assert split_port("8080") == (None, 8080)
    assert split_port("127.0.0.1:8080") == ("127.0.0.1", 8080)
    for bad in ("web", "", "0", "70000", "8080-8090"):
        with pytest.raises(ValueError):
            split_port(bad)


@pytest.mark.parametrize("address", ["127.0.0.1", "0.0.0.0"])
def test_sees_any_listener(address):
    with socket.socket() as s:
        s.bind((address, 0))
        port = s.getsockname()[1]
        s.listen()
        assert is_taken(port) is True
    assert is_taken(port) is False


@pytest.fixture()
def busy(monkeypatch):
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        s.listen()
        monkeypatch.setenv("APP_PORT", str(s.getsockname()[1]))
        yield s.getsockname()[1]


def test_a_busy_port_fails(busy, monkeypatch):
    monkeypatch.setattr(preflight, "published_by_this_app", lambda: "")
    assert preflight.main() == 1


def test_this_app_already_running_is_fine(busy, monkeypatch):
    monkeypatch.setattr(preflight, "published_by_this_app", lambda: f"0.0.0.0:{busy}\n")
    assert preflight.main() == 0


def test_a_bad_value_is_an_error_and_not_the_default(monkeypatch):
    monkeypatch.setenv("APP_PORT", "web")
    assert preflight.main() == 1
