## Summary

<!-- What changed and why? -->

## Verification

- [ ] `bun run verify` passed (`typecheck`, `lint`, `check:invariants`, `build`, `test`)
- [ ] Live browser playtest (if UI, gameplay, rendering, or netcode changed)

```text
<!-- Paste concise verification output here -->
```

## Invariants Checked

- [ ] No retail EV Nova assets or secrets committed
- [ ] Global ECS systems include `SingletonComponent`
- [ ] Server (`nova/src/server/`) does not import client/display/spaceport/Pixi modules
- [ ] Server-owned vs owner-authored multiplayer state boundaries preserved
