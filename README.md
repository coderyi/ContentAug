# ContentAug

[中文](./README_zh.md) | English


## Installation

Requires [Node.js](https://nodejs.org/) **18+**.

```bash
git clone https://github.com/coderyi/ContentAug.git
cd ContentAug
npm install && npm run build
```

## Quick start

```bash
contentaug init                    # Create ~/.contentaug/profiles.json
contentaug add "https://example.com/docs"
contentaug add-repo "https://github.com/owner/repo"   # Defaults: README.md, docs/; override with --paths
contentaug status
contentaug serve
```

## MCP integration

```json
{
  "mcpServers": {
    "contentaug": {
      "command": "contentaug",
      "args": ["serve"],
      "env": {}
    }
  }
}
```

If `contentaug` is not installed globally, set `command` to `node` and `args` to `["/absolute/path/to/this/repo/dist/cli.js", "serve"]`. See each client’s documentation for the exact config file location.

## CLI commands

| Command | Description |
|--------|-------------|
| `init [id]`, `init --all` | Fetch per configuration and rebuild the index |
| `use <id>` / `profiles` | Switch / list profiles |
| `status [id]` / `validate` | Status / validate configuration |
| `add <url>` / `add-repo <repo>` | Add a web page; repos accept GitHub HTTPS URLs (also `owner/repo`); `--paths`, `--profile` |
| `serve` | Run the MCP server |

## MCP tools

- `search_docs` (`query`)
- `switch_profile`
- `list_profiles`
- `add_document`

## License

[MIT](./LICENSE)
