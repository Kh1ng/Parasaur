import {
  frameApprovePlanPrompt,
  framePlanModePrompt,
  isPlanModeReadOnlyTool
} from '@git-agent-harness/shared';

describe('planMode helpers', () => {
  test('frames plan mode prompts with explicit read-only instructions', () => {
    const framed = framePlanModePrompt('Add dark mode toggle');
    expect(framed).toContain('[PLAN MODE — READ-ONLY]');
    expect(framed).toContain('Do NOT modify files');
    expect(framed).toContain('Add dark mode toggle');
  });

  test('frames approval prompts with bounded plan reference', () => {
    const approved = frameApprovePlanPrompt('1. Edit App.tsx\n2. Run tests');
    expect(approved).toContain('plan is approved');
    expect(approved).toContain('1. Edit App.tsx');
    expect(frameApprovePlanPrompt()).toContain('plan above is approved');
  });

  test('classifies strictly read-only tools vs mutating tools', () => {
    expect(isPlanModeReadOnlyTool('read', null)).toBe(true);
    expect(isPlanModeReadOnlyTool('search', null)).toBe(true);
    expect(isPlanModeReadOnlyTool(null, 'read_file')).toBe(true);
    expect(isPlanModeReadOnlyTool(null, 'TodoWrite')).toBe(true);
    expect(isPlanModeReadOnlyTool('edit', 'edit_file')).toBe(false);
    expect(isPlanModeReadOnlyTool('execute', 'bash')).toBe(false);
    expect(isPlanModeReadOnlyTool(null, 'write_file')).toBe(false);
  });
});
