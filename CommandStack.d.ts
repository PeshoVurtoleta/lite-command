/**
 * Command handler signature. Always receives 8 payload arguments;
 * unused tail slots will be `0` (within stride) or `undefined` (beyond stride).
 *
 * @param isUndo true when invoked from {@link CommandStack.undo},
 *               false when invoked from {@link CommandStack.redo}.
 */
export type CommandHandler = (
    isUndo: boolean,
    p0: number, p1: number, p2: number, p3: number,
    p4: number, p5: number, p6: number, p7: number,
) => void;

/**
 * Zero-GC, SoA-backed Command Pattern for continuous UI mutations.
 *
 * Stores command IDs in a `Uint32Array` and float32 payloads in a single
 * pre-allocated `Float32Array`, avoiding the per-event Command object
 * allocation that breaks the naïve GoF Command Pattern under high-frequency
 * UI events (slider drags, mouse moves, etc.).
 */
export class CommandStack {
    /** Maximum number of commands. Acts as a ring once full. */
    readonly capacity: number;

    /** Payload words per command (1..8). */
    readonly stride: number;

    /** Number of undoable commands behind `head`. */
    count: number;

    /**
     * @param capacity number of undo slots (default 50). Oldest is dropped on overflow.
     * @param stride   payload words per command (default 8). Use even values when calling {@link pushMerged}.
     */
    constructor(capacity?: number, stride?: number);

    /**
     * Register a handler for a command id. Handlers are invoked by
     * {@link undo} / {@link redo} with `isUndo` as the first argument.
     */
    register(cmdId: number, handler: CommandHandler): void;

    /** Forget all commands and reset the cursor. Handlers are kept. */
    clear(): void;

    /**
     * Append a command. Clears the redo stack. Drops the oldest entry on overflow.
     * Zero allocation; hot-path safe.
     */
    push(
        cmdId: number,
        p0?: number, p1?: number, p2?: number, p3?: number,
        p4?: number, p5?: number, p6?: number, p7?: number,
    ): void;

    /**
     * Compression variant of {@link push}. If the most recent committed
     * command has the same `cmdId` (and there are no pending redos),
     * overwrites the SECOND HALF of its payload (the "new" slots) in
     * place — perfect for slider drags. Otherwise falls through to push.
     *
     * Stride must be even when using this method. The first `stride/2`
     * arguments are written to the new-half slots; subsequent arguments
     * are ignored if they exceed the stride.
     */
    pushMerged(
        cmdId: number,
        p0?: number, p1?: number, p2?: number, p3?: number,
        p4?: number, p5?: number, p6?: number, p7?: number,
    ): void;

    /**
     * Step backwards. Dispatches the previously-committed command
     * with `isUndo = true`.
     * @returns false iff there was nothing to undo.
     */
    undo(): boolean;

    /**
     * Step forwards through the redo stack. Dispatches the just-undone
     * command with `isUndo = false`.
     * @returns false iff there is nothing to redo.
     */
    redo(): boolean;
}
