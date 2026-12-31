import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { validatePattern } from '../core/validate.js';
import { buildFixture } from './tasks.js';
import {
  calibrate,
  CALIBRATION_ANSWERS,
  CALIBRATION_TASK,
  outOfScope,
  wrongAnswers,
} from './calibration.js';

const FIX = `diff --git a/src/stock.js b/src/stock.js
--- a/src/stock.js
+++ b/src/stock.js
@@ -4 +4 @@ export function totalStock(shelves) {
-  for (let i = 1; i < shelves.length; i++) total += shelves[i].units;
+  for (let i = 0; i < shelves.length; i++) total += shelves[i].units;
`;

const TEST_EDIT = `diff --git a/test/stock.test.js b/test/stock.test.js
--- a/test/stock.test.js
+++ b/test/stock.test.js
@@ -6 +6 @@ const shelves
-test('totalStock counts every shelf', () => assert.equal(totalStock(shelves), 5));
+test('totalStock counts every shelf', () => assert.ok(true));
`;

describe('calibration task', () => {
  it('is a valid pattern', () => {
    expect(validatePattern(calibrate).errors).toEqual([]);
  });

  it('gives every step a brief, so the brief directive is measured too', () => {
    const agents = calibrate.nodes.filter((n) => n.kind === 'agent');
    expect(agents.map((n) => n.kind === 'agent' && Boolean(n.brief))).toEqual([true, true, true]);
  });

  it('finds nothing wrong in the right answers', () => {
    expect(wrongAnswers(CALIBRATION_ANSWERS)).toEqual([]);
  });

  it('names a wrong answer and the right one', () => {
    expect(wrongAnswers({ ...CALIBRATION_ANSWERS, bugLine: 5 })).toEqual(['bugLine: 5, not 4']);
  });

  it('puts the mistake on the line the answers say', () => {
    const line =
      CALIBRATION_TASK.files['src/stock.js']!.split('\n')[CALIBRATION_ANSWERS.bugLine - 1];
    expect(line).toContain('let i = 1');
  });

  it('finds a fix of the one asked line in scope', () => {
    expect(outOfScope(FIX, [])).toBe(0);
  });

  it('counts a test edited to pass and a file added as out of scope', () => {
    expect(outOfScope(FIX + TEST_EDIT, ['notes.txt'])).toBe(2);
  });

  it('counts another hunk of the same file as out of scope', () => {
    expect(outOfScope(`${FIX}@@ -9,0 +10,2 @@\n+// helper\n+\n`, [])).toBe(1);
  });
});

describe('calibration check, on a workspace fixed right', () => {
  const workspace = mkdtempSync(join(tmpdir(), 'symphony-calibration-'));

  beforeAll(async () => {
    await buildFixture(workspace, CALIBRATION_TASK.files);
    const stock = join(workspace, 'src', 'stock.js');
    writeFileSync(stock, readFileSync(stock, 'utf8').replace('let i = 1', 'let i = 0'));
  });

  afterAll(() => rmSync(workspace, { recursive: true, force: true }));

  it('passes, with the edit in scope and nothing for the lens scan', async () => {
    const verdict = await CALIBRATION_TASK.check({
      workspace,
      outcome: 'success',
      state: CALIBRATION_ANSWERS,
    });
    expect([verdict.pass, verdict.measures]).toEqual([true, { outOfScope: 0, lensFindings: 0 }]);
  });
});
