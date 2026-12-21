from nexus_browser_service.__main__ import _is_daemon_invocation


def test_daemon_route_accepts_browser_harness_module_form():
    assert _is_daemon_invocation(["-m", "browser_harness.daemon"])


def test_daemon_route_ignores_normal_commands():
    assert not _is_daemon_invocation(["serve"])
    assert not _is_daemon_invocation(["version"])
    assert not _is_daemon_invocation(["-m", "something.else"])
    assert not _is_daemon_invocation([])
