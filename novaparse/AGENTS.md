# `novaparse/` — Scoped Agent Rules

- **MacRoman decoding:** Never use `new TextDecoder('macintosh')` (unsupported in Bun). Always import `decodeMacRoman` from `resource_fork` for MacRoman strings in binary resource records.
- **Retail binary fidelity:** Verify field offsets, record sizes, and signedness against actual retail EV Nova resources (the EV Nova Bible has known discrepancies, e.g., 4 weapon slots in 400-byte `përs` records). Document verified retail offsets directly in the parser.
- **No retail assets in tests:** Unit tests must synthesize in-memory `DataView` / `Resource` fixtures so `bun run test` passes without `Nova_Data/`. Guard optional retail-data integration checks with `skipWithoutRetailData()`.
- **ID space & overrides:** Respect `IDSpaceHandler` plugin precedence (`prefix:id` vs `nova:id`) and never hardcode `nova:` when resolving plugin-scoped resource references.
- **Contract boundary:** Output types must conform strictly to `novadatainterface/` contracts without importing runtime code from `nova/`.
