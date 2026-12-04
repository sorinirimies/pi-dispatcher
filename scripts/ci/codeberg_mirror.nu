#!/usr/bin/env nu
# ──────────────────────────────────────────────────────────────────────────────
# Junior — Mirror main and the tags to Codeberg (mirror-codeberg.yml)
# ──────────────────────────────────────────────────────────────────────────────
# Codeberg is a read-only mirror: GitHub is the source of truth, Gitea fast-forwards
# from it, and Codeberg gets main and the tags pushed from here after every push.
# No CI, secrets or releases run on Codeberg.
#
# Fast-forward only: if someone pushed to Codeberg directly the push is rejected and the
# job fails, which is the signal to look. Without CODEBERG_TOKEN the job is a notice, not
# a failure, so the workflow is green until the secret exists.
#
# Usage (in Actions): nu scripts/ci/codeberg_mirror.nu
# Needs: CODEBERG_TOKEN (Codeberg access token, scope write:repository), GITHUB_REPOSITORY
# ──────────────────────────────────────────────────────────────────────────────

export def remote_url [owner: string, repo: string]: nothing -> string {
    $"https://codeberg.org/($owner)/($repo).git"
}

# HTTP basic auth for git: the token is the password.
export def auth_header [owner: string, token: string]: nothing -> string {
    let basic = $"($owner):($token)" | encode base64
    $"Authorization: Basic ($basic)"
}

# Arguments for `git`: main fast-forwarded and every tag, nothing else.
export def push_args [url: string, header: string, branch: string]: nothing -> list<string> {
    ["-c" $"http.extraheader=($header)" push $url $"refs/heads/($branch):refs/heads/($branch)" --tags]
}

def main [] {
    let token = $env.CODEBERG_TOKEN? | default ""
    if ($token | is-empty) {
        print "::notice::CODEBERG_TOKEN is not set: nothing mirrored"
        return
    }
    let slug = $env.GITHUB_REPOSITORY | split row "/"
    let header = auth_header $slug.0 $token
    print $"::add-mask::($header | split row ' ' | last)"
    ^git ...(push_args (remote_url $slug.0 $slug.1) $header "main")
}
