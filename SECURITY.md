# Security Policy

## Reporting a Vulnerability

Please report security issues by opening a private security advisory on GitHub for `vectrasys/waitfor`.

## Execution Model Notes

- `waitfor` loads local JavaScript profiles (`~/.config/waitfor/profiles/*.js`, `<cwd>/.waitfor/*.js`, or explicit `--profile <path>`) and executes `cmd:` / `--then` commands in your local user environment.
- Only load JS profiles and run shell conditions from trusted local directories or repositories.
- `gh-pr:` delegates to your locally authenticated `gh` CLI and never stores or prints credentials.
