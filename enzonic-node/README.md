# Enzonic Node.js adapter for argxyz

This is a separate Node.js-hosting adapter based on the existing \`argxhp.sh\`.
The original VPS shell installer is not modified.

## Runtime requirements

- Node.js 18.17 or newer
- Linux x64 or arm64
- Outbound HTTPS access to GitHub release downloads
- Permission to execute downloaded user-space binaries
- Permission to run persistent child processes
- A writable application data directory

The app downloads Xray-core and cloudflared into \`DATA_DIR\` (default:
\`~/.vless-argo\`) on first start. Xray listens only on loopback. Node.js
manages both child processes and exposes a small health endpoint on the
platform-provided \`PORT\`.

## Environment variables

Required:

| Variable | Description |
| --- | --- |
| \`UUID\` | VLESS client UUID |
| \`TUNNEL_TOKEN\` | Cloudflare named Tunnel token |
| \`ARGO_DOMAIN\` | Public hostname, e.g. \`node.example.com\` |
| \`IN_PATH\` | Random XHTTP path segment |
| \`PAD_HEADER\` | XHTTP padding header name |
| \`PAD_KEY\` | XHTTP padding key |

Optional:

| Variable | Default | Description |
| --- | --- | --- |
| \`XRAY_PORT\` | \`18080\` | Local Xray listener port |
| \`PORT\` | \`3000\` | Node.js health server port; usually supplied by host |
| \`DATA_DIR\` | \`~/.vless-argo\` | Writable persistent directory |
| \`XRAY_LOGLEVEL\` | \`warning\` | Xray log level |
| \`TUNNEL_PROTOCOL\` | \`http2\` | cloudflared transport protocol |

Do not commit real UUIDs or Tunnel tokens to Git. Enter them in the hosting
provider's environment-variable/secret settings.

## Start command

\`\`\`sh
npm install
npm start
\`\`\`

## Cloudflare Tunnel configuration

Create a named Tunnel and add a Public Hostname for \`ARGO_DOMAIN\`.
Set its service type to HTTP and service URL to:

\`\`\`
http://127.0.0.1:18080
\`\`\`

If you change \`XRAY_PORT\`, use that same port in the Cloudflare service URL.
The hostname must be proxied through Cloudflare. TLS is terminated at the
Cloudflare edge; cloudflared carries the connection to the local Xray HTTP
listener through the encrypted Tunnel.

## Health check

The app responds on \`/health\` with JSON status for the Xray and cloudflared
child processes. A healthy HTTP response only confirms that both child
processes are alive; it does not prove the Tunnel hostname or VLESS client
connectivity works.

## Important hosting limitations

This adapter cannot bypass host restrictions. Deployment will fail if the
provider blocks downloaded executable binaries, child processes, outbound
connections, or persistent processes. The provider may also suspend free
instances or require periodic renewal.

The original shell script's padding options are preserved. Confirm that the
Xray version and client version in use both support these XHTTP padding
options before relying on the generated share link.
