# Release procedure

Written after the 2026.9.1 release, which found and closed the gap between
"push to main" and "clients get an update" — read §"Why this exists" below
before changing the pipeline.

## Pipeline

```
push main            → CI (tsc, unit tests, and the image against a real
                        Home Assistant: tinta_agent/integration/) +
                        build.yml → GHCR :dev
                        Never touched by production Hubs.

every build.yml run   build (multiarch, pushed by digest only — untagged)
                        → scan: Trivy per arch (amd64/arm64/armv7) on that
                          exact digest; fails on any CRITICAL with a fix
                          available, prints a table in the job log, and
                          uploads the CRITICAL+HIGH report to Security →
                          Code scanning (one category per arch)
                        → promote: points the tags at the same digest and
                          verifies each one — nothing is rebuilt after the
                          scan. A failed scan publishes nothing.
                        Tags must look like a release: X.Y.Z (stable) or
                        [v]X.Y.Z-beta[.N]; anything else fails the build.
                        Release tags are immutable (repo ruleset): a tag
                        can't be moved or deleted, so a bad release is
                        fixed with a new version, not by retagging.

bump version          package.json and src/agent.ts's AGENT_VERSION
                        (+ CHANGELOG.md entry). Do NOT bump config.yaml's
                        `version:` yet — see "config.yaml is the release
                        switch" below.

tag X.Y.Z-beta         → build.yml builds+pushes GHCR :vX.Y.Z-beta and :beta
                        (channel=beta, since the tag contains "-beta").
                        Does NOT touch :stable, :vX.Y.Z, or the minor-alias
                        tag — no real install can pull this by accident.

verify the RC          Don't trust the manifest alone — pull and RUN each
                        platform and check real content, e.g.:
                          docker run --rm --platform linux/amd64  IMAGE:vX.Y.Z-beta sh -c 'uname -m && cloudflared --version'
                          docker run --rm --platform linux/arm64  IMAGE:vX.Y.Z-beta sh -c 'uname -m && cloudflared --version'
                          docker run --rm --platform linux/arm/v7 IMAGE:vX.Y.Z-beta sh -c 'uname -m && cloudflared --version'
                        (arm64/arm/v7 need QEMU registered on the build
                        host: `docker run --rm --privileged tonistiigi/binfmt --install all`)
                        This is exactly the check that would have caught
                        the 2026.8.1–2026.8.3 bug where every non-amd64
                        build silently shipped amd64 content.
                        Review the scan: the build's "scan (linux/<arch>)"
                        jobs print the CRITICAL table per arch, and Security
                        → Code scanning has the full CRITICAL+HIGH report
                        per arch. HIGHs don't block publishing — decide on
                        each before promoting (e.g. 2026-10-28: go-jose in
                        cloudflared, alert #233, waits for upstream).

promote to stable      tag X.Y.Z (no "v", no -beta — the image tag IS the
                        git tag, and HA pulls IMAGE:<config.yaml version>)
                        on the SAME commit as the verified beta tag.
                        build.yml does NOT rebuild: it takes the published
                        image of the highest [v]X.Y.Z-beta[.N] on that
                        commit, checks that all three platforms carry
                        org.opencontainers.image.revision == the commit,
                        re-scans that digest with today's Trivy DB, then
                        points :X.Y.Z, :X.Y (minor alias) and :stable at it
                        and verifies stable == beta digest. So what ships
                        is byte-for-byte the image you tested.
                        Blocked (nothing published) if: no beta on this
                        commit, the beta image is missing or was built
                        before 2026-10-28 (no revision label), the scan
                        finds a fixable CRITICAL, or :X.Y.Z already exists
                        (published version tags are never moved — re-runs
                        of a finished release stop without changes).
                        Don't promote by hand with `docker buildx imagetools
                        create`: only the workflow's GITHUB_TOKEN
                        (`permissions: packages: write`) publishes tags.

confirm all three tags  docker manifest inspect IMAGE:vX.Y.Z
                        docker manifest inspect IMAGE:X.Y
                        docker manifest inspect IMAGE:stable
                        — all three must report the identical per-platform
                        digests. Record the manifest-list digest
                        (`docker pull` prints it as "Digest: sha256:...")
                        as the immutable reference for this release.
```

## config.yaml is the release switch

Home Assistant's add-on store reads `tinta_agent/config.yaml` straight from
`main` of this repo. The moment `version:` there changes, **every client's
HA shows "update available"** and pulls `IMAGE:<that version>`. If that
image tag doesn't exist yet, the update fails for everyone ("An unknown
error occurred with app …_tinta_agent").

That happened on 2026-10-09: 2026.10.0 was bumped in config.yaml together
with the code while only `v2026.10.0-beta` had been built. So:

1. Code + package.json/agent.ts version + CHANGELOG → main, tag the beta.
2. Verify the beta image.
3. Tag `X.Y.Z` (stable) and wait for build.yml to finish.
4. Only then bump `config.yaml` `version:` to `X.Y.Z` on main. From that
   moment every hub is offered the update, and a hub with **Auto update**
   switched on (add-on page, Info tab) installs it by itself. For a
   one-hub-at-a-time rollout have it switched off on all others first.
5. Only after a real hub ran it, raise the backend's
   `AGENT_LATEST_STABLE_VERSION` (that one pushes updates remotely).

## Why this exists

Before 2026.9.1, "push main → clients update" worked because an older
CI/CD setup built and published a production image on every push to main.
That coupling was removed (correctly — a single unreviewed commit should
never become the production Agent), but nothing documented the new,
correct pipeline, so the first release attempt after the gap (2026.9.1)
had to rediscover it live: a manual `docker buildx imagetools create`
promotion attempt failed with `403 permission_denied` (personal tokens
don't carry `write:packages` for this org's package — only the workflow's
own `GITHUB_TOKEN` does), and the actual stable tags only appeared once
the real `git tag` → CI → GHCR path ran end to end.

## Getting an update to an actual client Hub

**There is no central "push update to client" mechanism, by design** — this
is a Home Assistant Add-on. Home Assistant's own Supervisor is what checks
`config.yaml`'s `version` against what's installed and offers `Update` in
the Hub's own admin UI (`version`, `version_latest`, `update_available` —
these are HA Supervisor concepts, not something Tinta Core computes or
pushes). Publishing a new `:stable` image and a bumped `config.yaml` on
the App Repository is necessary but not sufficient — the client (or Tinta
Lab support, using the existing temporary support-access flow, with the
client's own consent via the toggle) still has to actually click Update on
that specific Hub.

Roll out to one Hub first, verify, then the rest — never all Hubs at once
off one untested release. Suggested first-Hub checklist after an update:

- Agent reports the new version (self-reported `agentVersion`, visible via
  the backend's `AgentSession`/admin Hubs view — no client-side access
  needed to check this one).
- Home Assistant itself stays reachable throughout (the update restarts
  the add-on container, not HA Core, but confirm anyway).
- Agent reconnects to Tinta Core (WS `register` succeeds, heartbeat
  resumes).
- Cloudflare Tunnel comes back up (self-managed since 2026.9.1 — confirm
  the public hub-*.tinta-lab.de URL responds again).
- Support access grant/revoke still works end to end (grant, use, revoke,
  confirm the HA user is actually removed).
- The post-support security audit (new in 2026.9.1) doesn't false-positive
  on a clean session.
- Agent survives a real restart (not just the update's own restart) and
  recovers all of the above without manual intervention.

Only move to the next Hub once all of that holds.
