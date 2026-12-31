# Security Policy

## Reporting a vulnerability

We welcome security reports for Community and Enterprise. **Keep details out of public issues, discussions and pull requests.**

Send your report through GitHub's private form.

1. Sign in to GitHub and open [matchwire/matchwire](https://github.com/matchwire/matchwire).
2. Under **Security and quality**, choose **Report a vulnerability**. Include the edition and version if you know them.

If you can’t open the repository or don’t see the button, keep the details private and check [the manual](https://matchwire.dev/docs#report-a-vulnerability-privately) again for updates.

We aim to acknowledge a report within a few days and will keep you updated on the
fix and disclosure timeline.

## Supported versions

Security fixes target the current `main` branch and the latest published release. We have no long-term support branches. You can report a problem in an older version, but we can’t promise a fix for that version.

## Scope

We accept reports about both the AGPL-3.0-or-later core and the private
Enterprise package. Secret scanning (Betterleaks), SAST (Opengrep and CodeQL),
and dependency/SBOM scanning (Renovate, Syft/Grype) run
in CI — see `docs/decisions/0038`–`0040`.
