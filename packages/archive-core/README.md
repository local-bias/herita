# @herita/archive-core

Core runtime for reading, writing, migrating, verifying (SHA-256), querying (SQLite WASM + FTS5), and re-exporting (CSV / JSON) **herita** archives in browsers and Node.js.

## Installation

```bash
npm install @herita/archive-core
```

## Entry Points

- `@herita/archive-core` — Runtime-agnostic browser & Node.js APIs (ZIP/memory archive reader/writer, SQLite query engine, verifier, CSV/JSON exporter, migrator)
- `@herita/archive-core/node` — Node.js filesystem helpers (`openArchiveFromPath`, `NodeZipFileArchiveSource`, `NodeDirectoryArchiveSource`)

## Documentation

See the [herita repository](https://github.com/local-bias/herita) for full documentation.

## License

MIT
