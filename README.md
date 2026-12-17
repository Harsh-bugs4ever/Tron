# Tron

**Point it at any repo. On the first night it learns the repo and makes it safe for agents to work in. Every night after that it finds security issues, raises bugs, and fixes them. Nothing merges unless SonarQube passes it.**

> 🚧 Work in progress, built during the hackathon (Dec 17 to 23, 2026). Nothing below is built yet. This is the plan.

## How it will work

Tron is a team of [Omega](https://github.com/future-agi/omega) agents that hand code changes to [Tirion](https://tirioncode.com) and only merge what passes the [SonarQube Cloud](https://sonarcloud.io) quality gate.

**First night: onboarding**
- **Surveyor** works out how to build, test and lint the repo, and runs those commands to confirm they work.
- **Cartographer** writes an `AGENTS.md` that describes the architecture, conventions and no-go zones, and opens it as a PR.
- **Guardrails** writes `tron.policy.json`, which says what Tron may fix on its own and what goes to a human.

**Every night after: the night shift**
- **Scanner** pulls vulnerabilities and security hotspots from SonarQube.
- **Triage** decides whether each finding gets an automatic fix, a GitHub issue, or goes to a human.
- **Fixer** has Tirion make the smallest fix, with a test that proves it.
- **Gatekeeper** opens the PR and waits for CI and the SonarQube gate. **It never merges a failing gate.**
- **Reporter** writes a Morning Report covering what was found, fixed, raised, and what went wrong.

Every step is saved as it happens, so if the process dies it picks up at the same finding and step. Agents never stop to wait for a human: anything they're unsure about goes into the Morning Report.

## Status

- [x] Repo created
- [ ] Research and architecture
- [ ] Scaffold, with CI and the SonarQube gate passing on `main`
- [ ] Tools: SonarQube, GitHub, workspace, Tirion worker, run log
- [ ] The 8 agents
- [ ] Workflow, crash recovery, and a 6h+ unattended run
- [ ] Morning Report and demo

## AI tools used

- **Tirion**: main coding tool, writes the product code
- **Claude Code**: research, design review, testing, docs
