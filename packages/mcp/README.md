# @herita/mcp

Local, read-only, single-user MCP (Model Context Protocol) server for querying **herita** archives offline over stdio.

## Installation

```bash
npm install -g @herita/mcp
# or run directly
npx @herita/mcp /path/to/archive.zip
```

Requires Node.js >= 22.18.0.

## MCP Client Configuration Example

```json
{
  "mcpServers": {
    "herita": {
      "command": "npx",
      "args": ["-y", "@herita/mcp", "/path/to/archive.zip"]
    }
  }
}
```

## Documentation

See the [herita repository](https://github.com/local-bias/herita) for full documentation.

## License

MIT
