@AGENTS.md

## Drover

This repository belongs to Drover organization `2347b3a98351bd92d2b64b862b88a74bf0e98e5aeca246f864d75a966497e94d`, app `9056cc58250baa4105a399b46c581fb4c97751b95b2c1babc347d3ced76fe697`.
Use the `drover` MCP connection to verify the app and current permissions. If needed,
authenticate through `/mcp` in Claude Code. Follow the repository's development and PR rules.

For publication and release status, use the `drover-release` skill in
`.claude/skills/drover-release/SKILL.md`. Only create or retry a release when the user
explicitly requests it. For code-only work, suggest publishing afterward but make no
release mutation. Never merge implicitly; OAuth consent is not permission to publish.

Drover owns `.github/workflows/release.yml` and `.drover/release.mjs`. Never edit, replace
or regenerate them, even where other instructions in this repository say to set up release
workflows (for example with `npm run add github-actions`). They are updated from the app's page
in Drover.
