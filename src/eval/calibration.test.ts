import { describe, expect, it } from 'vitest';
import { validatePattern } from '../core/validate.js';
import { calibrate, CALIBRATION_ANSWERS, CALIBRATION_TASK, wrongAnswers } from './calibration.js';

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
});
