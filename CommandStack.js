/**
 * @zakkster/lite-command
 *
 * Zero-GC, SoA-backed Command Pattern for continuous UI mutations.
 *
 * Designed for the case the GoF Command Pattern handles badly: a slider
 * that fires hundreds of `value-changed` events per second. A naive
 * implementation creates one Command object per event and pushes it onto
 * a heap-backed array — kilobytes of garbage in a single drag. This
 * library uses a Structure-of-Arrays layout: command IDs in one Uint32Array,
 * payloads in one Float32Array, and a ring head — so a "drag" is just N
 * indexed stores into pre-allocated typed arrays.
 *
 * Layout:
 *   cmdIds   : Uint32Array  [capacity]          — command id per slot
 *   payloads : Float32Array [capacity * stride] — N float32 args per slot
 *
 * Buffer semantics:
 *   - Acts as a ring once `count === capacity`. Oldest entries are silently
 *     dropped to make room (matching the typical UI "limited undo history"
 *     expectation).
 *   - `head` is the index of the NEXT free slot.
 *   - `count` is the number of undoable commands behind `head`.
 *   - `future` is the number of redoable commands ahead of `head`. Pushing
 *     a fresh command clears the redo stack.
 *
 * Payload convention (recommended):
 *   For a single-axis change (e.g. slider): pack [oldValue, newValue, ...].
 *   For a 2D change (e.g. drag):           pack [oldX, oldY, newX, newY, ...].
 *   `pushMerged` overwrites the *new* slots only — see its doc.
 *
 * @example
 *   const stack = new CommandStack(50, 4);
 *   const CMD_MOVE = 1;
 *   stack.register(CMD_MOVE, (isUndo, oldX, oldY, newX, newY) => {
 *     const x = isUndo ? oldX : newX;
 *     const y = isUndo ? oldY : newY;
 *     applyMove(x, y);
 *   });
 *   stack.push(CMD_MOVE, oldX, oldY, newX, newY);
 *   stack.undo();   // dispatches with isUndo = true
 *   stack.redo();   // dispatches with isUndo = false
 */
export class CommandStack {
    /**
     * @param {number} [capacity=50] number of undo slots; oldest is dropped on overflow.
     * @param {number} [stride=8]    payload words per command (1..8).
     */
    constructor(capacity = 50, stride = 8) {
        this.capacity = capacity;
        this.stride = stride;
        /** @type {Uint32Array} command id per slot */
        this.cmdIds = new Uint32Array(capacity);
        /** @type {Float32Array} interleaved [stride] payload per slot */
        this.payloads = new Float32Array(capacity * stride);
        /** @type {Map<number, Function>} cmdId → handler */
        this.handlers = new Map();

        /** @type {number} index of the NEXT free slot (== one past the newest committed) */
        this.head = 0;
        /** @type {number} number of undoable commands */
        this.count = 0;
        /** @type {number} number of redoable commands ahead of head */
        this.future = 0;
    }

    /**
     * Register a handler for a command id.
     *
     * The handler is called as
     *   `handler(isUndo, p0, p1, ..., p7)`
     * The handler is responsible for interpreting the payload — the library
     * does not care which slots are "old" vs "new" values.
     *
     * @param {number} cmdId 32-bit unsigned id, e.g. `1`, `2`, `3` per command type.
     * @param {(isUndo: boolean, p0: number, p1: number, p2: number, p3: number, p4: number, p5: number, p6: number, p7: number) => void} handler
     */
    register(cmdId, handler) {
        this.handlers.set(cmdId, handler);
    }

    /** Forget all commands and reset the cursor. Handlers are kept. */
    clear() {
        this.head = 0;
        this.count = 0;
        this.future = 0;
    }

    /**
     * Append a command. Clears the redo stack. Drops the oldest entry on overflow.
     * Zero allocation; hot-path safe.
     *
     * @param {number} cmdId
     * @param {number} [p0=0] @param {number} [p1=0] @param {number} [p2=0] @param {number} [p3=0]
     * @param {number} [p4=0] @param {number} [p5=0] @param {number} [p6=0] @param {number} [p7=0]
     */
    push(cmdId, p0=0, p1=0, p2=0, p3=0, p4=0, p5=0, p6=0, p7=0) {
        const idx = this.head;
        const pIdx = idx * this.stride;

        this.cmdIds[idx] = cmdId;
        const buf = this.payloads;
        const s = this.stride;

        // Unrolled writes, gated on stride to avoid out-of-bounds when stride < 8.
        if (s > 0) buf[pIdx]     = p0;
        if (s > 1) buf[pIdx + 1] = p1;
        if (s > 2) buf[pIdx + 2] = p2;
        if (s > 3) buf[pIdx + 3] = p3;
        if (s > 4) buf[pIdx + 4] = p4;
        if (s > 5) buf[pIdx + 5] = p5;
        if (s > 6) buf[pIdx + 6] = p6;
        if (s > 7) buf[pIdx + 7] = p7;

        this.head = (this.head + 1) % this.capacity;
        if (this.count < this.capacity) this.count++;
        this.future = 0;
    }

    /**
     * COMPRESSION: If the LAST committed command (and there is no pending
     * redo state) shares this `cmdId`, overwrite its "new value" slots
     * instead of advancing the head. Perfect for continuous slider drags
     * or drag-mouse moves that emit many micro-commands per second.
     *
     * Convention this method follows:
     *   stride 2 → [oldA, newA]     ; merge overwrites newA (slot 1).
     *   stride 4 → [oldA, oldB, newA, newB] ; merge overwrites newA, newB (2,3).
     *   stride 8 → [old0, old1, old2, old3, new0, new1, new2, new3]
     *              ; merge overwrites slots 4..7.
     *
     * In other words: the FIRST half of the payload is "old" (preserved on
     * merge), the SECOND half is "new" (overwritten on merge). Stride must
     * therefore be even when using `pushMerged`.
     *
     * If the last command id does not match, or there are pending redos,
     * this falls through to a normal `push`.
     *
     * @param {number} cmdId
     * @param {number} [p0=0] @param {number} [p1=0] @param {number} [p2=0] @param {number} [p3=0]
     * @param {number} [p4=0] @param {number} [p5=0] @param {number} [p6=0] @param {number} [p7=0]
     */
    pushMerged(cmdId, p0=0, p1=0, p2=0, p3=0, p4=0, p5=0, p6=0, p7=0) {
        if (this.count > 0 && this.future === 0) {
            const prevIdx = (this.head - 1 + this.capacity) % this.capacity;
            if (this.cmdIds[prevIdx] === cmdId) {
                const pIdx = prevIdx * this.stride;
                const buf = this.payloads;
                const s = this.stride;

                // Args align with slot positions, same as `push`. We only
                // write the "new" half (slots half..stride-1); the "old"
                // half (slots 0..half-1) is preserved across merges so the
                // earliest old values survive an entire drag.
                //
                // For stride=2, slot 1 ← p1.
                // For stride=4, slots 2,3 ← p2,p3.
                // For stride=6, slots 3,4,5 ← p3,p4,p5.
                // For stride=8, slots 4,5,6,7 ← p4,p5,p6,p7.
                switch (s) {
                    case 2:
                        buf[pIdx + 1] = p1;
                        break;
                    case 4:
                        buf[pIdx + 2] = p2;
                        buf[pIdx + 3] = p3;
                        break;
                    case 6:
                        buf[pIdx + 3] = p3;
                        buf[pIdx + 4] = p4;
                        buf[pIdx + 5] = p5;
                        break;
                    case 8:
                        buf[pIdx + 4] = p4;
                        buf[pIdx + 5] = p5;
                        buf[pIdx + 6] = p6;
                        buf[pIdx + 7] = p7;
                        break;
                    default:
                        throw new Error(
                            `lite-command: pushMerged requires an even stride in {2,4,6,8} (got ${s})`
                        );
                }
                return;
            }
        }
        this.push(cmdId, p0, p1, p2, p3, p4, p5, p6, p7);
    }

    /**
     * Step backwards. Dispatches the previously-committed command with `isUndo = true`.
     * @returns {boolean} false iff there was nothing to undo.
     */
    undo() {
        if (this.count === 0) return false;

        // Step back across the ring wrap.
        this.head = (this.head - 1 + this.capacity) % this.capacity;
        this.count--;
        this.future++;

        this._dispatch(this.head, true);
        return true;
    }

    /**
     * Step forwards through the redo stack. Dispatches the just-undone
     * command with `isUndo = false`.
     * @returns {boolean} false iff there is nothing to redo.
     */
    redo() {
        if (this.future === 0) return false;

        // Dispatch the command at head (the one we previously undid).
        this._dispatch(this.head, false);

        // Step forwards across the ring wrap.
        this.head = (this.head + 1) % this.capacity;
        this.count++;
        this.future--;
        return true;
    }

    _dispatch(idx, isUndo) {
        const handler = this.handlers.get(this.cmdIds[idx]);
        if (!handler) return;

        const pIdx = idx * this.stride;
        const b = this.payloads;

        // Always passes 8 args; handlers ignore unused tail slots.
        handler(
            isUndo,
            b[pIdx],     b[pIdx + 1], b[pIdx + 2], b[pIdx + 3],
            b[pIdx + 4], b[pIdx + 5], b[pIdx + 6], b[pIdx + 7],
        );
    }
}
