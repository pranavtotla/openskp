import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { Archive, R, READERS, readEntityList, walk } from '../src/legacy';
import { parseSkp } from '../src/index';
import { LogLevel } from '../src/observability';

/**
 * A classic root list whose texts are followed by back-references the list
 * counts as its own items.
 *
 * After a text's fixed tail, readText takes every escaped back-reference
 * (FF 7F and a u32) that follows as one of the text's leader attachments. In
 * a file with more than 0x7FFE objects every back-reference takes that form,
 * and a real SketchUp 2017 model lists back-references to edges its root
 * faces already wrote in full right after three of its root texts: 17 items
 * of the root list, all taken by the texts. The list loop never counted them,
 * so it came up 17 short at the list's real end, read on into the data after
 * the list (the root's relationship records among it) and reported entities
 * as unread that had all been read.
 *
 * The loop now counts the refs the texts took toward the declared count. Once
 * the items read plus those refs reach it, the list ends there if the root's
 * end follows: a u32 count of the root's relationships, that many
 * CRelationship records, the version's fixed run of bytes (7 in SketchUp 3, 9
 * in 4 to 2016, 10 from 2017) and then a string. If it doesn't, the list does
 * not count them, and the loop reads on as before. A list where no text took
 * a ref, and a definition's list, read as they did.
 */

const TEXT = 1, FONT_CLASS = 2, FONT = 3, THING = 4, EDGE = 5, REL = 6; // pre-registered slots
const FIRST_FREE = 7; // the text's own slot
const BIG_REL = 0x23707; // a CRelationship class past 0x7FFF, whose class-refs are escaped

const u16 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff];
const u32 = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff];
const zeros = (n: number): number[] => new Array(n).fill(0);
const ascii = (s: string): number[] => s.split('').map((c) => c.charCodeAt(0));
function f64s(...xs: number[]): number[] {
  const b = new Uint8Array(8 * xs.length);
  const view = new DataView(b.buffer);
  xs.forEach((x, i) => view.setFloat64(8 * i, x, true));
  return Array.from(b);
}
function utf16(text: string): number[] {
  const out = [0xff, 0xfe, 0xff, text.length];
  for (const ch of text) out.push(...u16(ch.charCodeAt(0)));
  return out;
}

/** An archive of version `ver` that knows CText, a font, an edge, a stand-in
 * class whose objects are 3 bytes long and, unless `rel` is false, the
 * CRelationship class (at slot REL, and at BIG_REL). */
function archive(data: number[], ver = 15, rel = true): Archive {
  const ar = new Archive(new Uint8Array(data), ver);
  Object.assign(ar.readers, READERS);
  ar.readers['CThing'] = (_ar, r) => ({ k: 'thing', b: Array.from(r.raw(3)) });
  ar.slots.set(TEXT, ['class', 'CText', 0]);
  ar.slots.set(FONT_CLASS, ['class', 'CSkFont', 0]);
  ar.slots.set(FONT, ['obj', 'CSkFont', {}]);
  ar.slots.set(THING, ['class', 'CThing', 0]);
  ar.slots.set(EDGE, ['obj', 'CEdge', { k: 'edge' }]);
  ar.classSlot.set('CText', TEXT);
  ar.classSlot.set('CSkFont', FONT_CLASS);
  ar.classSlot.set('CThing', THING);
  if (rel) {
    ar.slots.set(REL, ['class', 'CRelationship', 0]);
    ar.slots.set(BIG_REL, ['class', 'CRelationship', 0]);
    ar.classSlot.set('CRelationship', REL);
  }
  ar.nextSlot = FIRST_FREE;
  return ar;
}

/** A text's bytes after its class tag, in a version `ver` file: a free label
 * (kind 1) by default. `refs` is what follows the connection block: the
 * anchored entity's ref and its instance paths. */
function textRecord(ver: number, kind = 1, refs: number[] = zeros(12)): number[] {
  return [
    ...zeros(2), // no attribute container
    ...(ver >= 17 ? [0] : []), // no pid
    ...zeros(ver < 4 ? 5 : ver < 5 ? 7 : 8), ...zeros(2), // draw block, layer 0
    ...u16(FONT), // the font, a back-reference
    ...zeros(16),
    ...u32(kind), ...u32(4), ...f64s(0, 0, 0),
    ...refs,
    ...f64s(0, 0, 0),
    ...f64s(-0.577, -0.577, -0.577),
    ...u32(2),
    0x01, 0x00, 0x00, 0x00, 0x01, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, // arrow 3
    ...utf16('5 m'),
    ...zeros(5),
  ];
}

const textItem = (ver = 15, kind = 1, refs?: number[]): number[] => [...u16(0x8000 | TEXT), ...textRecord(ver, kind, refs)];
/** An escaped back-reference to `slot`: the form the text's loop takes. */
const backRef = (slot: number): number[] => [0xff, 0x7f, ...u32(slot)];
const backRefs = (n: number, slot = EDGE): number[] => new Array(n).fill(0).flatMap(() => backRef(slot));
const newThing = (): number[] => [...u16(0x8000 | THING), 0x4f, 0x42, 0x4a]; // "OBJ"
/** Anchored to entity 9 inside an instance written here in full. */
const pathsWithNewInstance = (): number[] => [...u16(9), 0, 0, ...u32(1), ...newThing(), ...u32(0)];

/** The fixed bytes between the root's relationships and the string after
 * them, as real files have them: zeros (2 in SketchUp 3, 4 in 4 to 2016, 5
 * from 2017), a u32 and a zero. */
const fixedRun = (ver: number): number => (ver >= 17 ? 5 : ver >= 4 ? 4 : 2);
/** What follows the root list: the root's relationships, the fixed bytes,
 * then the model location's city. */
function rootTail(ver = 15, rels: number[][] = [], run = fixedRun(ver)): number[] {
  return [...u32(rels.length), ...rels.flat(), ...zeros(run), ...u32(0x5821d358), 0, ...utf16('Boulder (CO)')];
}

/** A CRelationship record: its class tag, no attribute container, (from 2017)
 * a pid, then two entity refs. */
function relationship(ver: number, cls: number[], a: number[], b: number[], pid = [0]): number[] {
  return [...cls, ...zeros(2), ...(ver >= 17 ? pid : []), ...a, ...b];
}
/** A class declaration: schema 1, the name's length, the name. */
const declare = (name: string): number[] => [...u16(0xffff), ...u16(1), ...u16(name.length), ...ascii(name)];

/** Reads `data` as an entity list of `count` items; returns the items' names,
 * where the cursor stopped (relative to `tailAt`) and the root counters. */
function read(data: number[], count: number, tailAt: number, opts: { ver?: number; rel?: boolean; owner?: string } = {}) {
  const ar = archive(data, opts.ver ?? 15, opts.rel ?? true);
  const r = new R(new Uint8Array(data), 0);
  const ents = readEntityList(ar, r, count, opts.owner ?? 'root');
  return {
    ents,
    names: ents.map(([, name]) => name),
    at: r.pos - tailAt,
    unread: ar.unreadRootEntities,
    stopped: ar.rootStoppedEarly,
  };
}

describe('a root text followed by back-references the root list counts', () => {
  it.each([1, 3, 17])('ends the list at the root tail after %i refs, with nothing unread', (n) => {
    const head = [...textItem(), ...backRefs(n)];
    const got = read([...head, ...rootTail()], 1 + n, head.length);
    expect(got.ents.map(([slot, name]) => [slot, name])).toEqual([[FIRST_FREE, 'CText']]);
    expect(got.ents[0][2].attach).toEqual(new Array(n).fill(EDGE));
    expect(got.at).toBe(0);
    expect(got.unread).toBe(0);
    expect(got.stopped).toBe(false);
  });

  it.each([3, 4, 5, 15, 16, 17, 20])('finds the root tail of a version %i file', (ver) => {
    const head = [...textItem(ver), ...backRefs(3)];
    const got = read([...head, ...rootTail(ver)], 4, head.length, { ver });
    expect(got.names).toEqual(['CText']);
    expect(got.at).toBe(0);
    expect(got.unread).toBe(0);
    expect(got.stopped).toBe(false);
  });

  it.each([
    ['one record of a known class', 15, true, [relationship(15, u16(0x8000 | REL), u16(EDGE), zeros(2))]],
    [
      'records whose class the first one declares',
      17,
      false,
      [
        relationship(17, declare('CRelationship'), backRef(EDGE), backRef(FIRST_FREE), [0x03, 0x2a, 0x01]),
        // the declaration took the next free slot, after the text's
        relationship(17, u16(0x8000 | (FIRST_FREE + 1)), backRef(EDGE), backRef(FIRST_FREE)),
      ],
    ],
    ['a record whose escaped class-ref names a known class', 17, true, [relationship(17, [0xff, 0x7f, ...u32(0x80000000 | BIG_REL)], backRef(EDGE), backRef(EDGE))]],
  ])('finds the root tail after the root relationships: %s', (_what, ver, rel, rels) => {
    const head = [...textItem(ver), ...backRefs(3)];
    const got = read([...head, ...rootTail(ver, rels)], 4, head.length, { ver, rel });
    expect(got.names).toEqual(['CText']);
    expect(got.at).toBe(0);
    expect(got.unread).toBe(0);
    expect(got.stopped).toBe(false);
  });

  it('ends the list at the root tail when the refs taken pass the count', () => {
    // one item and 3 refs pass a count of 3: the stop needs the count
    // reached, not met exactly
    const head = [...textItem(), ...backRefs(3)];
    const got = read([...head, ...rootTail()], 3, head.length);
    expect(got.names).toEqual(['CText']);
    expect(got.at).toBe(0);
    expect(got.unread).toBe(0);
    expect(got.stopped).toBe(false);
  });

  it("counts only the refs its own texts took, not a definition's", () => {
    // one archive reads a definition's list, whose text takes 4 refs, and
    // then the root list, whose text takes 3
    const defList = [...textItem(), ...backRefs(4)];
    const head = [...defList, ...newThing(), ...textItem(), ...backRefs(3)];
    const data = [...head, ...rootTail()];
    const ar = archive(data);
    const r = new R(new Uint8Array(data), 0);
    const def = readEntityList(ar, r, 1, 'def');
    expect(def.map(([, name]) => name)).toEqual(['CText']);
    expect(def[0][2].attach).toEqual(new Array(4).fill(EDGE));
    expect(r.pos).toBe(defList.length);
    const root = readEntityList(ar, r, 5, 'root');
    expect(root.map(([, name]) => name)).toEqual(['CThing', 'CText']);
    expect(r.pos - head.length).toBe(0);
    expect(ar.unreadRootEntities).toBe(0);
    expect(ar.rootStoppedEarly).toBe(false);
  });
});

describe('a root text whose back-references the root list does not count', () => {
  it.each([1, 3, 17])('reads on as before when %i entities follow the refs', (n) => {
    // the count holds the text and the entities after its refs, so the stop
    // after the text lands on an entity record, not on the root's end
    const head = [...textItem(), ...backRefs(n), ...new Array(n).fill(0).flatMap(newThing)];
    const got = read([...head, ...rootTail()], 1 + n, head.length);
    expect(got.names).toEqual(['CText', ...new Array(n).fill('CThing')]);
    expect(got.at).toBe(0);
    expect(got.unread).toBe(0);
    expect(got.stopped).toBe(false);
  });

  it('reads on past the root tail as before once the check failed', () => {
    // the items read plus the refs taken first reach the count at an entity
    // record, where the check fails; the list checks only once, so it reads
    // on past the root tail as before
    const head = [...textItem(), ...backRefs(3), ...newThing()];
    const got = read([...head, ...rootTail()], 4, head.length);
    expect(got.names).toEqual(['CText', 'CThing', null, null]);
    expect(got.at).toBe(4);
    expect(got.unread).toBe(0);
    expect(got.stopped).toBe(false);
  });

  // Each tail is not the root's end, so the list reads on as before: into the
  // tail, where today's reader reads items until the count is met or an item
  // fails. `at` is relative to the tail's start.
  const rec = (cls: number[], a = u16(EDGE), b = u16(EDGE)): number[] => relationship(15, cls, a, b);
  it.each([
    ['a fixed run one byte short', rootTail(15, [], 3), ['CText', null, null, null], 6, 0, false],
    ['a fixed run one byte long', rootTail(15, [], 5), ['CText', null, null, null], 6, 0, false],
    ['a count of 100001 followed by a null record', [...u32(100_001), ...rootTail().slice(4)], ['CText'], 0, 3, true],
    ['a record that is a null', rootTail(15, [zeros(2)]), ['CText'], 0, 3, true],
    ['a record that is a back-reference', rootTail(15, [backRef(EDGE)]), ['CText'], 0, 3, true],
    ['a record of another class', rootTail(15, [rec(u16(0x8000 | THING))]), ['CText'], 0, 3, true],
    ['a record whose class slot is unknown', rootTail(15, [rec(u16(0x8000 | 0x7000))]), ['CText'], 0, 3, true],
    ['a declaration of another class', rootTail(15, [rec(declare('CSectionPlane'))]), ['CText'], 0, 3, true],
    ['a declaration with a short name', rootTail(15, [rec(declare('CText'))]), ['CText'], 0, 3, true],
    // A parse that took the new object's class tag for a ref would leave out
    // its 3-byte body and end 3 bytes early. These two runs are 3 bytes short,
    // so such a parse would find the string just where the root's end has it.
    ['an attribute container written in full', rootTail(15, [[...u16(0x8000 | REL), ...newThing(), ...u16(EDGE), ...u16(EDGE)]], 1), ['CText'], 0, 3, true],
    ['an entity ref that is a new object', rootTail(15, [rec(u16(0x8000 | REL), u16(EDGE), newThing())], 1), ['CText'], 0, 3, true],
    ['a file that ends inside a record', [...u32(1), 0xff, 0x7f], ['CText'], 0, 3, true],
  ])('reads on as before at a tail with %s', (_what, tail, names, at, unread, stopped) => {
    const head = [...textItem(), ...backRefs(3)];
    const got = read([...head, ...(tail as number[])], 4, head.length);
    expect(got.names).toEqual(names);
    expect(got.at).toBe(at);
    expect(got.unread).toBe(unread);
    expect(got.stopped).toBe(stopped);
  });
});

describe('lists the change leaves alone', () => {
  it('a root list where no text took a ref reads on past the root tail as before', () => {
    const head = textItem();
    const got = read([...head, ...rootTail()], 2, head.length);
    expect(got.names).toEqual(['CText', null]);
    expect(got.at).toBe(2);
    expect(got.unread).toBe(0);
  });

  it("a definition's list reads as before", () => {
    const head = [...textItem(), ...backRefs(1)];
    const got = read([...head, ...rootTail()], 2, head.length, { owner: 'def' });
    expect(got.names).toEqual(['CText', null]);
    expect(got.at).toBe(2);
  });
});

describe("an instance written in full in a root text's path", () => {
  // The inline-instance rule keeps such an instance as one of the list's
  // items when the list never lists it again; the refs a text took are
  // counted apart from it, so neither count holds an item twice.
  const anchored = (): number[] => textItem(15, 2, pathsWithNewInstance());
  const instance = FIRST_FREE + 1;

  it('is kept once when the text took its back-reference', () => {
    const head = [...anchored(), ...backRef(instance)];
    const got = read([...head, ...rootTail()], 2, head.length);
    expect(got.ents.map(([slot, name]) => [slot, name])).toEqual([[FIRST_FREE, 'CText'], [instance, 'CThing']]);
    expect(got.at).toBe(0);
    expect(got.unread).toBe(0);
  });

  it('is kept once when the text took its back-reference among other refs', () => {
    const head = [...anchored(), ...backRef(instance), ...backRefs(2)];
    const got = read([...head, ...rootTail()], 4, head.length);
    expect(got.ents.map(([slot, name]) => [slot, name])).toEqual([[FIRST_FREE, 'CText'], [instance, 'CThing']]);
    expect(got.at).toBe(0);
    expect(got.unread).toBe(0);
    expect(got.stopped).toBe(false);
  });

  it('reads as before when the list never lists it again and the text took other refs', () => {
    // items read plus refs taken reach the count only past the root's end:
    // the check there fails, and the list reads on as before
    const head = [...anchored(), ...backRefs(2)];
    const got = read([...head, ...rootTail()], 4, head.length);
    expect(got.names).toEqual(['CText', null, null, 'CThing']);
    expect(got.at).toBe(4);
    expect(got.unread).toBe(0);
  });
});

describe('a classic file whose last root text is followed by back-references its root list counts', () => {
  // legacy_text_arrows_2017.skp with N escaped back-references to its root
  // edge in slot 12 inserted after its last root text, and its root count
  // raised by N.
  const fixture = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', 'legacy_text_arrows_2017.skp')));
  const COUNT_AT = 0xdb7; // the root list's count
  const TEXT_END = 0x1148; // the end of its last item, the text "Open arrow"

  function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  function patched(n: number): Uint8Array {
    // what the patch relies on, so a changed fixture fails here
    const view = new DataView(fixture.buffer, fixture.byteOffset, fixture.byteLength);
    expect(view.getUint32(COUNT_AT, true)).toBe(8);
    expect(Array.from(fixture.subarray(TEXT_END - 29, TEXT_END))).toEqual([...utf16('Open arrow'), ...zeros(5)]);
    expect(view.getUint32(TEXT_END, true)).toBe(0); // the root's end: no relationships,
    expect(Array.from(fixture.subarray(TEXT_END + 14, TEXT_END + 17))).toEqual([0xff, 0xfe, 0xff]); // 10 bytes, a string
    const refs = backRefs(n, 12);
    const out = new Uint8Array(fixture.length + refs.length);
    out.set(fixture.subarray(0, TEXT_END), 0);
    out.set(refs, TEXT_END);
    out.set(fixture.subarray(TEXT_END), TEXT_END + refs.length);
    new DataView(out.buffer).setUint32(COUNT_AT, 8 + n, true);
    return out;
  }

  it.each([1, 3, 17])('reads the same root with %i refs, and reports nothing unread', (n) => {
    const base = parseSkp(toArrayBuffer(fixture));
    const logs: { level: LogLevel; message: string }[] = [];
    const model = parseSkp(toArrayBuffer(patched(n)), {
      onLog: (level, message) => logs.push({ level, message }),
    });
    expect(model.unreadRootEntities).toBe(0);
    expect(logs.filter((entry) => entry.level === 'warn')).toEqual([]);
    expect(model.root.faces).toEqual(base.root.faces);
    expect(model.root.edges).toEqual(base.root.edges);
    expect(model.root.texts).toEqual(base.root.texts);
    expect(model.root.texts.map((t) => t.text)).toEqual(['Dot', 'Closed arrow', 'Open arrow']);
    // the list ends right after the inserted refs, with the fixture's 8 items
    const { ar, root } = walk(patched(n));
    expect(root.length).toBe(8);
    expect(ar.r.pos).toBe(TEXT_END + 6 * n);
  });
});
