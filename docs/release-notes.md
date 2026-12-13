# Release notes style guide

For curated GitHub releases, not the generated changelog. Explain what users gain with concise, accessible, practical examples.

- Title: `## Pi Bots 🤖 vX.Y.Z`.
- One `###` heading with an emoji and benefit-oriented title per meaningful change. Keep paragraphs short; omit implementation detail and unnecessary sections.
- Use plain GitHub `@username` and `#123` references, never manual links or inline code around them. Format bot addresses, commands and configuration values as inline code.
- Use bold and [GitHub alerts](https://docs.github.com/en/get-started/writing-on-github/getting-started-with-writing-and-formatting-on-github/basic-writing-and-formatting-syntax#alerts) sparingly: NOTE for useful context, TIP for advice, IMPORTANT for essential actions, WARNING for breaking changes/migration and CAUTION for potential harm.
- Separate attributions with a horizontal divider. Credit `**Author:** @boadij`; add `### ❤️ Thanks` only for external contributors, with their handles and contributions. Do not repeat the maintainer there.
- End with a single **Full changelog** link comparing the previous and current tags.
- Verify changes, examples, compatibility, migration requirements and attribution against actual release history. Never invent them.
- In chat, return only the finished release notes in a raw Markdown code block.

## Example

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
