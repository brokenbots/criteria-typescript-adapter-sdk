# Contributing to @brokenbots/criteria-typescript-adapter-sdk

## Quick Start

```bash
# Show all available targets
make help

# Build and install the adapter under examples/my-adapter
make ADAPTER_NAME=my-adapter install
```

## Development Setup

### Prerequisites

- Bun 1.2.0+ (for compilation) - https://bun.sh
- Node.js 20+ (for development)
- Make (optional, for convenience)

### Install Dependencies

```bash
# Using Make
make dev-setup

# Or manually
bun install
```

## Project Structure

```
.
├── Makefile            # Build and install targets
├── src/
│   ├── index.ts        # SDK entry point (re-exports src/plugin)
│   ├── plugin/         # Core plugin implementation
│   │   ├── index.ts    # Public API (serve, serveRemote, buildManifest, ...)
│   │   ├── types-v2.ts # TypeScript interfaces (ServeConfig, Helpers, ...)
│   │   ├── handshake.ts    # Magic cookie validation
│   │   ├── server-v2.ts    # gRPC server implementation
│   │   ├── serveRemote.ts  # Remote ("phone-home") serving mode
│   │   └── toolcall.ts     # Adapter tool-call surface (CRI-152)
│   ├── proto/          # Generated proto bindings (src/proto/criteria)
│   ├── testing/        # TestHost harness (./testing subpath export)
│   └── version.ts      # Generated SDK_VERSION constant
├── examples/
│   └── remote/         # Remote adapter deployment manifests
├── tests/              # Unit, integration and conformance tests
└── .github/workflows/  # CI/CD
```

## Proto Generation

The SDK consumes the Criteria adapter proto definitions from the
`criteria-adapter-proto` repository (expected checked out next to this one):

```bash
# Generate TypeScript bindings from ../criteria-adapter-proto/proto
make proto

# Or directly
bun run proto:generate
```

This requires:
- `buf` CLI installed (https://github.com/bufbuild/buf)
- `@bufbuild/protoc-gen-es` and `@connectrpc/protoc-gen-connect-es` packages

## Testing

```bash
# Run all tests
make test

# Run tests in watch mode
bun test --watch

# Run specific test file
bun test src/plugin/handshake.test.ts
```

## Building Examples

```bash
# Build and install an adapter from examples/<name> (needs index.ts)
make ADAPTER_NAME=my-adapter install
```

### Manual Build

```bash
cd examples/my-adapter
bun build --compile index.ts --outfile criteria-adapter-my-adapter
```

## Code Style

- TypeScript strict mode enabled
- Prefer explicit types over `any`
- Use async/await over raw promises
- JSDoc comments on public APIs

## Submitting Changes

1. Fork the repository
2. Create a feature branch
3. Make your changes with tests
4. Ensure `make test` passes
5. Submit a pull request

## Release Process

The version is derived from the git tag — never edit versions in the repo.
`package.json` carries a `0.0.0` placeholder and `.github/workflows/publish.yml`
stamps the real version (and regenerates `src/version.ts`) at release time.

1. Merge to `main`, then tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`
   (or run the workflow manually with a `version` input).
2. The workflow builds and publishes:
   - **GitHub Packages** (npm.pkg.github.com) — always on, via `GITHUB_TOKEN`.
   - **npmjs.org** — disabled by default; publishes only when the repository
     variable `PUBLISH_NPMJS=true` is set, using npm OIDC trusted publishing +
     provenance (see the setup notes in `publish.yml`).
