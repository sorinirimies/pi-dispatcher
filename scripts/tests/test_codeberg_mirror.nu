#!/usr/bin/env nu
# Tests for scripts/ci/codeberg_mirror.nu

use std/assert
use runner.nu *
use ../ci/codeberg_mirror.nu [remote_url, auth_header, push_args]

def "test codeberg_mirror: the remote is the same owner and repo on codeberg" [] {
    assert equal (remote_url "o" "r") "https://codeberg.org/o/r.git"
}

def "test codeberg_mirror: the token is sent as basic auth" [] {
    assert equal (auth_header "o" "t") "Authorization: Basic bzp0"
}

def "test codeberg_mirror: pushes main fast-forward and the tags, never a force" [] {
    let a = push_args "https://x/o/r.git" "H: v" "main"
    assert equal $a ["-c" "http.extraheader=H: v" "push" "https://x/o/r.git" "refs/heads/main:refs/heads/main" "--tags"]
    assert not ($a | any {|x| $x in ["--force" "-f" "--mirror"] })
}

def main [] { run-tests }
