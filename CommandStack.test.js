import { describe, it, expect, beforeEach, vi } from 'vitest';
import { CommandStack } from './CommandStack.js';

const CMD_MOVE = 1;
const CMD_RESIZE = 2;
const CMD_COLOR = 3;

describe('CommandStack — construction & registration', () => {
    it('defaults to capacity=50, stride=8', () => {
        const s = new CommandStack();
        expect(s.capacity).toBe(50);
        expect(s.stride).toBe(8);
        expect(s.cmdIds.length).toBe(50);
        expect(s.payloads.length).toBe(50 * 8);
    });

    it('honours custom capacity and stride', () => {
        const s = new CommandStack(10, 4);
        expect(s.capacity).toBe(10);
        expect(s.stride).toBe(4);
        expect(s.payloads.length).toBe(40);
    });

    it('starts empty', () => {
        const s = new CommandStack(10, 4);
        expect(s.head).toBe(0);
        expect(s.count).toBe(0);
        expect(s.future).toBe(0);
    });

    it('register stores the handler', () => {
        const s = new CommandStack();
        const h = vi.fn();
        s.register(CMD_MOVE, h);
        expect(s.handlers.get(CMD_MOVE)).toBe(h);
    });
});

describe('CommandStack — push records all stride slots (regression: // ... bug)', () => {
    it('records p0..p7 with stride=8', () => {
        const s = new CommandStack(4, 8);
        s.push(CMD_MOVE, 1, 2, 3, 4, 5, 6, 7, 8);
        expect(Array.from(s.payloads.subarray(0, 8))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it('records only the first 4 slots with stride=4 (no overflow into next slot)', () => {
        const s = new CommandStack(2, 4);
        s.push(CMD_MOVE, 10, 20, 30, 40, 50, 60, 70, 80); // p4..p7 should be ignored
        expect(Array.from(s.payloads.subarray(0, 4))).toEqual([10, 20, 30, 40]);
        expect(Array.from(s.payloads.subarray(4, 8))).toEqual([0, 0, 0, 0]); // next slot untouched
    });

    it('records cmdId per slot', () => {
        const s = new CommandStack(4, 4);
        s.push(CMD_MOVE);
        s.push(CMD_RESIZE);
        s.push(CMD_COLOR);
        expect(s.cmdIds[0]).toBe(CMD_MOVE);
        expect(s.cmdIds[1]).toBe(CMD_RESIZE);
        expect(s.cmdIds[2]).toBe(CMD_COLOR);
    });
});

describe('CommandStack — undo / redo', () => {
    let s, log;
    beforeEach(() => {
        s = new CommandStack(10, 4);
        log = [];
        s.register(CMD_MOVE, (isUndo, oldX, oldY, newX, newY) => {
            log.push({ undo: isUndo, x: isUndo ? oldX : newX, y: isUndo ? oldY : newY });
        });
    });

    it('undo dispatches with isUndo=true and the recorded payload', () => {
        s.push(CMD_MOVE, 0, 0, 100, 200);
        s.undo();
        expect(log).toEqual([{ undo: true, x: 0, y: 0 }]);
    });

    it('redo dispatches with isUndo=false and the recorded payload', () => {
        s.push(CMD_MOVE, 0, 0, 100, 200);
        s.undo();
        log.length = 0;
        s.redo();
        expect(log).toEqual([{ undo: false, x: 100, y: 200 }]);
    });

    it('undo on empty returns false and dispatches nothing', () => {
        expect(s.undo()).toBe(false);
        expect(log).toEqual([]);
    });

    it('redo without future returns false', () => {
        s.push(CMD_MOVE, 0, 0, 1, 1);
        expect(s.redo()).toBe(false);
        expect(log).toEqual([]);
    });

    it('multiple undo / redo round-trip in order', () => {
        s.push(CMD_MOVE, 0, 0, 10, 10);
        s.push(CMD_MOVE, 10, 10, 20, 20);
        s.push(CMD_MOVE, 20, 20, 30, 30);
        s.undo(); // (20,20) → (10,10)? no, undo replays oldX,oldY of last command
        s.undo();
        s.undo();
        expect(log.map(e => [e.undo, e.x, e.y])).toEqual([
            [true, 20, 20],
            [true, 10, 10],
            [true,  0,  0],
        ]);
        expect(s.count).toBe(0);
        expect(s.future).toBe(3);
    });

    it('a fresh push clears the redo stack', () => {
        s.push(CMD_MOVE, 0, 0, 1, 1);
        s.push(CMD_MOVE, 1, 1, 2, 2);
        s.undo();
        expect(s.future).toBe(1);
        s.push(CMD_MOVE, 9, 9, 10, 10); // truncates redo
        expect(s.future).toBe(0);
        expect(s.redo()).toBe(false);
    });

    it('handlers without a registered cmdId are silently skipped', () => {
        s.push(CMD_RESIZE, 1, 2, 3, 4); // no handler registered
        expect(() => s.undo()).not.toThrow();
        expect(log).toEqual([]); // CMD_MOVE handler not called
    });
});

describe('CommandStack — ring overflow', () => {
    it('drops the oldest command silently when capacity is reached', () => {
        const s = new CommandStack(3, 4);
        const seen = [];
        s.register(CMD_MOVE, (isUndo, _, __, newX) => seen.push(newX));
        s.push(CMD_MOVE, 0, 0, 1, 0);
        s.push(CMD_MOVE, 0, 0, 2, 0);
        s.push(CMD_MOVE, 0, 0, 3, 0);
        s.push(CMD_MOVE, 0, 0, 4, 0); // overwrites #1
        expect(s.count).toBe(3);
        // Undo should yield 4, 3, 2
        s.undo(); s.undo(); s.undo();
        expect(seen).toEqual([4, 3, 2]); // first command is gone
    });
});

describe('CommandStack — pushMerged', () => {
    let s;
    beforeEach(() => { s = new CommandStack(5, 4); });

    it('overwrites the NEW half of the payload (slots 2..3 with stride=4)', () => {
        s.push(CMD_MOVE, 10, 20, 30, 40); // [old=10,20  new=30,40]
        s.pushMerged(CMD_MOVE, 999, 999, 100, 200); // first half-args 100,200 → new slots
        // Slot 0 should still hold the original
        expect(Array.from(s.payloads.subarray(0, 4))).toEqual([10, 20, 100, 200]);
        expect(s.count).toBe(1); // not advanced
    });

    it('does not advance head on a successful merge', () => {
        s.push(CMD_MOVE, 0, 0, 1, 1);
        const headBefore = s.head;
        const countBefore = s.count;
        s.pushMerged(CMD_MOVE, 0, 0, 9, 9);
        expect(s.head).toBe(headBefore);
        expect(s.count).toBe(countBefore);
    });

    it('falls through to a normal push when the previous cmdId differs', () => {
        s.push(CMD_MOVE,   0, 0, 1, 1);
        s.pushMerged(CMD_RESIZE, 5, 5, 6, 6);
        expect(s.count).toBe(2);
        expect(s.cmdIds[0]).toBe(CMD_MOVE);
        expect(s.cmdIds[1]).toBe(CMD_RESIZE);
    });

    it('falls through to a normal push when there is pending redo state', () => {
        s.push(CMD_MOVE, 0, 0, 1, 1);
        s.undo();
        expect(s.future).toBe(1);
        s.pushMerged(CMD_MOVE, 0, 0, 2, 2);
        expect(s.count).toBe(1);
        expect(s.future).toBe(0); // redo state cleared by the underlying push
    });

    it('preserves the original "old" payload across many merges', () => {
        s.push(CMD_MOVE, 1, 2, 3, 4);
        for (let i = 0; i < 100; i++) {
            s.pushMerged(CMD_MOVE, 0, 0, 100 + i, 200 + i);
        }
        // Old half should be the very first values
        expect(Array.from(s.payloads.subarray(0, 2))).toEqual([1, 2]);
        // New half should be the latest
        expect(Array.from(s.payloads.subarray(2, 4))).toEqual([199, 299]);
        expect(s.count).toBe(1);
    });

    it('undo after a chain of merges produces the original old values', () => {
        const log = [];
        s.register(CMD_MOVE, (isUndo, oldX, oldY) => {
            if (isUndo) log.push({ x: oldX, y: oldY });
        });
        s.push(CMD_MOVE, 50, 60, 51, 61);
        for (let i = 0; i < 20; i++) s.pushMerged(CMD_MOVE, 0, 0, 70 + i, 80 + i);
        s.undo();
        expect(log).toEqual([{ x: 50, y: 60 }]);
    });
});

describe('CommandStack — clear', () => {
    it('resets state but keeps handlers', () => {
        const s = new CommandStack(5, 4);
        const h = vi.fn();
        s.register(CMD_MOVE, h);
        s.push(CMD_MOVE, 1, 2, 3, 4);
        s.clear();
        expect(s.count).toBe(0);
        expect(s.head).toBe(0);
        expect(s.future).toBe(0);
        expect(s.handlers.get(CMD_MOVE)).toBe(h);
    });
});

describe('CommandStack — zero-GC hot-path smoke test', () => {
    it('handles a 100k-event drag (slider scenario)', () => {
        const s = new CommandStack(50, 4);
        s.register(CMD_MOVE, () => {});
        s.push(CMD_MOVE, 0, 0, 1, 0);
        for (let i = 0; i < 100_000; i++) s.pushMerged(CMD_MOVE, 0, 0, i, 0);
        // Single committed command after a 100k-event drag.
        expect(s.count).toBe(1);
    });
});
