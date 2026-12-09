# GamesNight — agent instructions

## Documentation rule: describe things as-is

Comments and docs must describe the current behavior only. Never reference
past code, historical changes, or previous architectures — readers have no
context for them.

### Never write

- "Ported from …", "moved from …", "renamed from …"
- "Used to …", "previously …", "formerly …", "in the old …"
- References to removed files, dirs or vendors (e.g. `server/src/`, old
  transports), dead code, spikes/demos, or regression history
- "Regression:", changelog-style version comments, "before that fix"
- Changelog narration anywhere except git history

### Instead

- State the current mechanism and the reason it exists:
  - ❌ "an in-flight keeper that landed after teardown used to re-publish a ghost presence entry"
  - ✅ "an in-flight keeper landing after teardown would re-publish a ghost presence entry, leaving a player shown in the room after they left"
- Frame past-behavior rationale as a hypothetical consequence of the
  alternative: "dropping instantly would kick players out of games", "a
  swallowed hello strands the returning client on Connecting…"
- If a comment only justifies the code by contrasting with an abandoned
  approach, delete the contrast and keep the reason.

### Where this applies

All comments and docs: `README.md`, file/section headers, inline comments,
test comments and assertion messages, `scripts/`, workflow files,
`package.json` fields.

### Related hygiene

- Comments mentioning files/paths must point at things that exist.
- Feature claims in docs must match the code (e.g. what migrates on host
  hand-off, what data files exist under `client/data/`).
- Do not keep unused compatibility shims, exports or helpers "for old
  callers" — remove them.
