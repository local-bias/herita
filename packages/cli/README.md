# @herita/cli

Offline CLI tool for inspecting, verifying (SHA-256), querying, migrating, and re-exporting **herita** archives.

## Installation

```bash
npm install -g @herita/cli
# or run directly
npx @herita/cli --help
```

Requires Node.js >= 22.18.0.

## Usage

```bash
herita sample --out ./sample.zip
herita inspect ./sample.zip
herita verify ./sample.zip
herita query ./sample.zip --collection 案件管理 --search 佐藤
herita export ./sample.zip --collection 案件管理 --format csv --out ./projects.csv
herita migrate ./legacy.zip --out ./migrated.zip
```

## Documentation

See the [herita repository](https://github.com/local-bias/herita) for full documentation.

## License

MIT
