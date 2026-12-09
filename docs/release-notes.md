# Release notes style guide

Write concise, visually appealing, easily scannable, user-facing release notes
that are understandable by beginners and experienced users alike. This guide
applies to curated GitHub release notes, not the automated changelog.

## Structure and language

- Use `## Pi Bots 🤖 vX.Y.Z` as the title.
- Give each meaningful change a `###` heading with one relevant emoji and a
  short, benefit-oriented title.
- Explain what users gain, not how it was implemented.
- Use simple, clear and accessible language.
- Prefer short, practical examples over lengthy explanations.
- Keep paragraphs to one or two sentences.
- Use inline code for commands, bot addresses and configuration values.
- Omit internal implementation details, technical jargon and redundant
  information unless directly relevant to users.
- Avoid unnecessary sections, introductions and summaries.

## GitHub formatting

- Use plain `@username` mentions for GitHub users and plain `#123` references
  for issues and pull requests. Never wrap them in Markdown links or inline
  code; let GitHub resolve them natively.
- Format bot addressing examples as inline code to distinguish them from
  actual GitHub mentions.
- Use bold text sparingly to emphasize meaningful information.
- Separate release content from attributions with a horizontal divider.

### GitHub alerts

Use native GitHub Markdown alerts where they add meaningful value:

| Alert | Purpose |
| --- | --- |
| `NOTE` | Useful additional information |
| `TIP` | Practical advice or shortcuts |
| `IMPORTANT` | Essential information or required actions |
| `WARNING` | Breaking changes or migration requirements |
| `CAUTION` | Potentially harmful consequences |

Use native syntax, for example:

```markdown
> [!NOTE]
> No additional configuration required.
```

Use alerts sparingly and never purely for decoration.

## Attribution

- Credit the main maintainer as `**Author:** @boadij`.
- Acknowledge external contributors in a dedicated `### ❤️ Thanks` section.
- Mention their GitHub handles and briefly describe their contributions.
- Do not include the main maintainer in the Thanks section.
- Omit the Thanks section when there are no external contributors.
- Verify all attributions against the actual release history.

## Footer

End with a single Markdown link labeled "Full changelog", pointing to the
GitHub comparison between the previous and current release tags.

## Verification and output

- Inspect the actual release changes and relevant PRs before drafting.
- Verify features, examples, compatibility requirements, breaking changes
  and contributor attributions.
- Never invent capabilities, contributions or requirements.
- When drafting in chat, return only the finished release notes inside a
  raw Markdown code block, ready to copy and paste into GitHub.

## Guiding principle

Show what users gain, demonstrate it with practical examples, and remove
everything that does not help them understand the release.

## Reference example

```markdown
## Pi Bots 🤖 v0.7.0

### 🎯 One GitHub account, multiple bots

Address each bot individually:

- `@mybot:manager` Please coordinate this task.
- `@mybot:reviewer` Please review this PR.
- `@mybot:developer` Please fix this issue.

### 🧠 Communication awareness

Bots automatically know their own identity, where they can communicate and how to reply.

> [!NOTE]
> No additional configuration required.

---

**Author:** @boadij

[Full changelog](https://github.com/boadij/pi-bots/compare/v0.6.1...v0.7.0)
```
