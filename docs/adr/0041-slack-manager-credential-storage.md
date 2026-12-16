# 0041: Slack manager credential storage

**Status:** Superseded by [0042](0042-slack-manager-profile-storage.md). Originally superseded only the memory-only manager token decision in [0040](0040-slack-provisioning-and-reception.md).

## Context

Requiring the operator to copy a privileged OAuth token for every management action adds repeated handling and prevents reuse after restart. A process cache cannot solve that. The private profile registry is file-backed, not an encrypted credential store.

## Decision

Save the verified manager user token in the operator’s native OS vault, scoped to the resolved Pi profile directory and Slack workspace. Retrieve it for privileged operations and revalidate the workspace, operator and scopes. Allow explicit replacement and forgetting. Keep manager identity and recovery metadata in the registry, not the manager token.

Use macOS Keychain, Windows Credential Manager or Linux Secret Service. Require Secret Service explicitly rather than allowing a transient Linux kernel keyring. Fail closed if vault access fails; do not fall back to a file, application-managed encryption or per-action token entry.

## Consequences

Management can resume across launches but requires a working native binding and accessible vault. Headless sessions may lack an unlock path. Forgetting the credential does not revoke it in Slack. Removing profile files does not delete the vault entry. Child bots still use independent file-backed credentials and need no vault access to communicate. Provisioning recovery, approvals and reception remain as decided in 0040.

## Evidence

[Native binding and Linux store selection](https://github.com/Brooooooklyn/keyring-node/) · [Secret Service locking and unlocking](https://specifications.freedesktop.org/secret-service/latest/unlocking.html) · [Operator guidance](../slack.md#manager-credential-storage)
