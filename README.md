# node-red-contrib-s7-suite

[![Sponsor](https://img.shields.io/github/sponsors/blanpa?label=Sponsor&logo=githubsponsors&logoColor=white&color=EA4AAA)](https://github.com/sponsors/blanpa)

Node-RED nodes for Siemens PLCs: S7-200 to S7-1500, LOGO!, SIMATIC S5 and SINUMERIK, with a choice of backends.

## Overview

s7-suite is a TypeScript-based Node-RED package for communicating with Siemens S7 PLCs. It supports multiple communication backends and is designed for both production deployments and hardware-free development.

### Highlights

**Multiple backends** — Pick the backend that fits your environment per connection:
- `nodes7` — pure JavaScript, no native compilation required
- `node-snap7` — native Snap7 library, enables advanced features like block listing, SZL reads, and CPU control
- `sim` — built-in simulator generating dynamic values (sine waves, counters, sawtooth signals) for development without a physical PLC
- `s7comm` — our own S7comm client, pure JavaScript, with **S7 routing**: reaches a CPU on MPI or PROFIBUS (or in another Ethernet subnet) through the CPU or CP in front of it, without a gateway box
- `sinumerik` — SINUMERIK 840D sl / 840D powerline / 828D: NC variables (axis positions, part counters, program, overrides) over the same S7comm client
- `fetchwrite` — FETCH/WRITE, the S5 protocol: SIMATIC S5 with CP 1430 TCP, S5 Ethernet gateways, and S7 CPs (CP 343-1, CP 443-1, CP 1543-1)
- `webapi` — the S7-1500 / S7-1200 G2 Web API (JSON-RPC over HTTPS): tags by name, optimized blocks included
- `server` — **Node-RED as a PLC**: an S7comm server that other PLCs (PUT/GET), HMIs and SCADA systems read and write, while the flow works on the same memory with the usual nodes

**Flexible address formats** — Write addresses in the style you prefer: nodes7-style (`DB1,REAL0`), IEC-style (`DB1.DBD0`), or area-style (`MW4`, `I0.1`, `QD8`). The address parser handles conversion transparently. See [Addresses and data types](#addresses-and-data-types).

**Smart polling** — The trigger node supports edge detection (`rising`, `falling`, `any`) for booleans and configurable deadband for numeric values, reducing unnecessary messages in flows.

**PLC browsing** — Discover data blocks directly from Node-RED. With snap7 this uses native block listing, with the Web API it lists the tags by name; the other backends probe the address space with rate limiting.

**Robust connections** — Connection manager with request queuing (max 100), automatic reconnection with exponential backoff, a link check while idle so the node status follows the PLC, and structured error codes (`S7Error` with error code and cause chain).

**Flexible read/write modes** — Single values, combined objects, raw buffers, structured schemas, or unpacked bit arrays.

**Bulk tag import** — Import full PLC tag lists into the read node with one click. Supported files: a TIA Portal tag table Export (`.xlsx`, `.xml` or `.sdf`), SimaticML XML from TIA Portal Openness (`.xml`), Step 7 symbol exports (`.csv`/`.tsv`), and STEP 7 V5 hardware configuration exports (`.cfg`). For CSV and Excel it auto-detects column names (`name`/`symbol`/`tag` and `address`) and separators (tab/semicolon/comma). Imported tags get human-readable labels used as object keys in the output.

**Offline CFG import** — Upload a STEP 7 `.cfg` file to discover tags and pick addresses **without a live PLC connection**. Useful for engineering offline, reviewing code, or demoing flows. The browse dialog can switch between `live` and `cfg` source on the fly.

## Features

- **s7-config** — Connection configuration with backend selection and auto-reconnect. Host, port, rack, slot, TSAPs and timeouts can each come from an environment variable, so one flow can run against different PLCs
- **s7-read** — Read PLC data in multiple output modes: single value, combined object, raw buffer, struct, or bit array
- **s7-write** — Write single values, arrays, strings or whole structs to PLC memory areas, with dynamic address via `msg.topic`
- **s7-trigger** — Polling with edge detection and deadband filtering
- **s7-browse** — Discover PLC data blocks with category filtering and search; supports both live PLC and offline `.cfg` import
- **s7-control** — CPU functions: start, stop, cold start, operating mode, CPU info, PLC clock, diagnostic buffer and block upload (snap7; mode, start/stop, clock and diagnostic buffer also over the Web API)

### Supported PLCs

S7-200, S7-200 SMART, S7-300, S7-400, S7-1200, S7-1500, LOGO!, ET 200SP CPUs and S7-compatible CPUs over S7comm (PUT/GET).
SINUMERIK 840D sl, 840D powerline and 828D: the NCK with the `sinumerik` backend, the PLC part with nodes7 or snap7 (slot 2).
SIMATIC S5 and S7 CPs over FETCH/WRITE. S7-1500 and S7-1200 G2 with optimized blocks over the Web API.
CPUs without Ethernet of their own (MPI, PROFIBUS) through S7 routing with the `s7comm` backend.

| What | Backend | Connect with |
|------|---------|--------------|
| S7-300 / 400, ET 200 CPUs | nodes7, snap7 | rack 0, slot 2 (S7-400: slot 3 or as configured) |
| S7-1200 / 1500, absolute addresses | nodes7, snap7 | rack 0, slot 1; PUT/GET enabled, DBs without optimized access |
| S7-1500 / S7-1200 G2, tags by name | webapi | port 443, a user (or Anonymous) and the certificate's fingerprint |
| S7-200 SMART | nodes7, snap7 | rack 0, slot 1 |
| S7-200, LOGO! | nodes7, snap7 | TSAPs (LOGO!: local `0x0100`, remote `0x0200`) |
| S7-300 / 400 on MPI or PROFIBUS, behind a CPU or CP with Ethernet | s7comm | the gateway's IP, rack and slot, plus the routing subnet ID, target address, rack and slot |
| SINUMERIK 840D sl NCK | sinumerik | rack 0, slot 4 (X120 at 192.168.214.1, or X130 with TCP 102 opened) |
| SINUMERIK 840D powerline NCK | sinumerik | slot 3, through an Ethernet/MPI gateway |
| SINUMERIK 828D NCK | sinumerik | TSAPs local `0x0400`, remote `0x0D04` |
| S5 with CP 1430 TCP, S5 gateways | fetchwrite | the FETCH and WRITE ports |
| S7 CP with FETCH/WRITE | fetchwrite | the FETCH and WRITE ports, "S7 addressing mode" unticked |
| PLCs, HMIs, SCADA that connect to Node-RED | server | the address and port to listen on (102), the memory to offer |

### Backends

| Backend | Package | Description |
|---------|---------|-------------|
| nodes7 | `nodes7` | Pure JavaScript, no native compilation needed |
| snap7 | `node-snap7` | Native library via Snap7, optional |
| sim | built-in | Simulation backend for development and testing |
| s7comm | built-in | S7comm in pure JavaScript, with S7 routing |
| sinumerik | built-in | SINUMERIK NC variables and PLC memory over S7comm, pure JavaScript |
| fetchwrite | built-in | FETCH/WRITE (S5 protocol), pure JavaScript |
| webapi | built-in | S7-1500 / S7-1200 G2 Web API, pure JavaScript |
| server | built-in | Node-RED as an S7comm server (a PLC others connect to) |

**What none of them does:** S7comm-Plus, the protocol TIA Portal speaks to an S7-1200/1500. Optimized blocks are reached through the Web API (or OPC UA, with another package) instead. S5 over AS511 (the programming port) or H1 needs a gateway to Ethernet that offers FETCH/WRITE or S7comm.

#### S7 routing

An S7-300 or S7-400 that only has MPI or PROFIBUS can be reached through a CPU or CP that also has Ethernet, as STEP 7 does for "PG routing". With the `s7comm` backend (or `sinumerik`, for an NCK behind the PLC):

- **Host**, **Rack**, **Slot**: the CPU or CP Node-RED connects to, the gateway
- **Routing subnet**: the S7 subnet ID of the target's network, as STEP 7 / TIA Portal shows it in the network's properties (`0152-0013`)
- **Routing target**: the target's MPI or PROFIBUS address, or its IP address in another Ethernet subnet
- **Target rack / slot**: where the target CPU sits (an S7-300: 0 / 2)

The gateway needs both networks in its hardware configuration, downloaded, so it knows the way; the TSAPs stay empty. Leave **Routing subnet** empty and `s7comm` connects directly, like nodes7 and snap7. It reads and writes DB, M, I, Q, C and T in every data type; `s7-browse` finds its data blocks by probing, and it does not read SZL lists.

#### S7 server

With the `server` backend Node-RED is the PLC. It listens on **Port** (102, where PLCs and HMIs connect) at the address **Listen on** (`0.0.0.0` for every address of the machine), and offers the memory set in **Memory**:

```
DB1:1024 DB10:256 M:4096 C:64
```

Data blocks as `DB<number>:<bytes>`; `M`, `I`, `Q` in bytes and `C`, `T` as how many, each 1024 bytes or 256 when left out. The read, write and trigger nodes on this config node read and write that memory with the usual addresses, and a trigger looks again as soon as a client has written, so it sees each change at once instead of at its next interval. The memory starts at zero and is lost on deploy.

- **A PLC as client:** in TIA Portal, an S7 connection to an "unspecified" partner at Node-RED's IP address, then `PUT` and `GET` (on an S7-1200/1500 allow PUT/GET); in STEP 7, an S7 connection in NetPro. Any rack, slot or TSAP is accepted.
- **Port 102 on Linux** needs root rights: `sudo setcap cap_net_bind_service=+ep $(which node)`, or listen on 1102 and forward 102 to it (`docker run -p 102:1102 ...` or an iptables redirect).
- **Security:** S7comm has no login; whoever reaches the port reads and writes. **Allowed clients** takes the IP addresses that may connect, **Read only** lets them only read (the flow still writes).
- `msg.action` `"status"` lists the connected clients in `payload.clients`.
- Answers as an S7-300/400 does: checked against WinCC's and libnodave's traffic with real PLCs, including WinCC's DBREAD items for an S7-400, and tested with snap7, nodes7, libnodave, S7NetPlus, Apache PLC4X, gos7 and pyS7 as clients. Clients that identify the CPU by SZL (PLC4X without a controller type) go on without it.
- Not offered: SZL lists, the clock, block functions, start/stop, BSEND/USEND. A client asking for them gets "not available".

#### SINUMERIK

The NCK is a separate S7comm partner next to the PLC. NC variables can be written by their Siemens name:

| Variable | Type | Meaning |
|----------|------|---------|
| `/Channel/State/actParts` · `totalParts` · `reqParts` | LREAL | part counters |
| `/Channel/State/feedRateIpoOvr` · `rapFeedRateOvr` | LREAL | feed and rapid override (%) |
| `/Channel/State/chanStatus` · `progStatus` | WORD | channel and program state |
| `/Channel/State/actTNumber` | WORD | active tool |
| `/Channel/State/actProgNetTime` | LREAL | program run time (s) |
| `/Channel/Spindle/actSpeed` · `speedOvr` · `turnState` | LREAL / WORD | spindle |
| `/Channel/ProgramInfo/progName` | STRING | program running |
| `/Channel/ProgramPointer/progName` | STRING | program at the program pointer (automatic mode) |
| `/Channel/ProgramInfo/workPandProgName` · `selectedWorkPProg` | STRING | selected program |
| `/Channel/ProgramInfo/msg` | STRING | program message |
| `/Channel/Configuration/numMachAxes` | WORD | number of axes |
| `/Bag/State/opMode` | WORD | mode group operating mode |
| `/Nck/State/numAlarms` | WORD | pending alarms |
| `/Nck/Configuration/nckType` · `nckVersion` | WORD / LREAL | NCK type and version |

A unit (channel, spindle) and a line go in brackets: `/Channel/Spindle/actSpeed[u1,2]` is spindle 2 of channel 1, `[3]` is line 3 of unit 1.

Anything else is written in the raw form `NCK:<area><unit>/<module>/<column>/<line>[-<last line>]:<type>`:

- area: `N` (NCK), `B` (mode group), `C` (channel), `A` (axis), `T` (tool), `V`, `H` (drive), `M`
- module: by name (`SMA`, `SGA`, `SEMA`, `SSP`, `SPARP`, `S`, `Y`, `M`, `SALA`, ...) or number (`0x74`)
- type: `BOOL`, `BYTE`, `WORD`, `INT`, `DWORD`, `DINT`, `REAL`, `LREAL`, `LINT`, `ULINT`, `STRING<length>`

For example `NCK:C1/SMA/2/1:LREAL` is the machine position of axis 1 in channel 1, `NCK:C1/SGA/2/1-3:LREAL` the work positions of axes 1 to 3 (an array), `NCK:C1/SEMA/0x0A/1:LREAL` the following error of axis 1. The column and module numbers are those of the Siemens NC variable lists.

#### FETCH/WRITE

The CP gets two connections, FETCH PASSIVE and WRITE PASSIVE, each on its own port: **Port** is the FETCH one, **Write port** the WRITE one (leave it empty to only read). DBs are addressed in data words on the wire: on an S7 CP untick "S7 addressing mode", which is ticked by default. **With it ticked, DB addresses land at the wrong offset and no error says so**, so check a known value first. The addresses stay the usual byte addresses (`DB10,INT6`, `MW4`); a byte or bit inside a word is read from the whole word and written back with the other byte unchanged. DB1 to DB255, M, I, Q, C and T. The S5 floating point format is the type `KG` (`DB10,KG4`, 4 bytes). `s7-browse` finds the DBs by probing. No SZL, no CPU control.

#### Web API

The S7-1500 (FW V2.8 and later) and S7-1200 G2 (CPU 1216/1217 from FW V4.0, 1212/1214 from V4.1) Web API reads and writes tags by name, with optimized block access. In TIA Portal: enable the web server, add a user with the rights it needs (or allow the anonymous user), tick **Accessible from HMI/OPC UA/Web API** on each tag and, for a data block, **Data block accessible from Web server** in its properties. Tags are written as in TIA Portal:

```
"MyDB".motor.speed
"MyDB"."name with spaces"
"MyDB".list[3]
"StartButton"
```

The PLC's certificate is usually its own. Leave **Certificate** empty and deploy: the connection error names its SHA-256 fingerprint, which you check and paste into the field. From then on that certificate, and only that one, is trusted, and it is checked before the password is sent. The PLC ends a session after about two idle minutes; the backend pings while idle and logs in again when needed.

Values come as the Web API gives them: 64-bit integers as decimal strings (write them as strings or BigInt), DATE_AND_TIME and S5TIME as objects; DTL and structures are read member by member. A request takes longer than over S7comm: poll fewer tags, less often. `s7-browse` lists the tags by name with their values. The Raw Buffer, Struct and Bit Array outputs of `s7-read` and the Struct mode of `s7-write` work on memory areas, so not with tag names.

### Addresses and data types

Three address styles are accepted and can be mixed freely:

| Style | Examples |
|-------|----------|
| nodes7 | `DB1,REAL0` · `DB1,X0.3` · `DB1,INT20.3` · `DB1,STRING50.20` |
| IEC | `DB1.DBX0.3` · `DB1.DBB4` · `DB1.DBW6` · `DB1.DBD8` |
| Area | `M0.1` · `MB4` · `MW6` · `MD8` · `I0.0` · `IB0` · `QW2` · `C1` · `T2` |

What the numbers after the offset mean depends on the type:

| Address | Meaning |
|---------|---------|
| `DB1,X10.3` · `M10.3` | bit 3 of byte 10 (`BOOL` can be written instead of `X`) |
| `DB1,X10.3.8` · `M10.3.8` | 8 consecutive bits starting at bit 3 of byte 10 — an `Array[0..7] of Bool` |
| `DB1,INT20.3` · `MB20.3` | array of 3 values. The longer form `DB1,INT20.0.3` means the same |
| `DB1,STRING50.20` | a `STRING[20]` at offset 50. The length can be left off when writing a string that is already declared in the PLC |

An address with a length reads as an array and is written from an array of exactly that many values; a byte array also accepts a `Buffer`.

Writing bits changes only those bits. The backends read the bytes the bits are in and write them back with the other bits as they were (nodes7 only for a bit array: it writes a single bit directly). That is two requests, so if the PLC program changes another bit in those bytes between them, that change is overwritten. The Web API writes a `Bool` tag directly.

| Type | Size | Value in Node-RED | nodes7 backend |
|------|------|-------------------|----------------|
| `BOOL` / `X` | 1 bit | boolean | ✓ |
| `BYTE`, `CHAR` | 1 byte | number, 1-character string | ✓ |
| `WORD`, `INT` | 2 bytes | number | ✓ |
| `DWORD`, `DINT` | 4 bytes | number | ✓ |
| `REAL`, `LREAL` | 4 / 8 bytes | number | ✓ |
| `STRING` | length + 2 bytes | string | ✓ (reads need the length in the address) |
| `DT`, `DTZ` | 8 bytes | `Date` — a PLC `DATE_AND_TIME`, as server-local time (`DT`) or UTC (`DTZ`) | ✓ |
| `DTL`, `DTLZ` | 12 bytes | `Date` — a PLC `DTL`, as server-local time (`DTL`) or UTC (`DTLZ`) | ✓ |
| `USINT`, `UINT`, `UDINT` | 1 / 2 / 4 bytes | number | – |
| `LINT`, `ULINT` | 8 bytes | number, BigInt or string (see below) | only in `s7-read`'s struct mode |
| `WSTRING` | 2 × length + 4 bytes | string | writes only |
| `DATE` | 2 bytes | string `YYYY-MM-DD` | – |
| `TIME`, `TIME_OF_DAY` | 4 bytes | number (ms) | – |
| `S5TIME` | 2 bytes | number (ms) | – |
| `DATE_AND_TIME` | 8 bytes | ISO string (UTC) | – |
| `KG` | 4 bytes | number — the S5 floating point format | – |

The `snap7`, `s7comm`, `sinumerik`, `fetchwrite` and `server` backends read and write every type in the table. The `webapi` backend takes tag names instead of addresses, and NC variables need the `sinumerik` backend: either one is refused by the other backends with a message that says which backend it needs.

The `sim` backend supports every type too. Counters and timers (`C1`, `T2`) work with the same backends, not with nodes7. On the nodes7 backend an unsupported type is reported as an error that names the address, never as a silent `null`.

**Dates** — Writes to `DT`, `DTZ`, `DTL` and `DTLZ` accept a `Date`, an ISO string or milliseconds since 1970. A PLC date has no time zone: use the `Z` form when the PLC keeps UTC, the plain form when it keeps local time.

**64-bit integers** — A JavaScript number is exact only up to 2^53. The **LINT/ULINT as** setting on `s7-config` chooses how `LINT` and `ULINT` are returned: *Number* (default), *BigInt* (exact, but cannot pass through `JSON.stringify`, so not through MQTT or HTTP) or *String* (exact and safe to send anywhere). Writes accept all three.

**Strings** — A write changes only the string's current length and characters, never its declared max length or anything after it. A value longer than the string is rejected.

### Environment variables

Host, port, rack, slot, the TSAPs, the timeouts and the reconnect intervals on `s7-config` each take either a value or the name of an environment variable (pick `env` in the field's type menu). Node-RED's flow and global environment variables work as well as the process environment, so the same flow can be deployed against different PLCs. A variable that is unset, or not a number where one is needed, is reported as a config error and the node does not connect — it never falls back to a default.

`s7-trigger`'s **Interval** and **Deadband** work the same way. An unset or unusable variable stops that trigger with an error.

### Connection control

Two settings on `s7-config` let a flow manage the connection, following the pattern of Node-RED's MQTT nodes:

| Setting | Default | Description |
|---------|---------|-------------|
| Auto connect | on | Connect on deploy and retry after a failure or a lost link. Off, the connection stays down until a flow sends `msg.action = "connect"`, and a failure or lost link is not retried |
| Dynamic control | off | `s7-read`, `s7-write`, `s7-control` and `s7-browse` accept `msg.action`. Off, `msg.action` is ignored, so existing flows are unaffected |

A message carrying `msg.action` acts on the connection and does **no** PLC I/O:

| `msg.action` | Effect |
|---|---|
| `connect` | Connects. Already connected is a success; a pending retry is brought forward |
| `disconnect` | Disconnects and stops retrying until told to connect |
| `reconnect` | Disconnects, then connects with the retry backoff reset |
| `status` | Sends the message on with `msg.payload` set to the connection report (below) and `msg.s7` to `{ op: "status", server, timestamp, durationMs }` |

```json
{
  "id": "a1b2c3d4", "name": "Line 1 PLC",
  "state": "connected", "since": 1791100000000,
  "lastError": "Connection lost", "lastErrorAt": 1791099990000,
  "backend": "snap7", "host": "192.168.0.10", "port": 102, "rack": 0, "slot": 1, "plcType": "S7-1500",
  "autoConnect": true, "allowDynamic": true, "configError": null
}
```

`state` is `connected`, `connecting`, `reconnecting`, `error` or `disconnected`, and `since` is when it entered that state. `lastError` is the most recent connect failure or lost link, kept after the connection recovers. The action affects the connection, so every node using that `s7-config` sees the result. A failed `connect` or `reconnect`, or an unknown action, is reported as the node's error, so a Catch node can handle it. `connect`, `disconnect` and `reconnect` send nothing on: to carry on once one has finished, use a Complete node. Wire a `status` reply to a debug or switch node rather than straight into another S7 node, which would treat it as an ordinary message to read or write with.

### Output details (`msg.s7`)

Every S7 node adds `msg.s7` to the messages it sends, with the same shape on each, so a switch, log or database node can use it whatever S7 node the message came from:

```json
{
  "op": "read",
  "server": "Line 1 PLC",
  "source": "flow.plc.addresses",
  "addresses": { "speed": "DB1,INT0", "temp": "DB1,REAL4" },
  "timestamp": 1791100000000,
  "durationMs": 12
}
```

| Property | Description |
|---|---|
| `op` | `read`, `write`, `trigger`, `control` or `browse`, or `status` on the reply to `msg.action` `status` |
| `server` | The `s7-config`'s name, or `host:port` when it has none. Left out when `s7-browse` reads a `.cfg` file |
| `source` | Where the address came from: `config` (set in the node), `msg.payload` (`s7-write` multi-write), or the property, such as `flow.plc.addresses` or `env.PLC_ADDRESS` |
| `address` | The address, when one was read or written (the base address for struct mode) |
| `addresses` | When `msg.payload` is keyed by label or address (`s7-read` object output or several addresses, `s7-write` multi-write), the same keys, each with its address |
| `timestamp` | When the message was sent, in ms since 1970 |
| `durationMs` | From the message arriving to it being sent. For `s7-trigger`, from the start of the poll that saw the change |

A property that doesn't apply is left out. Any `msg.s7` on the input message is replaced. `s7-control`, `s7-browse` and the `status` reply have only `op`, `server`, `timestamp` and `durationMs`.

### Node API

#### s7-read

Any message triggers a read. The node reads the addresses and schema set in it; nothing in the message changes them. To take them from the message, set **Address src** or **Schema** to `msg` (or `flow`, `global`, `env`) and name the property:

| Setting | Type | Description |
|----------|------|-------------|
| Address src | `msg` / `flow` / `global` / `env` | An address string (space- or semicolon-separated), an array of addresses, or `{ label: address }`, whose labels become the output keys |
| Schema | `msg` / `flow` / `global` | The struct schema, as an array or a JSON string (struct mode only) |
| `msg.payload` | any | Output: read value(s) |
| `msg.s7` | object | Output: what was read, where the address came from, and timing ([Output details](#output-details-msgs7)) |

**Output modes:**
- **single** — `msg.payload` = single value (or object if multiple addresses)
- **object** — `msg.payload` = `{ "DB1,REAL0": 23.5, "DB1,INT4": 100 }`
- **buffer** — `msg.payload` = raw `Buffer` of the requested memory area
- **struct** — `msg.payload` = `{ fieldName: value, ... }` based on schema definition
- **bits** — `msg.payload` = `boolean[]` with each bit unpacked (LSB first per byte)

In the editor, **Add address** starts a new row from the one above it, keeping the type and notation: `DB1,REAL0` is followed by `DB1,REAL4`, `DB1.DBD0` by `DB1.DBD4`, `MW10` by `MW12` and `I0.7` by `I1.0`. Arrays and strings move past their whole length, and a label ending in a number counts on (`Temp1`, `Temp2`). The guess is selected, so typing replaces it. The struct schema lists in `s7-read` and `s7-write` do the same for **Add field**: the new field has the previous field's type, and its length for a string, at the next free offset (`STRING` at 2 with length 10 is followed by a `STRING` at 14 with length 10), or the next bit for a `BOOL`. The first field starts at offset 0. Only the name is left to type. A named field without an offset is kept, and the node is marked as not properly configured until it has one.

If some addresses in a read fail, the rest are still sent and the failed ones are `null`, with a warning naming them. If they all fail, the node reports an error. Every backend behaves the same way.

#### s7-write

The node writes to the address and with the schema set in it; nothing else in the message changes them. To take them from the message, set the address type or **Schema** to `msg` (or `flow`, `global`, `env`) and name the property:

| Setting / property | Type | Description |
|----------|------|-------------|
| Address | `str` / `msg` / `flow` / `global` / `env` | One address string (single and struct modes), for example `msg.topic` |
| Schema | `msg` / `flow` / `global` | The struct schema, as an array or a JSON string (struct mode only) |
| `msg.payload` | any | Value to write (type must match address data type). For an address with a length (`DB1,INT20.3`), an array of that many values, or a `Buffer` for a byte array |

On success, the input message is passed through to the output, with `msg.s7` saying what was written ([Output details](#output-details-msgs7)).

#### s7-trigger

The node has no input: it starts polling once the PLC is connected, and is configured in the editor.

| Setting / property | Type | Description |
|----------|------|-------------|
| Interval | `num` / `env` | Polling interval in ms, a whole number of 1 or more (default 1000) |
| Edge mode | select | `any`, `rising` or `falling`. Rising and falling apply to booleans and fire on every false to true (or true to false); their first poll of a boolean sends nothing. `any` sends the first value read |
| Deadband | `num` / `env` | Smallest change in a numeric value, from the value last sent, that triggers a message, 0 or more (default 0) |
| `msg.payload` | any | Output: new value |
| `msg.topic` | string | Output: address that changed |
| `msg.oldValue` | any | Output: previous value |
| `msg.s7` | object | Output: the address that changed and timing ([Output details](#output-details-msgs7)) |

#### s7-browse

Send any message to trigger. Output `msg.payload` contains `{ blocks, areas, addresses, tags?, cpuInfo? }`. What it finds depends on the backend:

| Backend | How | Finds |
|---------|-----|-------|
| snap7, server | lists the blocks | data blocks with their values; snap7 also `cpuInfo` |
| nodes7, s7comm, sinumerik, fetchwrite, sim | probes DB 1 up to the highest number set, then the chosen areas, slowly | data blocks and M, I, Q, C, T |
| webapi | lists the tags | `tags`, and `addresses` with the values of the first 500 |

The address picker in the editor browses the same way (probing DB 1 to 20) and also offers the known NC variables on a `sinumerik` connection.

Output `msg.s7` is `{ op: "browse", server, timestamp, durationMs }` ([Output details](#output-details-msgs7)).

#### s7-control

| Property | Type | Description |
|----------|------|-------------|
| `msg.payload` | string | Input: action override (see below; `reset` is the old name of `coldstart`). A payload that isn't a string is ignored |
| `msg.time` | `Date` / number / string | Input for `setclock`: the time to set; the server's time when left out |
| `msg.block` | string | Input for `upload`: the block, e.g. `DB1`, `FC10`, `OB1` |
| `msg.payload` | object / `Buffer` | Output: `{ action, success: true }` plus what was read; for `upload` the block itself |
| `msg.s7` | object | Output: `{ op: "control", server, timestamp, durationMs }` ([Output details](#output-details-msgs7)) |

Send a message to run the configured action, or override it via `msg.payload`:

| Action | Adds to `msg.payload` | snap7 | webapi |
|--------|-----------------------|-------|--------|
| `start`, `stop` | | ✓ | ✓ |
| `coldstart` | | ✓ | – |
| `mode` | `mode` (`"run"`, `"stop"`, ...) | ✓ | ✓ (FW V2.9) |
| `info` | `orderCode`, `firmware`, `serialNumber`, `protection`, ... | ✓ | – |
| `readclock` | `time` | ✓ | ✓ (FW V3.0) |
| `setclock` | `time` | ✓ | ✓ (FW V3.1) |
| `diagbuffer` | `entries`, newest first | ✓ | ✓ (FW V3.1), with texts |
| `upload` | the block as a `Buffer` | ✓ | – |

The other backends have no CPU functions and report an error. Over PUT/GET an S7-1200/1500 usually refuses start, stop and upload; an S7-1500 can be started and stopped with the `webapi` backend, if the user has the right.

## Troubleshooting

**node-snap7 not installed** — The snap7 backend requires the native `node-snap7` package. Install it with `npm install node-snap7`. If compilation fails, ensure build tools are installed (`build-essential` on Debian/Ubuntu, Xcode CLI tools on macOS).

**Connection timeout** — Verify the PLC IP is reachable (`ping <ip>`). Check that rack/slot values match your hardware. For S7-1200/1500, ensure "Permit access with PUT/GET" is enabled in the PLC settings. The Web API connects to port 443, not 102.

**LOGO connection** — LOGO PLCs require TSAP-based connections. Set PLC Type to "LOGO" and configure Local TSAP (e.g. `0x0100`) and Remote TSAP (e.g. `0x0200`). TSAPs are hex: `0x0100`, `0100` and `01.00` (as LOGO! Soft Comfort shows them) all mean the same, and a decimal number is read as hex too.

**Address parse errors** — Verify address format. Examples: `DB1,REAL0`, `DB1.DBD0`, `MW4`, `I0.1`, `QB0`. See [Addresses and data types](#addresses-and-data-types).

**"isn't supported by the nodes7 backend"** — nodes7 has no support for that data type (see the table in [Addresses and data types](#addresses-and-data-types)). Switch the connection's backend to `s7comm` (pure JavaScript) or `snap7`.

**"bad quality for …"** — The PLC rejected the address: the DB does not exist, or the address runs past the end of the DB or area.

**Excel import does nothing** — XLSX parsing requires the SheetJS library, which is loaded on demand from a public CDN. If your Node-RED editor runs in an air-gapped environment, export your tag list as `.csv` from Excel/TIA Portal instead.

**Remote I/O via Profibus/Profinet not browsable** — The browse node scans local rack I/O (areas I/Q, M, DB, C, T) and PLC blocks. Distributed I/O addresses on remote stations (Profibus DP couplers, Profinet IO) are reachable for read/write using the standard `IB`/`IW`/`ID`/`QB`/`QW`/`QD` syntax with the absolute peripheral address, but they will not appear in the browse results since they are not enumerable through the standard S7 protocol.

**Offline browsing without a PLC** — Switch the browse dialog source from `live` to `cfg` and upload a STEP 7 `.cfg` export of your hardware configuration. Tags from the cfg are then available in the address picker just like live blocks. Sample file: [`test-assets/prod.cfg`](test-assets/prod.cfg).

## Test Assets

The [`test-assets/`](test-assets/) folder in the repo contains shared test material for contributors and bug reproductions:

- `tag-lists/` — sample CSV/Excel tag exports for the bulk-import feature
- `flows/` — reproducible Node-RED flows that exercise specific scenarios
- `plc-programs/` — STEP 7 / TIA Portal source code that produced the test data
- `captures/` — Wireshark `.pcap`s with the S7Comm dissector
- `docs/` — datasheets, screenshots, vendor manuals

This folder is **not shipped** with the npm package or Docker image. See [`test-assets/README.md`](test-assets/README.md) for conventions when contributing files.

## Installation

### Node-RED Palette

Search for `node-red-contrib-s7-suite` in the Node-RED palette manager.

### npm

```bash
cd ~/.node-red
npm install node-red-contrib-s7-suite
```

### A branch, to try a fix before it is released

```bash
cd ~/.node-red
npm install blanpa/node-red-contrib-s7-suite#<branch>
```

Then restart Node-RED and reload the editor (Ctrl+F5). The package is built while it installs, which loads the build tools first; on a Raspberry Pi that takes a few minutes. Newer npm versions warn that the package has an install script (`prepare`); that script is the build. To go back to the release, run `npm install node-red-contrib-s7-suite` in the same directory.

### Docker

```bash
docker compose up -d
```

Node-RED is then available at [http://localhost:1885](http://localhost:1885) with the S7 nodes pre-installed.

## Development Setup

### Prerequisites

- Node.js >= 18
- npm

### Getting Started

```bash
git clone https://github.com/blanpa/node-red-contrib-s7-suite.git
cd node-red-contrib-s7-suite
npm install
npm run build
```

### Scripts

| Command | Description |
|---------|-------------|
| `npm run build` | Compile TypeScript and copy HTML/icons to `dist/` |
| `npm test` | Run tests with coverage (threshold: 80%) |
| `npm run lint` | Run ESLint |
| `npm run lint:fix` | Run ESLint with auto-fix |
| `npm run format` | Format code with Prettier |

### Project Structure

```
src/
├── backend/        # Backends (nodes7, snap7, s7comm, sinumerik, fetchwrite, webapi, server, sim)
├── core/           # Address parser, data converter, connection manager, poller, S7comm client and server, Web API client
├── nodes/          # Node-RED node definitions (HTML + TypeScript)
│   ├── s7-config/
│   ├── s7-read/
│   ├── s7-write/
│   ├── s7-trigger/
│   ├── s7-browse/
│   ├── s7-control/
│   └── shared/      # Shared helpers (status updater)
├── types/          # TypeScript type definitions
├── utils/          # Error codes and helpers
└── icons/          # Node icons
test/
├── helpers/        # Mocks, fake PLCs, traffic captured from real PLCs
└── unit/           # Unit tests (backend, core, nodes)
```

## Contributing

Contributions are welcome! Please follow these steps:

### 1. Fork & Branch

```bash
git checkout -b feature/my-feature
```

Use a descriptive branch name with a prefix:
- `feature/` for new features
- `fix/` for bug fixes
- `docs/` for documentation changes
- `refactor/` for code refactoring

### 2. Code Style

This project uses ESLint and Prettier. Make sure your code passes linting before committing:

```bash
npm run lint
npm run format
```

### 3. Tests

All new features and bug fixes must include tests. The project enforces a minimum coverage threshold of **80%** on branches, functions, lines, and statements.

```bash
npm test
```

### 4. Commit Messages

Use clear, concise commit messages:

```
feat: add support for S7-1500 optimized blocks
fix: handle connection timeout on slow networks
docs: add Docker deployment instructions
```

### 5. Pull Request

- Make sure all tests pass and linting is clean
- Provide a clear description of what your PR does and why
- Reference any related issues

### Development Tips

- Use the **sim backend** for development — no physical PLC required
- Import `examples/test-flows.json` into Node-RED for a ready-made test setup
- Run the project in Docker for a quick local environment: `docker compose up -d`

## Contributors

Thanks to everyone who has contributed code, bug reports and test material:

| | Contributor | Contributions |
|---|---|---|
| <img src="https://github.com/blanpa.png?size=48" width="48" height="48" alt=""> | [@blanpa](https://github.com/blanpa) | Author and maintainer |
| <img src="https://github.com/Steve-Mcl.png?size=48" width="48" height="48" alt=""> | [@Steve-Mcl](https://github.com/Steve-Mcl) | Editor fixes and layout, environment variables for connection settings, `DT`/`DTL` and exact 64-bit types, string writes, connection-loss detection, error messages, TIA Portal `.xml`/`.sdf` import, and many backend fixes (0.0.9) |
| <img src="https://github.com/birosz.png?size=48" width="48" height="48" alt=""> | [@birosz](https://github.com/birosz) | Test material and bug reports |

Bug reports that led to fixes: [@BurgerMirco](https://github.com/BurgerMirco), [@robbin2109](https://github.com/robbin2109).

Want to be on this list? See [Contributing](#contributing).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for release notes.

## Sponsor this project

This package is developed and maintained in my own time.
If it saves you some, consider supporting it:

<a href="https://github.com/sponsors/blanpa">
  <img height="41" alt="Sponsor on GitHub" src="https://img.shields.io/badge/Sponsor%20on%20GitHub-EA4AAA?style=for-the-badge&logo=githubsponsors&logoColor=white">
</a>
<a href="https://buymeacoffee.com/blanpa">
  <img height="41" alt="Buy Me a Coffee" src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png">
</a>

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [NOTICE](NOTICE).

Copyright 2026 blanpa

## Contributing and forks

Pull requests are welcome, including large ones. If you are planning a bigger
change — a dependency migration, a restructure, new nodes — please open an issue
first. We are happy to discuss it and to land substantial work here; that is
usually less effort than maintaining a parallel package, and it keeps a single
place for users to report bugs.

If you do publish a fork under its own package name, please also rename the
Node-RED node type IDs (for example `myprefix-s7-suite-*`) and use your own palette
category. Node-RED refuses to register a node type that is already claimed, so
identical type IDs make it impossible to install both packages side by side.

