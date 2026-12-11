# @herita/archive-core

Core runtime for reading, writing, migrating, verifying (SHA-256), querying (SQLite WASM + FTS5), and re-exporting (CSV / JSON) **herita** archives in browsers and Node.js.

## Installation

```bash
npm install @herita/archive-core
```

## Entry Points

- `@herita/archive-core` — Runtime-agnostic browser & Node.js APIs (ZIP/memory archive reader/writer, SQLite query engine, verifier, CSV/JSON exporter, migrator, attachment safety helpers)
- `@herita/archive-core/node` — Node.js filesystem helpers (`openArchiveFromPath`, `NodeZipFileArchiveSource`, `NodeDirectoryArchiveSource`)
- `@herita/archive-core/adapters/kintone` — kintone schema/record/comment/layout/views/query conversion helpers (root re-exports in `@herita/archive-core` are kept as `@deprecated` aliases during 1.x and will be removed in v2.0.0)

## Documentation

See the [herita repository](https://github.com/local-bias/herita) for full documentation.

## License

MIT
