# 0045: Bot account storage trust on Unix profiles

**Status:** Accepted in its narrow form. Amends the storage-trust parts of [0038](0038-telegram-identity-policy-and-ownership.md), [0039](0039-discord-authority-and-transport.md), [0040](0040-slack-provisioning-and-reception.md) and [0042](0042-slack-manager-profile-storage.md); their identity, ownership, authorization and reception decisions are unchanged. The exposed-pair layout described below is **not** accepted.

## Context

All three native providers share one protected registry implementation (`extensions/core/bot-ownership.ts`): real `pi-bots/` base and per-provider directories under the agent directory, owner-private provider directories and files, ownership and type checks, and no-follow handling of managed entries. Some operator profile layouts (for example a private custom profile whose base directory carries group/other write bits, `0022`) were rejected wholesale even though the provider directories inside stayed owner-private. Broadening the base check indiscriminately would also admit the exposed pair — a group/other-readable agent directory over a group/other-writable base (for example `0755` agent + `0777` base, or `0777`/`0777`) — where other local users can traverse, replace or plant entries.

## Decision

- **Accepted layout (narrow exception, exceptional path only):** an owned base with `0022` bits is accepted only when the containing agent directory is a real directory owned by the effective user and denies group/other (`0077` clear), checked only on that exceptional path. The private owned parent is what confines the broad base; without it the base is `exposed-base` and is rejected before any provider directory is created.
- **Provider storage stays owner-private:** the per-provider directory rejects any `0077` bit (`exposed-provider`) and files keep their existing owner-only checks, on every path, for Telegram, Discord and Slack alike. The exception never widenes provider directories or files.
- **Rejected layouts:** the exposed pair — including `0755` agent + `0777` base and `0777` agent + `0777` base — stays rejected. Wrong-type managed entries (regular files, symlinks in the base/provider positions) stay rejected as `wrong-type`; managed base/provider links are never resolved. Ownership is checked against the effective UID, and real-directory/no-follow checks are unchanged on non-Windows platforms. The Windows contract is unchanged ([platform requirements](../behavior.md#platform-requirements)); this decision adds no POSIX checks there.
- **Trusted alias, narrowly:** only the agent directory itself may be an operator-chosen profile alias. On new-base creation its real target is resolved for the parent-directory flush, and it is followed (`stat`) for the private-parent check. The final entries under it are still opened without following managed links, so an alias cannot smuggle in a linked base or provider directory.
- **Durability and enumeration:** base/provider creation, writes and deletions flush the containing directory; a flush failure after new-base creation is reported as `flush`, never swallowed as an already-existing error. A failure after a write/delete has already published (`may-changed`) is reported as "may have changed; inspect before retrying" rather than as a clean failure, so recovery starts from inspection, not blind retry. Pre-publication failures map to fixed, safe reasons (access, read-only, no-space, wrong-type, unavailable). Listing accounts goes through the shared registry enumeration: unreadable storage throws a safe storage error and is never reported as "no accounts"; a read-only absence creates nothing and lists nothing. Storage errors carry only a closed reason and a fixed message — never raw filesystem text, paths, errno values or file contents.

## Consequences

- Operators running the accepted layout (private owned agent directory over an owned broad base) are unblocked; operators whose agent directory itself is group/other-accessible must make the profile private or move it to a private local volume. Remediation is the operator's, guided by the safe storage messages ([bot account storage](../behavior.md#bot-account-storage)); Pi Bots does not chmod, relocate or repair profile trees.
- Same-user processes are still not isolated by permissions, and private permissions are not encryption: operators still own profile isolation, encryption at rest and protection of backups and copies ([deployment responsibilities](../behavior.md#deployment-responsibilities)).
- Exposed layouts and broad layouts only a permissive mount can express remain unsupported and rejected. No compatibility is claimed for DSM or other mounts for any layout this rule rejects, including `0777`/`0777`.
- Cross-provider parity is structural: Telegram, Discord and Slack share `BotRegistry`, so the exception, the rejections and the enumeration/durability rules apply identically; no provider gets a bespoke storage policy.

## Evidence

[Bot account storage](../behavior.md#bot-account-storage) · [Platform requirements](../behavior.md#platform-requirements) · [Deployment responsibilities](../behavior.md#deployment-responsibilities)
