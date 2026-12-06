# Journiful ChatGPT package

- This folder is the source of truth for the OpenAI package: `plugin.json`, `mcp.json`, and `assets/icon.png`.
- Keep URLs, developer identity, OAuth endpoints, and review metadata aligned with the live Journiful app and API. OAuth route changes must match `apps/api/src/mcp/oauth.ts`.
- Keep exactly five positive and three negative review cases in `plugin.json`. The demo recording must show production behavior and contain no credentials.
- Never put reviewer passwords, SMS codes, challenge tokens, or real user data in this folder or its ZIP. Enter reviewer credentials only in OpenAI’s private review-information form; manage the domain challenge token in Railway as documented in `DEPLOYMENT.md`.
- Before uploading, validate both JSON files and build a ZIP containing only `plugin.json`, `mcp.json`, and `assets/icon.png` at the archive root. Check that no secrets or unrelated files are included.
- Re-uploading the ZIP replaces the saved package and resets portal attestations. Recheck metadata, review cases, credentials, and attestations afterward. If deployed MCP behavior or tool annotations change, deploy the API and rescan the saved package.
