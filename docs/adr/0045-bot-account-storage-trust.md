# 0045: Operator-managed bot account storage permissions

**Status:** Accepted. Amends the storage-trust parts of [0038](0038-telegram-identity-policy-and-ownership.md), [0039](0039-discord-authority-and-transport.md), [0040](0040-slack-provisioning-and-reception.md) and [0042](0042-slack-manager-profile-storage.md); their identity, ownership, authorization and reception decisions are unchanged.

## Decision

The shared bot registry (`extensions/core/bot-ownership.ts`, used by Telegram, Discord and Slack) no longer admits or rejects existing base, provider or credential entries by owner UID or permission mode. Directory and file creation still requests owner-only modes (0700/0600); real-directory/regular-file, no-follow, hard-link and inode checks, synchronization and atomic claims are unchanged, and actual I/O failures still fail closed.

## Consequences

Profile access is operator-managed: anyone the operator's profile permissions allow can read or replace these plaintext credentials, so operators must isolate the profile and its copies themselves ([deployment responsibilities](../behavior.md#deployment-responsibilities)). Broad modes (for example a `0777` agent directory over a `0777` base) are no longer a mode/UID rejection reason. No compatibility is claimed for DSM or other mounts.
