# Project: node-red-contrib-s7-suite

Node-RED package for Siemens PLC communication with several backends: nodes7, snap7 (node-snap7), s7comm (own client, S7 routing), sinumerik, fetchwrite, webapi, server (Node-RED as an S7 server), sim.

## Test PLC
- IP: 192.168.1.100 (Siemens PLC available for testing)

## Commands
- `npm run build` - TypeScript compile + copy HTML
- `npm test` - Jest with coverage
- `npm run lint` - ESLint

## Architecture
- src/types/ - Type definitions
- src/backend/ - IS7Backend interface, one class per backend, RawAreaBackend (shared by those that move raw bytes), BackendFactory
- src/core/ - ConnectionManager, AddressParser, DataConverter, RateLimiter, Poller, S7comm client/server, S7Memory, Web API client, NCK variables
- src/nodes/ - 6 Node-RED nodes (s7-config, s7-read, s7-write, s7-trigger, s7-browse, s7-control)
- test/ - Jest tests with MockBackend, fake PLCs and traffic captured from real PLCs (test/helpers/captured-s7.ts)
