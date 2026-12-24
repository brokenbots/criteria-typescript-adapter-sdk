# @brokenbots/criteria-typescript-adapter-sdk

TypeScript SDK for building Criteria adapter plugins. This SDK enables you to write out-of-process adapter plugins for the Criteria workflow engine using TypeScript, with Bun compilation for native binary distribution via OCI.

## Features

- **TypeScript-native** - Full type safety and IDE support
- **Simple API** - `serve()` function for quick adapters
- **Full control** - `serveRemote()` for adapters that dial out to the host's remote shim
- **Bun compilation** - Single binary output for OCI distribution
- **Multi-arch** - Linux x86_64, Linux ARM64, macOS ARM64
- **gRPC transport** - Compatible with HashiCorp go-plugin

## Installing the published package

Releases are published on every `v*` tag:

- **GitHub Packages** (`npm.pkg.github.com`) — always on, no configuration
  needed beyond registry auth. Point the `@brokenbots` scope at GitHub's
  registry and authenticate with a token that has `read:packages`. Add to
  your project's `.npmrc`:

  ```ini
  @brokenbots:registry=https://npm.pkg.github.com
  //npm.pkg.github.com/:_authToken=${GITHUB_TOKEN}
  ```

  then `npm install @brokenbots/criteria-typescript-adapter-sdk`.

- **npmjs.org** — disabled by default; only published when the repository
  variable `PUBLISH_NPMJS` is set to `true` (npm OIDC trusted publishing,
  see `.github/workflows/publish.yml`). When enabled, installation is just:

  ```bash
  npm install @brokenbots/criteria-typescript-adapter-sdk
  ```

The package version always matches its git tag — it is stamped in at release time
(see `.github/workflows/publish.yml`), so `package.json` in the repo carries a
`0.0.0` placeholder.

## Requirements

- Bun 1.2.0+ (for compilation)
- Node.js 20+ (for development)
- Make (optional, for convenience targets)

## Quick Start with Make

Building an adapter needs Bun (compilation target). The Makefile builds the SDK,
then compiles the adapter in `examples/$(ADAPTER_NAME)`:

```bash
# Show all targets
make help

# Build and install the adapter under examples/my-adapter
make ADAPTER_NAME=my-adapter install

# Uninstall it again, remove build artifacts
make uninstall
make clean
```

## Manual Installation

### 1. Install Dependencies

```bash
# With Bun (recommended)
bun install

# Or with npm
npm install
```

### 2. Build an Adapter

```bash
# Build the SDK first
bun run build

# Compile your adapter to a native binary
cd path/to/your/adapter
bun build --compile --target=bun-linux-x64 index.ts --outfile criteria-adapter-my-adapter
```

### 3. Install to Criteria

```bash
mkdir -p ~/.criteria/plugins
cp criteria-adapter-my-adapter ~/.criteria/plugins/
chmod +x ~/.criteria/plugins/criteria-adapter-my-adapter
```

## Usage in Workflows

```hcl
step "analyze" {
  adapter = "my-adapter"

  agent {
    config {
      model = "gpt-4o"
      max_turns = 10
    }
  }
  
  input {
    prompt = "Review this code for security issues"
  }
  
  outcome "clean" { transition_to = "done" }
  outcome "issues_found" { transition_to = "review" }
  outcome "failure" { transition_to = "failed" }
}
```

Run the workflow:
```bash
criteria apply workflow.hcl
```

## Make Targets

| Target | Description |
|--------|-------------|
| `make` or `make help` | Show help (default target) |
| `make build` | Build the SDK and the adapter in `examples/$(ADAPTER_NAME)` |
| `make install` | `build`, then install to `~/.criteria/plugins/` |
| `make uninstall` | Remove the installed adapter |
| `make clean` | Remove `dist/` and compiled example binaries |
| `make test` | Run tests |
| `make lint` | Run linter |
| `make proto` | Regenerate proto bindings (requires `buf`) |
| `make dev-setup` | Install Bun (if missing) and project dependencies |

`ADAPTER_NAME` is required for `build`/`install` and must name a directory
under `examples/` containing an `index.ts`.

## Examples

The only bundled example is
[`examples/remote/`](examples/remote/) — copy-pasteable Kubernetes
`Deployment`, `docker-compose`, and `systemd` manifests for running `serveRemote`
adapters. See [Running as a remote adapter](#running-as-a-remote-adapter).

## API Reference

### `serve(config)`

Serve an adapter that is launched locally by the Criteria host (go-plugin).

```typescript
import { serve } from '@brokenbots/criteria-typescript-adapter-sdk';

serve({
  name: 'my-adapter',
  version: '1.0.0',
  description: 'Does useful things',

  async execute(req, helpers) {
    await helpers.log.stdout('Processing...\n');

    // Validate then finalize an outcome declared in the workflow step.
    await helpers.outcomes.finalize('success', { reason: 'done' });
  },
});
```

Optional handler hooks beyond `execute` are `openSession`, `snapshot`,
`restore` and `closeSession` (session lifecycle).

### `helpers`

Handlers receive a helpers object with:

| Helper | Methods |
|--------|---------|
| `log` | `stdout(chunk)`, `stderr(chunk)`, `adapterEvent(kind, data?)` |
| `outcomes` | `validate(outcome)`, `finalize(outcome, opts?)` |
| `session` | `get(key)`, `set(key, value)` — cross-step key-value store |
| `secrets` | `get(name)` |
| `permission` | `request({ tool, args? })` |
| `tools` | `callAdapterTool({ target, args? }, opts?)` — call another adapter's tool (CRI-152) |

### Testing your adapter

A `TestHost` harness ships under the `./testing` subpath export; it runs an
adapter in-process or as a subprocess and mirrors the real host:

```typescript
import { TestHost } from '@brokenbots/criteria-typescript-adapter-sdk/testing';

const host = new TestHost({
  config: {
    name: 'my-adapter',
    version: '1.0.0',
    description: 'test',
    async execute(req, helpers) {
      await helpers.outcomes.finalize('success');
    },
  },
});
await host.openSession({ config: {}, secrets: {} });
const result = await host.execute({ stepName: 's1', input: {}, allowedOutcomes: ['success'] });
// result.outcome === 'success'
```

## Running as a remote adapter

By default an adapter is launched locally by the Criteria host. An adapter can
instead run anywhere (Kubernetes, ECS, a VM, a systemd unit) and *dial out* to
the host's `remote` environment shim. From your code this is a one-function
change — `serveRemote(config, options)` instead of `serve(config)`; every
handler behaves identically.

```typescript
import { serveRemote } from '@brokenbots/criteria-typescript-adapter-sdk';

serveRemote(
  {
    name: 'my-adapter',
    version: '1.0.0',
    description: 'Does useful things',
    async execute(req, helpers) {
      await helpers.outcomes.finalize('success');
    },
  },
  {
    // Host bind address of the workflow's `remote` environment.
    host: 'criteria.example.com:7778',
    // mTLS material — PEM contents or file paths are both accepted.
    mtls: {
      client_cert: process.env.CRITERIA_REMOTE_TLS_CERT!,
      client_key: process.env.CRITERIA_REMOTE_TLS_KEY!,
      ca_bundle: process.env.CRITERIA_REMOTE_CA!,
    },
    // Optional bearer token the host requires on connect.
    accept_token: process.env.CRITERIA_REMOTE_TOKEN,
    // The host verifies this digest against its lockfile entry.
    identity: { digest: process.env.CRITERIA_REMOTE_DIGEST! },
    // Reconnect with backoff when the host connection drops (the default).
    reconnect: true,
  },
);
```

How it works: the SDK opens an mTLS connection to the host, sends a single
newline-terminated identity frame (`{ name, version, digest, token }`), then
serves the gRPC `AdapterService` over the held connection. The host shim bridges
that connection to a local socket and consumes it as if the adapter were local.

`serveRemote` still supports `--emit-manifest`, so the same binary works in your
build/publish pipeline unchanged. The OCI artifact is identical; only the
container entrypoint / launcher script decides whether to call `serve` or
`serveRemote`.

**Deployment examples** — copy-pasteable Kubernetes `Deployment`,
`docker-compose`, and `systemd` manifests live under
[`examples/remote/`](examples/remote/). Adapter launch and network reachability
(VPN, Tailscale, ngrok, a public address) are the operator's responsibility;
Criteria does not start or tunnel to remote adapters.

## Project Structure

```
├── Makefile                      # Build and install targets
├── src/
│   ├── index.ts                  # SDK entry point (re-exports src/plugin)
│   ├── plugin/                   # Core plugin SDK (serve, serveRemote, gRPC server, tool calls)
│   ├── proto/                    # Generated proto artifacts
│   │   └── criteria/v2/          # TypeScript bindings + protobufjs JSON descriptor (runtime-loaded via protoLoader)
│   ├── testing/                  # TestHost harness (./testing subpath export)
│   └── version.ts                # Generated SDK_VERSION constant
├── examples/
│   └── remote/                   # Remote adapter deployment manifests
├── proto/
│   └── criteria/v2/              # Source .proto files + Go bindings; input for gen-proto-json.mjs
├── tests/                        # Unit, integration and conformance tests
└── scripts/                      # gen-version.ts, gen-proto-json.mjs
```

## Development

```bash
# Install dependencies
bun install

# Build SDK
bun run build

# Run tests
bun test

# Generate proto bindings
bun run proto:generate
```

## License

MIT

## Security & dependencies

See [SECURITY.md](SECURITY.md) and [docs/dependency-policy.md](docs/dependency-policy.md).
Reproduce the CI security checks locally:

```bash
bun run vuln-scan      # osv-scanner — blocking known-vulnerability gate (reads bun.lock)
bun run deps:outdated  # bun outdated — freshness report
```
