# Security policy

giraffe handles secrets, so security reports get priority over everything else.

## Reporting a vulnerability

Report privately through GitHub's private vulnerability reporting:
https://github.com/elianrichard/giraffe/security/advisories/new

Please do not open a public issue, pull request or discussion for a vulnerability. Never include a real secret in a
report; use a made-up value that shows the problem.

Maintainers: private vulnerability reporting must be turned on in the repository settings (Settings, Code security,
Private vulnerability reporting) before the first public release. Until it is, the link above does not work.

## What to expect

- We acknowledge a report within 14 days.
- We aim to fix issues rated medium or higher within 60 days of the report, and we tell you if we cannot.
- We credit reporters in the advisory unless you ask us not to.
- We publish a GitHub security advisory when a fix is released.

## Supported versions

| Version | Supported |
|---|---|
| Latest 0.x release | Yes |
| Older releases | No |

giraffe is 0.x: a minor release (0.1 to 0.2) may contain breaking changes. Security fixes go into the latest release
only, so please upgrade.

## Scope

In scope: anything that lets a full secret value reach an AI agent through giraffe (MCP output, error text, logs), lets
a web page drive the local UI, lets giraffe write a file outside the project's allowlist, or corrupts a value file.

Out of scope, because they are documented limits rather than bugs: an agent that reads `.env` with its own shell, a
process running as the same OS user, and the other limits in [docs/threat-model.md](docs/threat-model.md). If you find
a way around one of those limits that the threat model does not describe, please report it.
