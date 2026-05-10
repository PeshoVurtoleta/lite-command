# @zakkster/lite-command

[![npm version](https://img.shields.io/npm/v/@zakkster/lite-command.svg?style=for-the-badge&color=latest)](https://www.npmjs.com/package/@zakkster/lite-command)
[![npm bundle size](https://img.shields.io/bundlephobia/minzip/@zakkster/lite-command?style=for-the-badge)](https://bundlephobia.com/result?p=@zakkster/lite-command)
[![npm downloads](https://img.shields.io/npm/dm/@zakkster/lite-command?style=for-the-badge&color=blue)](https://www.npmjs.com/package/@zakkster/lite-command)
[![npm total downloads](https://img.shields.io/npm/dt/@zakkster/lite-command?style=for-the-badge&color=blue)](https://www.npmjs.com/package/@zakkster/lite-command)
![TypeScript](https://img.shields.io/badge/TypeScript-Types-informational)
![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg?style=for-the-badge)](https://opensource.org/licenses/MIT)

**Zero-GC, SoA-backed Command Pattern for continuous UI mutations.**

The Gang-of-Four Command Pattern allocates one object per event. That works for clicks. It falls apart on slider drags, mouse-move flow, color-pickers, and anything that fires hundreds of events per second. This library replaces the per-event allocation with a Structure-of-Arrays layout: command IDs in one `Uint32Array`, payloads in one `Float32Array`, ring buffer of slots — so a "drag" becomes N indexed stores instead of N object allocations.

```js
import { CommandStack } from '@zakkster/lite-command';

const stack = new CommandStack(50, 4); // 50 undo slots, 4 floats per command
const CMD_MOVE = 1;

stack.register(CMD_MOVE, (isUndo, oldX, oldY, newX, newY) => {
  shape.x = isUndo ? oldX : newX;
  shape.y = isUndo ? oldY : newY;
});

// Drag start
stack.push(CMD_MOVE, shape.x, shape.y, shape.x, shape.y);

// During drag — emits one merged command per pointer event
onPointerMove(p => {
  stack.pushMerged(CMD_MOVE, 0, 0, p.x, p.y);
  shape.x = p.x; shape.y = p.y;
});

stack.undo();   // shape returns to drag-start
stack.redo();   // shape returns to drag-end
```

After dragging across 100k pointer events, the stack still holds **a single command**. That's the point.

---

## Contents

- [Why](#why) · [Install](#install) · [Quick start](#quick-start)
- [How it works](#how-it-works)
- [API reference](#api-reference)
- [Edge cases & guarantees](#edge-cases--guarantees)
- [FAQ](#faq) · [License](#license)

---

## Why

The naïve Command Pattern looks like this:

```js
class MoveCommand {
  constructor(target, oldX, oldY, newX, newY) { /* ... */ }
  execute() { ... }
  undo()    { ... }
}

stack.push(new MoveCommand(shape, ox, oy, nx, ny));
```

Every event is a fresh object on the heap, plus the `Array.push` may resize the backing storage, plus the closure over `target` keeps a reference graph alive. For a 60 fps slider that fires 60 events per second, you're producing tens of objects per second of garbage — invisible in DevTools until you profile a long session and see the saw-tooth.

`@zakkster/lite-command` does the same job with one allocation **for the lifetime of the editor**:

```mermaid
flowchart LR
    subgraph N["Naive Command Pattern"]
        direction TB
        N1["new MoveCommand(...)<br/>per pointermove"]
        N2["stack.push(cmd)"]
        N3["array resizes occasionally"]
        N4["GC reclaims cmd objects"]
        N1 --> N2 --> N3 -.->|pressure| N4
    end
    subgraph C["lite-command"]
        direction TB
        C1["pushMerged: 4 indexed<br/>stores into Float32Array"]
        C2["zero alloc"]
        C3["100k events → 1 slot"]
    end
```

The "merge" trick is what makes this work for high-frequency UI: a continuous drag emits **one** logical undo step regardless of how many low-level events fired, by overwriting the "new" half of the payload in place.

---

## Install

```bash
npm i @zakkster/lite-command
```

ESM-only. No dependencies.

```js
import { CommandStack } from '@zakkster/lite-command';
```

---

## Quick start

### Single-axis (slider, scrubber)

```js
const stack = new CommandStack(50, 2);   // stride 2: [oldVal, newVal]
const CMD_VOLUME = 1;

stack.register(CMD_VOLUME, (isUndo, oldVal, newVal) => {
  audio.volume = isUndo ? oldVal : newVal;
});

const start = audio.volume;
slider.addEventListener('pointerdown', () => stack.push(CMD_VOLUME, start, start));
slider.addEventListener('input',       () => stack.pushMerged(CMD_VOLUME, 0, slider.value));
slider.addEventListener('pointerup',   () => audio.volume = slider.value);
```

### Two-axis (drag, position)

```js
const stack = new CommandStack(50, 4);   // stride 4: [oldX, oldY, newX, newY]
const CMD_MOVE = 1;

stack.register(CMD_MOVE, (isUndo, oldX, oldY, newX, newY) => {
  shape.x = isUndo ? oldX : newX;
  shape.y = isUndo ? oldY : newY;
});
```

### Multi-channel (color picker, transform gizmo)

```js
const stack = new CommandStack(50, 8);   // stride 8: [oldR,oldG,oldB,oldA, newR,newG,newB,newA]
const CMD_COLOR = 1;

stack.register(CMD_COLOR, (isUndo, oR,oG,oB,oA, nR,nG,nB,nA) => {
  const [r, g, b, a] = isUndo ? [oR,oG,oB,oA] : [nR,nG,nB,nA];
  applyColor(r, g, b, a);
});
```

---

## How it works

### Layout

Two parallel typed arrays — Structure of Arrays:

```mermaid
flowchart TB
    subgraph CMD["cmdIds : Uint32Array (capacity)"]
        direction LR
        CI0[CMD_MOVE] --- CI1[CMD_RESIZE] --- CI2[CMD_MOVE] --- CIN["..."]
    end
    subgraph PAY["payloads : Float32Array (capacity * stride)"]
        direction LR
        P0["slot 0<br/>oldX, oldY, newX, newY"] --- P1["slot 1<br/>oldW, oldH, newW, newH"] --- P2["slot 2<br/>..."] --- PN["..."]
    end
    HEAD[head] -.->|"next free slot"| CIN
```

Both arrays are sized at construction and never reallocate.

### The undo / redo cursor

The library tracks three counters:

- **`head`** — index of the next free slot.
- **`count`** — number of undoable commands behind `head`.
- **`future`** — number of redoable commands ahead of `head`.

```mermaid
sequenceDiagram
    participant U as User
    participant CS as CommandStack
    participant H as Handler

    U->>CS: push(CMD, payload)
    Note over CS: head++, count++, future = 0

    U->>CS: undo()
    Note over CS: head--, count--, future++
    CS->>H: handler(isUndo=true, payload)

    U->>CS: redo()
    CS->>H: handler(isUndo=false, payload)
    Note over CS: head++, count++, future--

    U->>CS: push(NEW_CMD, ...)
    Note over CS: future = 0 (truncate redo branch)
```

A fresh push **after** an undo truncates the redo branch — standard undo-stack semantics.

### `pushMerged` — the compression trick

For continuous-input commands (sliders, drags), a thousand low-level events should collapse to one logical undo step. `pushMerged` does this:

1. If the most recent committed command (and there's no pending redo) shares the same `cmdId`, **overwrite the second half of its payload** in place — the "new value" half.
2. Otherwise, fall through to a normal `push`.

Convention:
- Stride 2: `[oldVal, newVal]` — merge writes slot 1.
- Stride 4: `[oldX, oldY, newX, newY]` — merge writes slots 2, 3.
- Stride 8: `[old0..old3, new0..new3]` — merge writes slots 4..7.

The library's merge logic uses `stride / 2` to find the "new" half, so **stride must be even when using `pushMerged`**.

```mermaid
flowchart LR
    A[push CMD_MOVE start] -->|head++| B[slot 0:<br/>old=start, new=start]
    B -->|pushMerged ×N| C[slot 0:<br/>old=start, new=current]
    C -.->|count = 1| D[only one undoable<br/>command for the entire drag]
```

---

## API reference

### `new CommandStack(capacity = 50, stride = 8)`

| Arg | Type | Description |
|---|---|---|
| `capacity` | `number` | Number of undo slots. Acts as a ring once full — oldest entry is dropped silently. |
| `stride` | `number` | Payload words per command, 1..8. **Must be even when using `pushMerged`.** |

### Instance members

| Member | Type | Description |
|---|---|---|
| `capacity` | `number` (readonly) | As passed. |
| `stride` | `number` (readonly) | As passed. |
| `count` | `number` | Number of undoable commands. |
| `head` | `number` | Internal cursor. |
| `future` | `number` | Number of redoable commands ahead of `head`. |
| `cmdIds` | `Uint32Array` | Per-slot command ids. Public for inspection. |
| `payloads` | `Float32Array` | Interleaved payloads. Public for inspection. |
| `handlers` | `Map<number, Function>` | cmdId → handler. |

### Methods

| Method | Returns | Description |
|---|---|---|
| `register(cmdId, handler)` | `void` | Wire a handler. Called as `handler(isUndo, p0, ..., p7)`. |
| `push(cmdId, p0?, ..., p7?)` | `void` | Append a command. Clears the redo stack. |
| `pushMerged(cmdId, ...)` | `void` | If last cmd matches and no redo pending, overwrite "new" half. Otherwise, push. |
| `undo()` | `boolean` | Step back; dispatch with `isUndo = true`. `false` if nothing to undo. |
| `redo()` | `boolean` | Step forward; dispatch with `isUndo = false`. `false` if nothing to redo. |
| `clear()` | `void` | Reset cursor (state); keep handlers. |

### Handler signature

```ts
type CommandHandler = (
  isUndo: boolean,
  p0: number, p1: number, p2: number, p3: number,
  p4: number, p5: number, p6: number, p7: number,
) => void;
```

The library always passes 8 payload arguments. Handlers ignore unused tail slots — for a `stride=4` command, only `p0..p3` will hold meaningful data; `p4..p7` are either zero or undefined.

---

## Edge cases & guarantees

- **Ring overflow drops the oldest entry silently.** Once `count === capacity`, every new push overwrites the oldest. This matches typical UI "limited undo history" expectations.
- **A push always clears the redo stack.** Standard undo-stack semantics: branching forward from a mid-history undo loses the redo branch.
- **`pushMerged` falls through to `push` when the cmdId differs OR there is pending redo state.** The latter prevents merging across an undo operation, which would corrupt the "old" half.
- **Unknown command IDs are silently skipped on dispatch.** If a handler was never `register`ed for the cmdId at the slot, undo/redo simply does nothing for that step. (The cursor still advances.) This is intentional — it lets you load a snapshot of historical commands and degrade gracefully if a command type is no longer supported.
- **Stride limit: 1..8.** Internally each slot is a fixed `stride * float32` window; values outside this range are unsupported. Eight floats accommodate transforms (matrix2d), color+alpha, or two-axis drags with deltas. For richer payloads, encode IDs into a sidecar Map and store the ID in the payload.
- **`stride` must be even when using `pushMerged`.** The merge logic computes `half = stride >> 1` and overwrites slots `[half..stride-1]`. With odd stride the "new" half is ambiguous and merges will desync.
- **Zero allocation in steady state.** `push`, `pushMerged`, `undo`, `redo`, `clear` allocate nothing. The test suite confirms a 100k-event drag produces a single committed command with no growth in `count`.

---

## FAQ

**Why not just use Immer / a redux-style reducer for undo?**
Those libraries optimize for *correctness* on tree-shaped state. They produce a new immutable snapshot per dispatch — perfect for time-travel debugging, terrible for slider drags. This library optimizes for *bandwidth* on flat numeric state.

**My command needs more than 8 floats. What now?**
Either keep an external object pool keyed by cmdId, where the cmdId-slot stores the *pool index* and a single u32 (or float32 reinterpret) gives you the real handle. Or split into multiple commands.

**Does this support grouping (begin/end transactions)?**
Not directly — but the merge mechanic gives you 90 % of what transactions buy you for *continuous* changes. For *discrete* multi-step transactions, use a custom cmdId that the handler interprets as "everything in slot 0 also applies to slot 1" — i.e. encode the grouping into the payload itself.

**Why `Uint32Array` for cmdIds and not `Uint8Array`?**
Because 256 command types is plausibly tight in a complex editor; 4 billion is comfortably future-proof. The 3-byte difference per slot is negligible.

**Can I serialize the stack to disk?**
Yes — `cmdIds` and `payloads` are typed arrays; both are byte-clean and serialize via `Uint8Array` views or `structuredClone`. Save those plus `head`, `count`, `future`, `capacity`, `stride`. On load, construct a new `CommandStack` of the same shape, copy the typed-array data in, and re-register the handlers.

---

## License

MIT © Zahary Shinikchiev
