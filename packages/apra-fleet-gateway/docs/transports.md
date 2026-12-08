# Transports: how browsers reach the gateway

The gateway's request handling (`src/front.mjs`) is the same whatever carries the traffic. A transport only
delivers requests to it and carries the responses back. Two exist.

| | `listen` | `azure-relay` |
|---|---|---|
| Inbound port on the gateway machine | yes (default `127.0.0.1:8790`) | none: the gateway dials out |
| Typical use | a LAN; or behind your own TLS-terminating reverse proxy | a machine behind a firewall or NAT, reached from the internet |
| TLS | `transport.tls`, or terminated in front | always, by the relay service |
| Published path | `gateway.prefix` (default: the root) | `/<hybrid connection>` |
| Server-sent events | passed through (`sse: pass`) | answered with `204` (`sse: refuse204`, required) |
| Code | `src/transports/listen.mjs` | `src/transports/azure-relay.mjs` |

## listen

A plain Node HTTP (or HTTPS with `transport.tls`) server. It binds `127.0.0.1` unless told otherwise; any other
address requires `transport.public: true` or `--public`, and then the gateway needs `gateway.publicOrigin` (the
origin browsers use, for the CSRF check and the sign-in redirect URI). Without `transport.tls` it logs a
warning that TLS must be terminated in front, and plain `http` on a network origin is refused while the
session cookie is `Secure` (the default).

Requests outside the published prefix get `404`. The prefix is stripped before forwarding and sent to the
supervisor as `X-Forwarded-Prefix`, so the supervisor renders its links under it. Bodies over
`gateway.maxBodyBytes` get `413`, by declared length before reading and otherwise while reading.

Server-sent events (the dashboard's `/events`, the live viewer's `.../live/events`) stream through unbuffered.

## azure-relay (Azure Relay Hybrid Connections)

The gateway is a Hybrid Connections **listener**: it keeps an outbound WebSocket (the control channel) to
`wss://<namespace>/$hc/<hybrid connection>`, and the relay service forwards each HTTP request sent to
`https://<namespace>/<hybrid connection>/...` to it. The hybrid connection has **client authorization off**:
anyone on the internet can send requests, and the gateway is the only gate (see security.md). The listener
authenticates to the relay with an Entra ID token from `az account get-access-token --resource
https://relay.azure.net` (`transport.tokenMode: azcli`, in the `AZURE_CONFIG_DIR` profile; `transport.tenant`
pins the tenant), renewed with a `renewToken` message before it expires.

The listener is written directly against the public protocol description (not the `hyco-*` npm packages,
which buffer responses). What it keeps from live testing:

- **Sockets.** Every WebSocket it opens has a permanent error listener on its underlying socket
  (`guardSocket`), so a reset can only end that connection. The service resets the connection of a rejected
  sender socket some time after answering `410`; without the guard that reset crashed the process. The
  process also ignores stray `ECONNRESET`/`EPIPE` as a last resort.
- **Paths.** The service delivers targets that still carry the hybrid connection name (`/<name>/...`); it is
  stripped.
- **Response delivery.** Small responses go back on the control channel (64 kB limit); large or slow ones
  move to a rendezvous WebSocket. Streamed bodies are sent as fragments of one binary message
  (`framing: fragments`, the default after the live test) or as separate messages (`messages`).
- **Large requests.** Requests over 64 kB arrive on a rendezvous socket; the gateway accepts up to 6 MB
  there and forwards at most `gateway.maxBodyBytes` (5 MB).
- **Service rules.** A response head is sent within 55 s (else `500`); the listener never sends `502` or
  `504` (reserved for the service: mapped to `503` / `500` with `x-relay-error`); header metadata over 32 kB
  is replaced by a `500`.
- **Reconnect.** The control channel reconnects with backoff (0, 1, 2, 5, 10, 30 s); a `1008` close means the
  relay token was rejected.

Sender WebSockets (the relay's "accept" flow) are refused with `404`: a socket would reach the supervisor
without a per-request assertion.

### Why server-sent events are refused over the relay

Azure Relay buffers a relayed HTTP response until it is complete (observed in the live test that preceded
this package). An SSE response never completes, so the browser would wait forever. Over this transport the
gateway therefore answers any request with `Accept: text/event-stream` with `204 No Content` at once, without
contacting the supervisor. Per the EventSource specification a `204` makes `EventSource` stop reconnecting,
and the supervisor's pages fall back to polling their `state` endpoints. The `sse: pass` setting is refused
for this transport.

### Cost and limits

About USD 10 per month per always-connected listener (Standard tier; USD 0.0134 per listener hour) plus data
transfer above the monthly free allowance; check current pricing. One namespace holds many hybrid
connections, so several supervisors share one namespace and pay per connected gateway (see
[setup-azure.md](setup-azure.md), "What it creates, and what it costs"). Anonymous senders can use listener capacity and relay quota.

## A possible future transport: API Gateway WebSocket (NOT implemented)

For deployments with no Azure resources, a transport could be built on Amazon API Gateway. Design sketch only;
nothing here exists.

```
 browser            AWS                                                         gateway machine
 fetch() --HTTPS--> HTTP API /<prefix>/...  --> Lambda: look up the gateway's    outbound WSS to a
        <--------                           <-- connection id, postToConnection  WebSocket API
                                                (request frame), wait for the    ($connect: SigV4 or a
                    DynamoDB: connections,  <-> reply in DynamoDB                Lambda authoriser)
                    replies by request id   <-- Lambda on the reply route <----- reply frames
```

- The gateway keeps an outbound WebSocket to a WebSocket API; `$connect` is authorised with IAM (SigV4) or a
  Lambda authoriser, and a Lambda records the connection id.
- Browsers call an HTTP API whose Lambda forwards each request to the gateway's connection
  (`postToConnection`) and waits for the reply, which a Lambda on the reply route stores by request id.
- Limits to design around (check current quotas): HTTP API integration timeout about 30 s (no long requests
  or streams through it), WebSocket frame 32 KB and message 128 KB (bodies must be chunked), idle timeout 10
  minutes and maximum connection 2 hours (pings and scheduled reconnects), per-message pricing plus Lambda and
  DynamoDB costs.
- Server-sent events would be refused (as over Azure Relay); live updates could use a browser WebSocket to
  the same API.

The front (identity, roles, assertions) would not change: only `src/transports/` gains a module.
