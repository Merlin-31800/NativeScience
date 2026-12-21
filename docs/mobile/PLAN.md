# Mobile remote control

Status: code implemented and locally validated; production and physical-device acceptance remain outstanding. See EVIDENCE.md.

## Contract

Email accounts discover owned computers. A computer must explicitly authorize each
phone before it can read sessions or execute commands. First-use comparison codes
bind device signing keys. Both peers pin the other's public key. The relay never
receives provider credentials, project files, or decrypted conversation content.

Desktop IPC and remote requests use the same AgentHostClient. Only locally exposed
workspaces are accessible. Remote methods are an explicit allowlist; global abort,
configuration access, arbitrary paths and arbitrary Host methods are forbidden.

Remote sends have durable idempotency keys. Busy sessions reject different sends.
Approvals are resolved once and published to both clients. Snapshot subscription
uses a barrier; coalesced Host sequence numbers need not be consecutive.

Phones may disconnect without aborting work. Closing an enabled desktop window
keeps the tray/Host alive; explicit exit shuts down normally. Sleep and shutdown
make the computer unavailable. Expired/revoked identities fail closed.

## Delivery order

1. Shared remote contract, Host idempotency and snapshot boundary; regression tests.
2. Account/device service and authenticated Paseo relay ingress; deployment files.
3. Desktop remote service, safe credentials, device trust UI and tray lifecycle.
4. Expo native client with auth, discovery, trust, sessions, chat and reconnect.
5. Integration/security tests, desktop/mobile typechecks/build, evidence and handoff.

## Acceptance

Verify cross-account denial, pending/revoked device denial, unauthorized workspace
denial, duplicate submission, stale approval, snapshot/delta ordering, host epoch
changes, reconnect, and running work surviving client disconnect. Exercise real
PostgreSQL, SMTP, encrypted relay and iOS/Android devices before public release.
Deployment/SMTP/signing credentials are environment inputs, never committed.

Roll back by disabling remote access and stopping the separately deployed control
service. Existing desktop sessions and local execution remain usable.
