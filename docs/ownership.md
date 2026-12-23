# Ownership map

- core/protocol: wire envelope, version negotiation and errors
- core/events: aggregates, state transitions, replay and snapshots
- core/capabilities: scopes, leases, revocation and path rules
- server/auth: device identity, pairing, token scopes and revocation
- server/control: session and run lifecycle, approvals, leases and the control stream
- server/execution: bridges scheduled runs to provider execution
- server/adapters: provider implementations and mock adapters
- server/http: REST, server-sent events and Web Workbench assets
- server/migration: optional read-only legacy database import and verification
- server/storage: event store, read models and migrations
- server/scheduler: runs, approvals, cancellation and recovery
- runner/*: execution adapters and fault injection
- clients/*: CLI, web and desktop projections
- compat/*: legacy protocol translation only
- deploy/*: host integration and compatibility assets
- security/*: publication, network, chaos and release checks

Changes crossing these boundaries require contract tests and an updated architecture note.
