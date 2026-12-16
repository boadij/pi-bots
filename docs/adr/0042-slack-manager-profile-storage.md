# 0042: Slack manager profile storage

**Status:** Accepted. Supersedes [0041](0041-slack-manager-credential-storage.md). All decisions in [0040](0040-slack-provisioning-and-reception.md) other than manager credential storage remain in effect.

## Context

The native vault introduced a platform dependency and required access to an unlocked credential service, including on headless hosts. The existing private Pi profile already holds bot credentials and recovery data that operators must protect. Slack specifies protection requirements, not a particular vault.

## Decision

Use the existing protected profile registry for the manager user token. Keep it separate from child bot credentials. Reuse it across sessions and restarts, rechecking workspace, operator and scopes before privileged actions. Support replacement and forgetting without changing bot assignments or runtime credentials. Do not depend on an OS vault or introduce application-managed encryption.

## Consequences

Pi Bots does not encrypt the token. File permissions alone do not satisfy Slack’s encryption requirement. Operators must provide encryption at rest and access controls for the profile and all copies, including backups. Pi Bots neither verifies nor guarantees compliance.

Earlier OS vault entries are not read, copied or deleted. Operators re-enter the token through setup or replacement and manage old entries externally. Forgetting the profile credential does not revoke Slack authority or stop existing bots.

## Evidence

[Slack’s Add to Slack security requirements](https://docs.slack.dev/app-management/add-to-slack/security/) · [Operator guidance](../slack.md#manager-credential-storage)
